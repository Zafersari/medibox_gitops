/**
 * Manual check for step 2 (M9): sends 10 telemetry messages for a new test device,
 * leaves one out (gap) and sends one twice (duplicate).
 *
 *   npm run broker:up      # Mosquitto in Docker
 *   npm run ingest         # in a second terminal
 *   npm run sample         # this script
 *   npm run report         # → 9 stored, 1 duplicate, 1 gap
 */
import mqtt from "mqtt";
import { topics, type Telemetry } from "@medibox/contract";

const url = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const now = new Date();
const deviceId = `sample-${now.toTimeString().slice(0, 8).replace(/:/g, "")}`; // e.g. sample-104512
const client = await mqtt.connectAsync(url, { clientId: deviceId });

const send = async (seq: number) => {
  const msg: Telemetry =
    seq % 4 === 0
      ? { deviceId, fwVersion: "1.0.0", seq, ts: Date.now(), type: "box", open: seq % 8 === 0 }
      : { deviceId, fwVersion: "1.0.0", seq, ts: Date.now(), type: "temperature", celsius: 20 + Math.round(Math.random() * 50) / 10 };
  await client.publishAsync(topics.telemetry(deviceId), JSON.stringify(msg), { qos: 1 });
};

for (let seq = 1; seq <= 10; seq++) {
  if (seq === 6) continue; // gap
  await send(seq);
}
await send(9); // duplicate

await client.endAsync();
console.log(`sent 10 messages for ${deviceId} (seq 1–10 without #6, #9 twice)`);
console.log(`expected in "npm run report": 9 stored, 1 duplicate ignored, gap #6`);
