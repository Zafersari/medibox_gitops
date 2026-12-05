import mqtt from "mqtt";
import { afterEach, describe, expect, it } from "vitest";
import { topics, type Telemetry } from "@medibox/contract";
import { startTestBroker, waitFor } from "../../../test-utils/broker";
import { startIngest } from "./ingest";
import { TelemetryStore } from "./store";

const temp = (seq: number, deviceId = "medibox-01"): Telemetry => ({
  deviceId, fwVersion: "1.0.0", seq, ts: 1764147600000 + seq * 1000, type: "temperature", celsius: 20 + seq / 10,
});

describe("TelemetryStore", () => {
  it("stores a message once and records the duplicate", () => {
    const store = new TelemetryStore(":memory:");
    expect(store.insert(temp(1))).toBe("stored");
    expect(store.insert(temp(1))).toBe("duplicate");
    expect(store.summary()).toEqual([
      expect.objectContaining({ device_id: "medibox-01", stored: 1, first_seq: 1, last_seq: 1, duplicates: 1 }),
    ]);
  });

  it("stores box events as 1/0 and keeps devices apart", () => {
    const store = new TelemetryStore(":memory:");
    const box = { deviceId: "medibox-02", fwVersion: "1.0.0", seq: 1, ts: null, type: "box", open: true } as const;
    expect(store.insert(box)).toBe("stored");
    expect(store.insert(temp(1))).toBe("stored"); // same seq, other device → not a duplicate
    expect(store.summary().map((s) => s.device_id)).toEqual(["medibox-01", "medibox-02"]);
  });

  it("finds gaps per device", () => {
    const store = new TelemetryStore(":memory:");
    for (const s of [1, 2, 5, 6, 8]) store.insert(temp(s));
    for (const s of [1, 2, 3]) store.insert(temp(s, "medibox-02"));
    expect(store.gaps()).toEqual([
      { device_id: "medibox-01", first_missing: 3, last_missing: 4, missing: 2 },
      { device_id: "medibox-01", first_missing: 7, last_missing: 7, missing: 1 },
    ]);
  });

  it("closes a gap when the missing messages arrive later (store-and-forward)", () => {
    const store = new TelemetryStore(":memory:");
    for (const s of [1, 2, 6]) store.insert(temp(s));
    expect(store.gaps()).toHaveLength(1);
    for (const s of [3, 4, 5]) store.insert(temp(s)); // resent after reconnect
    expect(store.gaps()).toEqual([]);
  });
});

describe("ingest over MQTT", () => {
  let cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanup.reverse()) await c();
    cleanup = [];
  });

  it("stores valid telemetry, ignores duplicates and rejects invalid payloads", async () => {
    const broker = await startTestBroker();
    cleanup.push(broker.close);
    const store = new TelemetryStore(":memory:");
    const lines: string[] = [];
    const ingest = await startIngest({ mqttUrl: broker.url, store, clientId: "test-ingest", log: (l) => lines.push(l) });
    cleanup.push(ingest.stop);

    const device = await mqtt.connectAsync(broker.url, { clientId: "medibox-01" });
    cleanup.push(() => device.endAsync());
    const pub = (topic: string, body: unknown) =>
      device.publishAsync(topic, typeof body === "string" ? body : JSON.stringify(body), { qos: 1 });

    await pub(topics.telemetry("medibox-01"), temp(1));
    await pub(topics.telemetry("medibox-01"), temp(2));
    await pub(topics.telemetry("medibox-01"), temp(2)); // duplicate
    await pub(topics.telemetry("medibox-01"), temp(4)); // gap: #3 missing
    await pub(topics.telemetry("medibox-01"), "{broken json");
    await pub(topics.telemetry("medibox-01"), temp(5, "medibox-02")); // deviceId ≠ topic

    await waitFor(() => ingest.stats.stored + ingest.stats.duplicates + ingest.stats.rejected === 6);
    expect(ingest.stats).toEqual({ stored: 3, duplicates: 1, rejected: 2 });
    expect(store.gaps()).toEqual([{ device_id: "medibox-01", first_missing: 3, last_missing: 3, missing: 1 }]);
    expect(lines.some((l) => l.startsWith("duplicate medibox-01 #2"))).toBe(true);
  });
});
