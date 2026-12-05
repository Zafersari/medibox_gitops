/**
 * Telemetry report: messages per device, duplicates received and gaps (M9, M1 acceptance).
 *   npm run report
 */
import { existsSync } from "node:fs";
import { config } from "./config";
import { TelemetryStore } from "./store";

if (!existsSync(config.dbPath)) {
  console.error(`no database at ${config.dbPath} – start the ingest service first (npm run ingest)`);
  process.exit(1);
}

const store = new TelemetryStore(config.dbPath);
const summary = store.summary();
const gaps = store.gaps();
store.close();

if (summary.length === 0) {
  console.log("no telemetry stored yet");
  process.exit(0);
}

console.log("Devices");
console.table(
  summary.map((s) => ({
    device: s.device_id,
    stored: s.stored,
    "seq range": `${s.first_seq}–${s.last_seq}`,
    "duplicates ignored": s.duplicates,
    "last received": new Date(s.last_received_at).toLocaleString(),
  })),
);

if (gaps.length === 0) {
  console.log("Gaps: none ✓");
} else {
  console.log("Gaps (missing sequence numbers)");
  console.table(
    gaps.map((g) => ({
      device: g.device_id,
      missing: g.first_missing === g.last_missing ? `#${g.first_missing}` : `#${g.first_missing}–#${g.last_missing}`,
      count: g.missing,
    })),
  );
}
