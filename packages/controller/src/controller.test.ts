import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTestBroker, waitFor } from "../../../test-utils/broker";
import { startArtifactServer } from "../../fake-device/src/artifact-server";
import { FakeDevice } from "../../fake-device/src/device";
import type { SelftestBehaviour } from "../../fake-device/src/firmware";
import { createSimRelease, manifestToYaml } from "../../fake-device/src/release";
import { Controller } from "./controller";

/*
 * End-to-end: a real Git repository, an MQTT broker, two simulated devices and the
 * controller. Verifies the acceptance criteria of M4–M6 without hardware.
 */

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

let repo: string;
let broker: Awaited<ReturnType<typeof startTestBroker>>;
let artifacts: Awaited<ReturnType<typeof startArtifactServer>>;
let devices: FakeDevice[];
let controller: Controller;
let log: string[];

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org", ...args], { cwd: repo, encoding: "utf8" }).trim();

function writeTarget(version: string) {
  writeFileSync(path.join(repo, "fleet", "target.yaml"),
    `apiVersion: medibox.dev/v1\nkind: FleetTarget\nspec:\n  release: ${version}\n`);
}
function commit(message: string) {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}
const rollout = () => controller.engine.current;
const device = (id: string) => devices.find((d) => d.id === id)!;
const indexOf = (re: RegExp) => log.findIndex((l) => re.test(l));

beforeEach(async () => {
  log = [];
  repo = mkdtempSync(path.join(tmpdir(), "gitops-"));
  const artifactDir = mkdtempSync(path.join(tmpdir(), "artifacts-"));
  broker = await startTestBroker();
  artifacts = await startArtifactServer({ dir: artifactDir });

  // the GitOps repository
  mkdirSync(path.join(repo, "fleet", "releases"), { recursive: true });
  writeFileSync(path.join(repo, "fleet", "groups.yaml"), `apiVersion: medibox.dev/v1
kind: DeviceGroups
spec:
  groups:
    - name: canary
      devices: [medibox-01]
    - name: rest
      devices: [medibox-02]
`);
  const releases: Array<[string, SelftestBehaviour]> = [["1.0.0", "pass"], ["1.1.0", "pass"], ["1.2.0", "fail:sensor"]];
  for (const [version, selftest] of releases) {
    const { manifest } = createSimRelease({ version, selftest, privateKeyPem, artifactDir, baseUrl: artifacts.url, healthDeadlineSeconds: 60 });
    writeFileSync(path.join(repo, "fleet", "releases", `${version}.yaml`), manifestToYaml(manifest));
  }
  writeTarget("1.0.0");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  commit("initial fleet");

  const timings = { telemetryIntervalMs: 0, rebootMs: 100, downloadMs: 100, selftestMs: 100, boxEventChance: 0 };
  devices = ["medibox-01", "medibox-02"].map((id) =>
    new FakeDevice({ deviceId: id, mqttUrl: broker.url, initialVersion: "1.0.0", publicKeyPem, timings, log: () => {} }));
  for (const d of devices) await d.start();
  await waitFor(() => devices.every((d) => d.connected));

  controller = new Controller({
    gitRepo: repo, gitBranch: "main", fleetPath: "fleet",
    workdir: path.join(mkdtempSync(path.join(tmpdir(), "controller-")), "checkout"),
    statePath: null, mqttUrl: broker.url, pollIntervalMs: 200, tickMs: 100, clientId: "test-controller",
    log: (l) => log.push(l),
  });
  await controller.start();
  await waitFor(() => rollout()?.state === "COMPLETED"); // initial target 1.0.0 = what the devices run
});

afterEach(async () => {
  await controller.stop();
  for (const d of devices) await d.stop();
  await artifacts.close();
  await broker.close();
});

describe("controller end-to-end", () => {
  it("rolls a good release out canary first, then rest (M4, M5)", async () => {
    writeTarget("1.1.0");
    commit("release 1.1.0");
    const head = git("rev-parse", "HEAD");

    await waitFor(() => rollout()?.state === "COMPLETED" && rollout()?.version === "1.1.0", 15_000);
    expect(rollout()?.commit).toBe(head); // rollout traceable to its commit
    expect(devices.map((d) => d.fwVersion)).toEqual(["1.1.0", "1.1.0"]);

    const canaryOk = indexOf(/device: medibox-01 1\.1\.0 SUCCESS/);
    const restCommand = indexOf(/command: medibox-02 ← update to 1\.1\.0/);
    expect(canaryOk).toBeGreaterThan(-1);
    expect(restCommand).toBeGreaterThan(canaryOk); // rest only after the canary reported SUCCESS
  });

  it("aborts a faulty release after the canary's local rollback; the rest is never touched (M6)", async () => {
    writeTarget("1.2.0");
    commit("release 1.2.0");

    await waitFor(() => rollout()?.state === "ABORTED", 15_000);
    expect(rollout()?.reason).toContain("medibox-01: ROLLED_BACK (selftest:sensor)");
    await waitFor(() => device("medibox-01").connected);
    expect(device("medibox-01").fwVersion).toBe("1.0.0"); // local rollback on the device
    expect(device("medibox-02").fwVersion).toBe("1.0.0");
    expect(indexOf(/command: medibox-02 ← update to 1\.2\.0/)).toBe(-1); // never sent
    expect(indexOf(/command: medibox-01 ← cleared/)).toBeGreaterThan(-1); // bad release withdrawn

    // rollout rollback (S1) = git revert of the target change → a normal rollout of the old version
    git("revert", "--no-edit", "HEAD");
    await waitFor(() => rollout()?.version === "1.0.0" && rollout()?.state === "COMPLETED", 15_000);
  });

  it("ignores an invalid desired state – nothing is rolled out (M4)", async () => {
    writeTarget("9.9.9"); // no manifest for 9.9.9
    commit("broken target");
    await waitFor(() => controller.validationErrors.length > 0);
    expect(controller.validationErrors[0]?.message).toContain("9.9.9 has no manifest");
    expect(rollout()?.version).toBe("1.0.0");
    expect(rollout()?.state).toBe("COMPLETED");
  });
});
