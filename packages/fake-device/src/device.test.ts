import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import mqtt, { type MqttClient } from "mqtt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeRolloutId, parseTopic, topics, type DeviceStatus, type Telemetry, type UpdateCommand } from "@medibox/contract";
import { startTestBroker, waitFor } from "../../../test-utils/broker";
import { startArtifactServer } from "./artifact-server";
import { FakeDevice, type Timings } from "./device";
import type { SelftestBehaviour } from "./firmware";
import { createSimRelease } from "./release";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

const FAST: Partial<Timings> = {
  telemetryIntervalMs: 0, rebootMs: 100, downloadMs: 100, downloadRetries: 2,
  downloadRetryDelayMs: 50, retryDownloadAfterMs: 300, selftestMs: 100, boxEventChance: 0,
};

/** Test harness: broker + artifact server + an observer that records everything devices publish. */
let broker: Awaited<ReturnType<typeof startTestBroker>>;
let artifacts: Awaited<ReturnType<typeof startArtifactServer>>;
let observer: MqttClient;
let artifactDir: string;
let devices: FakeDevice[];
const statuses: DeviceStatus[] = [];
const telemetry: Telemetry[] = [];
const online: Array<{ deviceId: string; online: boolean }> = [];

beforeEach(async () => {
  statuses.length = telemetry.length = online.length = 0;
  devices = [];
  broker = await startTestBroker();
  artifactDir = mkdtempSync(path.join(tmpdir(), "artifacts-"));
  artifacts = await startArtifactServer({ dir: artifactDir });
  observer = await mqtt.connectAsync(broker.url, { clientId: "observer" });
  observer.on("message", (topic, payload) => {
    const t = parseTopic(topic);
    if (!t || payload.length === 0) return;
    const body = JSON.parse(payload.toString());
    if (t.kind === "status") statuses.push(body);
    if (t.kind === "telemetry") telemetry.push(body);
    if (t.kind === "online") online.push({ deviceId: t.deviceId, ...body });
  });
  await observer.subscribeAsync("medibox/#", { qos: 1 });
});

afterEach(async () => {
  for (const d of devices) await d.stop();
  await observer.endAsync();
  await artifacts.close();
  await broker.close();
});

function device(id = "medibox-01", extra: { statePath?: string; timings?: Partial<Timings> } = {}) {
  const d = new FakeDevice({
    deviceId: id, mqttUrl: broker.url, initialVersion: "1.0.0", publicKeyPem,
    statePath: extra.statePath ?? null, timings: { ...FAST, ...extra.timings }, log: () => {},
  });
  devices.push(d);
  return d;
}

function release(version: string, o: { selftest?: SelftestBehaviour; badSignature?: boolean; badHash?: boolean } = {}): UpdateCommand {
  const { manifest } = createSimRelease({ version, ...o, privateKeyPem, artifactDir, baseUrl: artifacts.url });
  const a = manifest.spec.artifact;
  return { rolloutId: makeRolloutId(version, "abcdef1234"), version, url: a.url, sha256: a.sha256, signature: a.signature, issuedAt: Date.now() };
}

const sendUpdate = (id: string, cmd: UpdateCommand) =>
  observer.publishAsync(topics.updateCommand(id), JSON.stringify(cmd), { qos: 1, retain: true });
const lastStatus = (id: string) => statuses.filter((s) => s.deviceId === id).at(-1);
const statesOf = (id: string) => statuses.filter((s) => s.deviceId === id).map((s) => s.state);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("telemetry and store-and-forward (M1)", () => {
  it("reports online + IDLE and sends telemetry with increasing seq", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected && lastStatus(d.id)?.state === "IDLE");
    d.tick(); d.boxEvent(true); d.tick();
    await waitFor(() => telemetry.length === 3);
    expect(telemetry.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(telemetry[1]).toMatchObject({ type: "box", open: true, fwVersion: "1.0.0" });
    expect(online.at(-1)).toEqual({ deviceId: "medibox-01", online: true, fwVersion: "1.0.0" });
  });

  it("buffers during a network outage and resends in order afterwards – no gaps", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    d.tick();
    await waitFor(() => telemetry.length === 1);

    d.setNetwork(false);
    await waitFor(() => online.at(-1)?.online === false); // broker published the last will
    for (let i = 0; i < 5; i++) d.tick();
    expect(d.snapshot().buffered).toBe(5);

    d.setNetwork(true);
    await waitFor(() => telemetry.length === 6);
    expect(telemetry.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(d.snapshot().buffered).toBe(0);
  });

  it("keeps buffered messages and the seq counter across a power cycle", async () => {
    const statePath = path.join(mkdtempSync(path.join(tmpdir(), "dev-")), "medibox-01.json");
    const d1 = device("medibox-01", { statePath });
    await d1.start();
    d1.setNetwork(false);
    d1.tick(); d1.tick(); d1.tick();
    await d1.stop(); // power loss while offline

    const d2 = device("medibox-01", { statePath }); // same flash
    expect(d2.snapshot()).toMatchObject({ buffered: 3, seq: 3 });
    await d2.start();
    await waitFor(() => telemetry.length === 3);
    d2.tick();
    await waitFor(() => telemetry.length === 4);
    expect(telemetry.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });
});

describe("OTA update, self-test and local rollback (M2, M3)", () => {
  it("installs a good release: DOWNLOADING → VERIFYING → PENDING_SELFTEST → SUCCESS", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0"));
    await waitFor(() => lastStatus(d.id)?.state === "SUCCESS");
    expect(statesOf(d.id)).toEqual(["IDLE", "DOWNLOADING", "VERIFYING", "PENDING_SELFTEST", "SUCCESS"]);
    expect(lastStatus(d.id)).toMatchObject({ fwVersion: "1.1.0", targetVersion: "1.1.0", reason: null });
    expect(d.snapshot().slots).toBe("a=1.0.0 b=1.1.0*");
  });

  it("rejects an image with an invalid signature – never booted", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0", { badSignature: true }));
    await waitFor(() => lastStatus(d.id)?.state === "VERIFY_FAILED");
    expect(lastStatus(d.id)).toMatchObject({ fwVersion: "1.0.0", reason: "signature" });
    expect(d.snapshot().slots).toBe("a=1.0.0* b=-");
  });

  it("rejects an image whose hash does not match the manifest", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0", { badHash: true }));
    await waitFor(() => lastStatus(d.id)?.state === "VERIFY_FAILED");
    expect(lastStatus(d.id)?.reason).toBe("sha256");
  });

  it("rolls back locally when the self-test fails, and never retries that rollout", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0", { selftest: "fail:sensor" }));
    await waitFor(() => lastStatus(d.id)?.state === "ROLLED_BACK" && d.connected);
    expect(lastStatus(d.id)).toMatchObject({ fwVersion: "1.0.0", targetVersion: "1.1.0", reason: "selftest:sensor" });

    await sleep(500); // the retained command is still there – the device must not try again
    expect(lastStatus(d.id)?.state).toBe("ROLLED_BACK");
    expect(d.fwVersion).toBe("1.0.0");
  });

  it("returns to the previous slot when the new firmware crashes during boot", async () => {
    const d = device();
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0", { selftest: "crash" }));
    await waitFor(() => lastStatus(d.id)?.state === "ROLLED_BACK" && d.connected);
    expect(lastStatus(d.id)).toMatchObject({ fwVersion: "1.0.0", reason: "boot:crash" });
  });

  it("T5: a network outage right after the update does NOT cause a rollback", async () => {
    const d = device("medibox-01", { timings: { rebootMs: 300 } });
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0"));
    await waitFor(() => lastStatus(d.id)?.state === "VERIFYING");
    d.setNetwork(false); // Wi-Fi gone while the device reboots into 1.1.0

    await sleep(1000); // well past the self-test time
    expect(d.fwVersion).toBe("1.1.0");
    expect(d.snapshot().pending).toBe("1.1.0 (booted)");
    d.tick(); d.tick(); // telemetry is buffered meanwhile
    expect(statesOf(d.id)).not.toContain("ROLLED_BACK");

    d.setNetwork(true);
    await waitFor(() => lastStatus(d.id)?.state === "SUCCESS");
    expect(lastStatus(d.id)?.fwVersion).toBe("1.1.0");
    await waitFor(() => telemetry.length === 2);
    expect(telemetry.every((m) => m.fwVersion === "1.1.0")).toBe(true);
  });

  it("counts a broken MQTT config as a firmware fault only when the network is reachable", async () => {
    const d = device("medibox-01", { timings: { rebootMs: 300 } });
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0", { selftest: "fail:mqtt" }));
    await waitFor(() => lastStatus(d.id)?.state === "VERIFYING");
    d.setNetwork(false);
    await sleep(800);
    expect(d.fwVersion).toBe("1.1.0"); // network down → wait, no rollback

    d.setNetwork(true); // network back, but this firmware still cannot connect → firmware fault
    await waitFor(() => lastStatus(d.id)?.state === "ROLLED_BACK" && d.connected);
    expect(lastStatus(d.id)).toMatchObject({ fwVersion: "1.0.0", reason: "selftest:mqtt" });
  });

  it("T6: a connection loss during the download keeps the old version; a later retry succeeds", async () => {
    const d = device("medibox-01", { timings: { downloadMs: 400, retryDownloadAfterMs: 1000 } });
    await d.start();
    await waitFor(() => d.connected);
    await sendUpdate(d.id, release("1.1.0"));
    await waitFor(() => lastStatus(d.id)?.state === "DOWNLOADING");
    d.setNetwork(false);
    await sleep(300); // all download attempts fail while offline
    expect(d.fwVersion).toBe("1.0.0");
    expect(d.snapshot().state).toBe("DOWNLOAD_FAILED");

    d.setNetwork(true);
    await waitFor(() => statesOf(d.id).includes("DOWNLOAD_FAILED"));
    await waitFor(() => lastStatus(d.id)?.state === "SUCCESS", 5000);
    expect(d.fwVersion).toBe("1.1.0");
  });
});
