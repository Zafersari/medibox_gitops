import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Telemetry } from "@medibox/contract";

/*
 * Telemetry storage (M9) – plain SQLite, no own platform.
 *  - Deduplication: PRIMARY KEY (device_id, seq). A message that arrives twice
 *    (e.g. resent after an outage, or MQTT QoS 1 redelivery) is stored once.
 *  - Duplicates are not thrown away silently: they are logged in `duplicates`,
 *    so a test can prove that dedup actually happened.
 *  - Gap detection: GAP_QUERY below – missing sequence numbers per device.
 */

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS telemetry (
  device_id   TEXT    NOT NULL,
  seq         INTEGER NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('temperature', 'box')),
  value       REAL    NOT NULL,   -- °C for 'temperature', 1 = open / 0 = closed for 'box'
  fw_version  TEXT    NOT NULL,
  device_ts   INTEGER,            -- creation time on the device (Unix ms), NULL if clock not synced
  received_at INTEGER NOT NULL,   -- time the backend received it (Unix ms)
  PRIMARY KEY (device_id, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS duplicates (
  device_id   TEXT    NOT NULL,
  seq         INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
`;

/** Missing sequence numbers between two stored messages of the same device. */
export const GAP_QUERY = `
SELECT device_id,
       prev_seq + 1       AS first_missing,
       seq - 1            AS last_missing,
       seq - prev_seq - 1 AS missing
FROM (
  SELECT device_id, seq,
         LAG(seq) OVER (PARTITION BY device_id ORDER BY seq) AS prev_seq
  FROM telemetry
)
WHERE prev_seq IS NOT NULL AND seq - prev_seq > 1
ORDER BY device_id, first_missing;
`;

const SUMMARY_QUERY = `
SELECT t.device_id                          AS device_id,
       COUNT(*)                             AS stored,
       MIN(t.seq)                           AS first_seq,
       MAX(t.seq)                           AS last_seq,
       MAX(t.received_at)                   AS last_received_at,
       (SELECT COUNT(*) FROM duplicates d
         WHERE d.device_id = t.device_id)   AS duplicates
FROM telemetry t
GROUP BY t.device_id
ORDER BY t.device_id;
`;

export interface Gap {
  device_id: string;
  first_missing: number;
  last_missing: number;
  missing: number;
}

export interface DeviceSummary {
  device_id: string;
  stored: number;
  first_seq: number;
  last_seq: number;
  last_received_at: number;
  duplicates: number;
}

export type InsertResult = "stored" | "duplicate";

export class TelemetryStore {
  private readonly db: DatabaseSync;
  private readonly insertStmt: StatementSync;
  private readonly dupStmt: StatementSync;

  /** @param file path of the SQLite file, or ":memory:" for tests */
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO telemetry (device_id, seq, type, value, fw_version, device_ts, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.dupStmt = this.db.prepare(`INSERT INTO duplicates (device_id, seq, received_at) VALUES (?, ?, ?)`);
  }

  insert(msg: Telemetry, receivedAt = Date.now()): InsertResult {
    const value = msg.type === "temperature" ? msg.celsius : msg.open ? 1 : 0;
    const res = this.insertStmt.run(msg.deviceId, msg.seq, msg.type, value, msg.fwVersion, msg.ts, receivedAt);
    if (Number(res.changes) === 1) return "stored";
    this.dupStmt.run(msg.deviceId, msg.seq, receivedAt);
    return "duplicate";
  }

  gaps(): Gap[] {
    return this.db.prepare(GAP_QUERY).all() as unknown as Gap[];
  }

  summary(): DeviceSummary[] {
    return this.db.prepare(SUMMARY_QUERY).all() as unknown as DeviceSummary[];
  }

  close(): void {
    this.db.close();
  }
}
