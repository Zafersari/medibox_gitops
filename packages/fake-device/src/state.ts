import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DeviceStatus, Telemetry } from "@medibox/contract";
import type { SelftestBehaviour } from "./firmware";

/*
 * What a real ESP32 keeps in flash/NVS – persisted to a JSON file so that a
 * simulated power cycle (process restart) behaves like the real device:
 * sequence counter, both OTA slots, the store-and-forward buffer and the
 * list of rollouts that already failed on this device.
 */

export type Slot = "a" | "b";

export interface PendingImage {
  rolloutId: string;
  targetVersion: string;
  previousVersion: string;
  selftest: SelftestBehaviour;
  /** true after the first boot into the new image (ESP-IDF: PENDING_VERIFY). */
  booted: boolean;
}

export interface DeviceState {
  seq: number;
  slots: Record<Slot, string | null>;
  active: Slot;
  /** Set between installing a new image and confirming it (self-test passed). */
  pending: PendingImage | null;
  /** Rollout IDs that failed on this device – never tried again. */
  failedRollouts: string[];
  /** Store-and-forward buffer: telemetry not yet acknowledged by the broker. */
  buffer: Telemetry[];
  /** Last reported update status (republished after every reconnect). */
  lastStatus: Omit<DeviceStatus, "deviceId" | "ts">;
}

export function initialState(version: string): DeviceState {
  return {
    seq: 0,
    slots: { a: version, b: null },
    active: "a",
    pending: null,
    failedRollouts: [],
    buffer: [],
    lastStatus: { fwVersion: version, state: "IDLE", rolloutId: null, targetVersion: null, reason: null },
  };
}

export class StateFile {
  constructor(private readonly file: string | null) {}

  load(initialVersion: string): DeviceState {
    if (this.file && existsSync(this.file)) return JSON.parse(readFileSync(this.file, "utf8")) as DeviceState;
    return initialState(initialVersion);
  }

  save(state: DeviceState): void {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file); // atomic: a "power loss" never leaves a half-written file
  }
}
