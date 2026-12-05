import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

export const config = {
  mqttUrl: process.env.MQTT_URL ?? "mqtt://localhost:1883",
  /** SQLite file; default: <repo>/data/telemetry.db (git-ignored) */
  dbPath: process.env.DB_PATH ?? path.join(repoRoot, "data", "telemetry.db"),
};
