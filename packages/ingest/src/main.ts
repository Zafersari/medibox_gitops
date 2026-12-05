/**
 * Telemetry ingest service (M9).
 *   npm run ingest
 * Env: MQTT_URL (default mqtt://localhost:1883), DB_PATH (default data/telemetry.db)
 */
import { config } from "./config";
import { startIngest } from "./ingest";
import { TelemetryStore } from "./store";

const store = new TelemetryStore(config.dbPath);
console.log(`ingest: writing to ${config.dbPath}`);

const ingest = await startIngest({ mqttUrl: config.mqttUrl, store });

const shutdown = async () => {
  const { stored, duplicates, rejected } = ingest.stats;
  console.log(`\ningest: stopping – stored ${stored}, duplicates ${duplicates}, rejected ${rejected}`);
  await ingest.stop();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
