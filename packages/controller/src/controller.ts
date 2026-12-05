import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import mqtt, { type MqttClient } from "mqtt";
import {
  DeviceStatus,
  OnlineMessage,
  UpdateCommand,
  loadFleet,
  parsePayload,
  parseTopic,
  subscriptions,
  topics,
  type Fleet,
  type Issue,
} from "@medibox/contract";
import { RolloutEngine, type EngineState, type Observed } from "./engine";
import { GitSource, type GitSnapshot } from "./git";

export interface ControllerOptions {
  /** URL or local path of the GitOps repository. */
  gitRepo: string;
  gitBranch: string;
  /** Path of the fleet directory inside the repository, e.g. "fleet" or "sim/fleet". */
  fleetPath: string;
  /** Where the controller keeps its checkout of the repository. */
  workdir: string;
  /** Rollout state file; null = in memory (tests). */
  statePath: string | null;
  mqttUrl: string;
  pollIntervalMs: number;
  tickMs?: number;
  clientId?: string;
  log?: (line: string) => void;
}

/**
 * The rollout controller: Git (desired state) + MQTT (reported state) → rollout engine
 * → retained update commands. Runs as a single process / single Deployment on k3s.
 */
export class Controller {
  readonly engine: RolloutEngine;
  fleet: Fleet | null = null;
  snapshot: GitSnapshot | null = null;
  validationErrors: Issue[] = [];
  syncError: string | null = null;
  lastSyncAt: number | null = null;

  private readonly observed = new Map<string, Observed>();
  /** Retained update command per device as the broker has it ("" = none). */
  private readonly retained = new Map<string, string>();
  private readonly git: GitSource;
  private readonly log: (line: string) => void;
  private client: MqttClient | null = null;
  private pollTimer: NodeJS.Timeout | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private syncing = false;
  private lastInvalidCommit: string | null = null;

  constructor(private readonly opts: ControllerOptions) {
    this.log = opts.log ?? ((l) => console.log(`${new Date().toLocaleTimeString()} ${l}`));
    this.git = new GitSource(opts.gitRepo, opts.gitBranch, opts.workdir);
    this.engine = new RolloutEngine(this.loadState(), (l) => this.log(`rollout: ${l}`));
  }

  async start(): Promise<void> {
    const client = mqtt.connect(this.opts.mqttUrl, {
      clientId: this.opts.clientId ?? "medibox-controller",
      clean: true,
      reconnectPeriod: 2000,
    });
    this.client = client;
    client.on("error", () => {});
    client.on("message", (topic, payload) => this.onMessage(topic, payload));
    client.on("connect", () => {
      void client.subscribeAsync([subscriptions.status, subscriptions.online, "medibox/+/cmd/update"], { qos: 1 });
    });
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    this.log(`mqtt: connected to ${this.opts.mqttUrl}`);
    await new Promise((r) => setTimeout(r, 300)); // let the retained status/commands arrive

    await this.sync();
    this.pollTimer = setInterval(() => void this.sync(), this.opts.pollIntervalMs);
    this.tickTimer = setInterval(() => this.tick(), this.opts.tickMs ?? 1000);
  }

  async stop(): Promise<void> {
    clearInterval(this.pollTimer);
    clearInterval(this.tickTimer);
    await this.client?.endAsync();
    this.client = null;
  }

  /** Read the committed desired state from Git (M4) and start a rollout if the target changed. */
  async sync(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const snap = await this.git.sync();
      this.syncError = null;
      this.lastSyncAt = Date.now();
      const isNew = snap.commit !== this.snapshot?.commit;
      if (isNew) this.log(`git: ${snap.commit.slice(0, 7)} "${snap.subject}"`);

      const res = await loadFleet(path.join(snap.dir, this.opts.fleetPath));
      if (!res.fleet) {
        // M4: an invalid desired state is never rolled out – keep the last valid one
        this.validationErrors = res.errors;
        if (this.lastInvalidCommit !== snap.commit) {
          this.log(`git: ${this.opts.fleetPath}/ in ${snap.commit.slice(0, 7)} is INVALID – ignored, nothing rolled out:`);
          for (const e of res.errors) this.log(`  ${e.file}: ${e.message}`);
          this.lastInvalidCommit = snap.commit;
        }
        this.snapshot = snap;
        return;
      }
      this.validationErrors = [];
      this.snapshot = snap;
      this.fleet = res.fleet;
      if (this.engine.onDesiredState(res.fleet, snap.commit, Date.now())) this.saveState();
      this.tick();
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0]!;
      if (msg !== this.syncError) this.log(`git: sync failed – ${msg}`);
      this.syncError = msg;
    } finally {
      this.syncing = false;
    }
  }

  /** Evaluate the rollout and make the retained commands match the desired ones. */
  tick(): void {
    if (!this.fleet) return;
    if (this.engine.evaluate(this.fleet, this.observed, Date.now())) this.saveState();
    this.reconcileCommands();
  }

  private onMessage(topic: string, payload: Buffer): void {
    const t = parseTopic(topic);
    if (!t) return;
    if (t.kind === "updateCommand") {
      this.retained.set(t.deviceId, payload.toString());
      return;
    }
    const o = this.observed.get(t.deviceId) ?? {};
    if (t.kind === "status") {
      const res = parsePayload(DeviceStatus, payload);
      if (!res.ok) return;
      const prev = o.status;
      o.status = res.value;
      if (prev?.state !== res.value.state || prev?.fwVersion !== res.value.fwVersion) {
        const s = res.value;
        this.log(`device: ${s.deviceId} ${s.fwVersion} ${s.state}${s.reason ? ` (${s.reason})` : ""}`);
      }
    } else if (t.kind === "online") {
      const res = parsePayload(OnlineMessage, payload);
      if (!res.ok) return;
      if (o.online !== res.value.online) this.log(`device: ${t.deviceId} ${res.value.online ? "online" : "OFFLINE"}`);
      o.online = res.value.online;
    }
    this.observed.set(t.deviceId, o);
    this.tick();
  }

  private reconcileCommands(): void {
    const client = this.client;
    if (!client?.connected || !this.fleet) return;
    const desired = this.engine.desiredCommands(this.fleet);
    for (const d of this.retained.keys()) if (!desired.has(d)) desired.set(d, null);

    for (const [deviceId, cmd] of desired) {
      const current = this.retained.get(deviceId) ?? "";
      if (sameCommand(current, cmd)) continue;
      const payload = cmd ? JSON.stringify(cmd) : "";
      this.retained.set(deviceId, payload); // optimistic; the broker echoes it back
      void client.publishAsync(topics.updateCommand(deviceId), payload, { qos: 1, retain: true }).catch(() => {});
      this.log(cmd ? `command: ${deviceId} ← update to ${cmd.version} (${cmd.rolloutId})` : `command: ${deviceId} ← cleared`);
    }
  }

  /** Data for the status API (M5: per device target version, reported version, state). */
  status() {
    const r = this.engine.current;
    const release = r && this.fleet?.releases.get(r.version);
    return {
      now: Date.now(),
      git: {
        repo: this.opts.gitRepo,
        branch: this.opts.gitBranch,
        fleetPath: this.opts.fleetPath,
        commit: this.snapshot?.commit ?? null,
        subject: this.snapshot?.subject ?? null,
        lastSyncAt: this.lastSyncAt,
        error: this.syncError,
      },
      validation: { ok: this.validationErrors.length === 0, errors: this.validationErrors },
      target: this.fleet?.target.spec.release ?? null,
      rollout: r
        ? {
            ...r,
            waves: release?.spec.rollout.waves ?? [],
            healthDeadlineSeconds: release?.spec.rollout.healthDeadlineSeconds ?? null,
            failureThreshold: release?.spec.rollout.failureThreshold ?? null,
          }
        : null,
      devices: this.fleet ? this.engine.view(this.fleet, this.observed) : [],
      history: this.engine.state.rollouts
        .slice(0, -1)
        .reverse()
        .slice(0, 8)
        .map(({ rolloutId, state, startedAt, finishedAt, reason }) => ({ rolloutId, state, startedAt, finishedAt, reason })),
    };
  }

  private loadState(): EngineState {
    const p = this.opts.statePath;
    if (p && existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as EngineState;
    return { rollouts: [] };
  }

  private saveState(): void {
    const p = this.opts.statePath;
    if (!p) return;
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(`${p}.tmp`, JSON.stringify(this.engine.state, null, 2));
    renameSync(`${p}.tmp`, p);
  }
}

/** Same rollout/version/artifact → no need to publish again (issuedAt is ignored). */
function sameCommand(currentPayload: string, desired: UpdateCommand | null): boolean {
  if (!desired) return currentPayload === "";
  if (currentPayload === "") return false;
  const res = parsePayload(UpdateCommand, currentPayload);
  if (!res.ok) return false;
  const c = res.value;
  return c.rolloutId === desired.rolloutId && c.version === desired.version && c.sha256 === desired.sha256 && c.url === desired.url;
}
