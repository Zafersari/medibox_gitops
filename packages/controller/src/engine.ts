import {
  FAILURE_STATES,
  makeRolloutId,
  type DeviceStatus,
  type Fleet,
  type FirmwareRelease,
  type UpdateCommand,
} from "@medibox/contract";

/*
 * Rollout engine (M5, M6) – pure logic, no I/O. The controller feeds it the desired
 * state from Git and what the devices report over MQTT; the engine decides
 * which devices should have an update command and when a rollout is
 * completed, paused or aborted.
 *
 * Three levels, kept strictly apart (see requirements "Rollback levels"):
 *  1. local rollback  – done by the device itself; the engine only SEES it (ROLLED_BACK)
 *  2. rollout abort   – the engine stops further waves when a wave exceeds its failure threshold
 *  3. rollout rollback – git revert of target.yaml = just a new rollout to the old version (S1)
 */

export type RolloutState = "RUNNING" | "PAUSED" | "COMPLETED" | "ABORTED" | "SUPERSEDED";

export interface Rollout {
  rolloutId: string;
  version: string;
  /** Git commit in which the controller saw this target first. */
  commit: string;
  state: RolloutState;
  /** Index into release.spec.rollout.waves */
  wave: number;
  startedAt: number;
  waveStartedAt: number;
  finishedAt: number | null;
  /** Devices that were sent the update command (devices already on the version never are). */
  commanded: string[];
  reason: string | null;
  events: Array<{ at: number; text: string }>;
}

export interface Observed {
  status?: DeviceStatus;
  /** From medibox/<id>/online – false after the MQTT last will. */
  online?: boolean;
}

/** How one device looks from the point of view of the active rollout. */
export type DeviceHealth =
  | "success" //   runs the target version, confirmed
  | "failed" //    VERIFY_FAILED / ROLLED_BACK for this rollout – counts for the abort (M6)
  | "offline" //   last will received – NOT a failure, the rollout waits
  | "updating" //  download, verification or self-test in progress (incl. DOWNLOAD_FAILED → retried)
  | "unknown" //   never reported anything
  | "waiting" //   in a later wave
  | "untouched"; // not part of this release's waves / rollout aborted before its wave

export interface DeviceView {
  deviceId: string;
  group: string | null;
  wave: number | null;
  online: boolean | null;
  fwVersion: string | null;
  deviceState: string | null;
  reason: string | null;
  health: DeviceHealth;
  commanded: boolean;
}

export interface EngineState {
  rollouts: Rollout[];
}

const ACTIVE: RolloutState[] = ["RUNNING", "PAUSED"];
const MAX_HISTORY = 20;

export class RolloutEngine {
  constructor(
    readonly state: EngineState,
    private readonly log: (line: string) => void = () => {},
  ) {}

  get current(): Rollout | undefined {
    return this.state.rollouts.at(-1);
  }

  /** New desired state from Git. Starts a rollout when the target release changed. */
  onDesiredState(fleet: Fleet, commit: string, now: number): boolean {
    const target = fleet.target.spec.release;
    const cur = this.current;
    if (cur && cur.version === target) return false; // same target – also stays ABORTED until the target changes

    if (cur && ACTIVE.includes(cur.state)) {
      this.finish(cur, "SUPERSEDED", now, `new target ${target} in commit ${commit.slice(0, 7)}`);
    }
    const r: Rollout = {
      rolloutId: makeRolloutId(target, commit),
      version: target,
      commit,
      state: "RUNNING",
      wave: 0,
      startedAt: now,
      waveStartedAt: now,
      finishedAt: null,
      commanded: [],
      reason: null,
      events: [],
    };
    this.state.rollouts.push(r);
    if (this.state.rollouts.length > MAX_HISTORY) this.state.rollouts.shift();
    const release = fleet.releases.get(target)!;
    this.event(r, now, `rollout ${r.rolloutId} started (commit ${commit.slice(0, 7)}) – waves: ${release.spec.rollout.waves.join(" → ")}`);
    return true;
  }

  /** Advance the active rollout. Returns true if anything changed (→ persist). */
  evaluate(fleet: Fleet, observed: Map<string, Observed>, now: number): boolean {
    const r = this.current;
    if (!r || !ACTIVE.includes(r.state)) return false;
    const release = fleet.releases.get(r.version);
    if (!release) return false;
    const { waves, healthDeadlineSeconds, failureThreshold } = release.spec.rollout;
    let changed = false;

    for (;;) {
      const group = waves[r.wave]!;
      const devices = this.devicesOf(fleet, group);

      // send the command to every device of the started waves that does not run the version yet
      for (const d of devices) {
        if (!r.commanded.includes(d) && this.health(r, d, observed.get(d)) !== "success") {
          r.commanded.push(d);
          changed = true;
        }
      }

      const health = devices.map((d) => ({ d, h: this.health(r, d, observed.get(d)) }));
      const failed = health.filter((x) => x.h === "failed");
      if (failed.length >= failureThreshold) {
        const why = failed.map(({ d }) => {
          const s = observed.get(d)?.status;
          return `${d}: ${s?.state}${s?.reason ? ` (${s.reason})` : ""}`;
        });
        this.finish(r, "ABORTED", now, `wave "${group}" failed – ${why.join(", ")}`);
        return true;
      }

      if (health.every((x) => x.h === "success")) {
        if (r.wave === waves.length - 1) {
          this.finish(r, "COMPLETED", now, `all waves healthy – fleet runs ${r.version}`);
          return true;
        }
        this.event(r, now, `wave "${group}" healthy → starting wave "${waves[r.wave + 1]}"`);
        if (r.state === "PAUSED") r.state = "RUNNING";
        r.wave++;
        r.waveStartedAt = now;
        r.reason = null;
        changed = true;
        continue; // the next wave may already be healthy (devices on the version)
      }

      if (r.state === "RUNNING" && now - r.waveStartedAt > healthDeadlineSeconds * 1000) {
        const waiting = health.filter((x) => x.h !== "success").map(({ d, h }) => `${d} ${h}`);
        r.state = "PAUSED";
        r.reason = `wave "${group}" not healthy within ${healthDeadlineSeconds}s – waiting for ${waiting.join(", ")}`;
        this.event(r, now, `PAUSED: ${r.reason} (no abort, no rollback)`);
        changed = true;
      }
      return changed;
    }
  }

  /** Which update command each device should have (retained) right now. null = none. */
  desiredCommands(fleet: Fleet): Map<string, UpdateCommand | null> {
    const out = new Map<string, UpdateCommand | null>();
    for (const g of fleet.groups.spec.groups) for (const d of g.devices) out.set(d, null);
    const r = this.current;
    const release = r && fleet.releases.get(r.version);
    if (!r || !release || r.state === "ABORTED" || r.state === "SUPERSEDED") return out;
    for (const d of r.commanded) out.set(d, commandFor(r, release));
    return out;
  }

  /** Per-device view for the status API / dashboard. */
  view(fleet: Fleet, observed: Map<string, Observed>): DeviceView[] {
    const r = this.current;
    const release = r && fleet.releases.get(r.version);
    const waves = release?.spec.rollout.waves ?? [];
    return fleet.groups.spec.groups.flatMap((g) =>
      g.devices.map((d): DeviceView => {
        const o = observed.get(d);
        const wave = waves.indexOf(g.name);
        let health: DeviceHealth = r ? this.health(r, d, o) : "unknown";
        if (r && health !== "success" && health !== "failed") {
          if (wave === -1) health = "untouched";
          else if (wave > r.wave) health = r.state === "ABORTED" ? "untouched" : "waiting";
        }
        return {
          deviceId: d,
          group: g.name,
          wave: wave === -1 ? null : wave + 1,
          online: o?.online ?? null,
          fwVersion: o?.status?.fwVersion ?? null,
          deviceState: o?.status?.state ?? null,
          reason: o?.status?.reason ?? null,
          health,
          commanded: r?.commanded.includes(d) ?? false,
        };
      }),
    );
  }

  health(r: Rollout, deviceId: string, o: Observed | undefined): DeviceHealth {
    const s = o?.status;
    if (s && s.rolloutId === r.rolloutId && FAILURE_STATES.includes(s.state)) return "failed";
    if (s && s.fwVersion === r.version && s.state !== "PENDING_SELFTEST") return "success";
    if (o?.online === false) return "offline";
    if (!s) return "unknown";
    return "updating";
  }

  private devicesOf(fleet: Fleet, group: string): string[] {
    return fleet.groups.spec.groups.find((g) => g.name === group)?.devices ?? [];
  }

  private finish(r: Rollout, state: RolloutState, now: number, reason: string): void {
    r.state = state;
    r.finishedAt = now;
    r.reason = reason;
    this.event(r, now, `${state}: ${reason}`);
  }

  private event(r: Rollout, at: number, text: string): void {
    r.events.push({ at, text });
    if (r.events.length > 50) r.events.shift();
    this.log(text);
  }
}

export function commandFor(r: Rollout, release: FirmwareRelease): UpdateCommand {
  const a = release.spec.artifact;
  return { rolloutId: r.rolloutId, version: r.version, url: a.url, sha256: a.sha256, signature: a.signature, issuedAt: r.startedAt };
}
