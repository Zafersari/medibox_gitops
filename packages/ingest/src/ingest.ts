import mqtt, { type MqttClient } from "mqtt";
import { Telemetry, parsePayload, parseTopic, subscriptions } from "@medibox/contract";
import type { TelemetryStore } from "./store";

export interface IngestOptions {
  mqttUrl: string;
  store: TelemetryStore;
  /**
   * Fixed client ID + persistent session: while the ingest service is down,
   * the broker keeps QoS 1 telemetry for it and delivers it after restart.
   */
  clientId?: string;
  log?: (line: string) => void;
}

export interface IngestStats {
  stored: number;
  duplicates: number;
  rejected: number;
}

export interface Ingest {
  client: MqttClient;
  stats: IngestStats;
  stop(): Promise<void>;
}

/** Subscribe to medibox/+/telemetry and write every valid message into the store. */
export async function startIngest(opts: IngestOptions): Promise<Ingest> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const stats: IngestStats = { stored: 0, duplicates: 0, rejected: 0 };

  const client = await mqtt.connectAsync(opts.mqttUrl, {
    clientId: opts.clientId ?? "medibox-ingest",
    clean: false,
    reconnectPeriod: 2000,
  });
  client.on("reconnect", () => log("mqtt: reconnecting …"));
  client.on("error", (err) => log(`mqtt error: ${err.message}`));

  client.on("message", (topic, payload) => {
    const t = parseTopic(topic);
    if (!t || t.kind !== "telemetry") return;

    const parsed = parsePayload(Telemetry, payload);
    if (!parsed.ok) {
      stats.rejected++;
      log(`REJECT ${topic}: ${parsed.error.replace(/\n/g, " ")}`);
      return;
    }
    const msg = parsed.value;
    if (msg.deviceId !== t.deviceId) {
      stats.rejected++;
      log(`REJECT ${topic}: deviceId "${msg.deviceId}" does not match the topic`);
      return;
    }

    const result = opts.store.insert(msg);
    if (result === "stored") {
      stats.stored++;
      const v = msg.type === "temperature" ? `${msg.celsius} °C` : msg.open ? "box OPEN" : "box closed";
      log(`stored    ${msg.deviceId} #${msg.seq} ${v}`);
    } else {
      stats.duplicates++;
      log(`duplicate ${msg.deviceId} #${msg.seq} (ignored)`);
    }
  });

  await client.subscribeAsync(subscriptions.telemetry, { qos: 1 });
  log(`ingest: subscribed to ${subscriptions.telemetry} on ${opts.mqttUrl}`);

  return {
    client,
    stats,
    stop: async () => {
      await client.endAsync();
    },
  };
}
