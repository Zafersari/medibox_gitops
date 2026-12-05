import { createHash } from "node:crypto";
import mqtt, { type MqttClient } from "mqtt";
import {
  DeviceStatus,
  OnlineMessage,
  Telemetry,
  UpdateCommand,
  UpdateState,
  parsePayload,
  topics,
} from "@medibox/contract";
import { parseSimFirmware, verifyImage } from "./firmware";
import { StateFile, type DeviceState, type Slot } from "./state";

/*
 * Simulated MediBox device. Behaves like the planned ESP32 firmware (M1–M3) and
 * speaks exactly the MQTT contract, so the controller cannot tell it apart from
 * a real board:
 *  - telemetry with a persistent sequence number + store-and-forward buffer (M1)
 *  - two OTA slots, download, SHA-256 + signature check before booting (M2)
 *  - self-test after boot, local rollback without any server (M3)
 *  - a network outage is NOT a firmware fault: no rollback, just wait (M3)
 */

export interface Timings {
  /** Interval for temperature telemetry; 0 = only manual tick(). */
  telemetryIntervalMs: number;
  rebootMs: number;
  /** Simulated transfer time – long enough to cut the network during a download. */
  downloadMs: number;
  downloadRetries: number;
  downloadRetryDelayMs: number;
  /** After DOWNLOAD_FAILED the device tries the same update again after this time. */
  retryDownloadAfterMs: number;
  /** Duration of the local part of the self-test (sensor, flash). */
  selftestMs: number;
  /** Chance per telemetry tick that the box is opened/closed. */
  boxEventChance: number;
}

export const DEFAULT_TIMINGS: Timings = {
  telemetryIntervalMs: 5000,
  rebootMs: 2000,
  downloadMs: 3000,
  downloadRetries: 3,
  downloadRetryDelayMs: 2000,
  retryDownloadAfterMs: 30_000,
  selftestMs: 2000,
  boxEventChance: 0.05,
};

export interface FakeDeviceOptions {
  deviceId: string;
  mqttUrl: string;
  /** Firmware version on first start (when there is no state file yet). */
  initialVersion?: string;
  /** JSON file that plays the role of flash/NVS; null = in memory only. */
  statePath?: string | null;
  /** Public key for the firmware signature (built into the real firmware). */
  publicKeyPem: string;
  timings?: Partial<Timings>;
  log?: (line: string) => void;
}

export interface DeviceSnapshot {
  deviceId: string;
  powered: boolean;
  network: boolean;
  connected: boolean;
  fwVersion: string;
  slots: string;
  state: UpdateState;
  pending: string | null;
  buffered: number;
  seq: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const other = (s: Slot): Slot => (s === "a" ? "b" : "a");

export class FakeDevice {
  readonly id: string;
  private readonly opts: FakeDeviceOptions;
  private readonly t: Timings;
  private readonly file: StateFile;
  private readonly log: (line: string) => void;
  private state: DeviceState;

  private client: MqttClient | null = null;
  private flushingClient: MqttClient | null = null;
  private network = true;
  private powered = false;
  /** Increases on every boot; async flows stop when it changed (reboot / power off). */
  private bootGen = 0;
  private telemetryTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private busy = false;
  private latestCommand: UpdateCommand | null = null;
  private temperature = 21 + Math.random();
  private boxOpen = false;

  constructor(opts: FakeDeviceOptions) {
    this.opts = opts;
    this.id = opts.deviceId;
    this.t = { ...DEFAULT_TIMINGS, ...opts.timings };
    this.file = new StateFile(opts.statePath ?? null);
    this.log = (l) => (opts.log ?? console.log)(`[${this.id}] ${l}`);
    this.state = this.file.load(opts.initialVersion ?? "1.0.0");
  }

  // -------------------------------------------------------------------------
  // public API (used by the simulator CLI and the tests)
  // -------------------------------------------------------------------------

  get fwVersion(): string {
    return this.state.slots[this.state.active]!;
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  async start(): Promise<void> {
    if (this.powered) return;
    this.powered = true;
    this.boot();
  }

  /** Power off: the connection drops without DISCONNECT, so the broker sends the last will. */
  async stop(): Promise<void> {
    this.powered = false;
    this.bootGen++;
    this.goOffline();
    clearTimeout(this.retryTimer);
  }

  /** Power cycle (simulated power loss). Flash content – seq, slots, buffer – survives. */
  async powerCycle(): Promise<void> {
    this.log("power cycle");
    await this.reboot();
  }

  /** Simulate a network outage (Wi-Fi gone) or its end. */
  setNetwork(up: boolean): void {
    if (up === this.network) return;
    this.network = up;
    if (!up) {
      this.log("network DOWN");
      this.disconnectAbruptly();
    } else {
      this.log("network UP");
      this.connect();
    }
  }

  /** Produce one temperature reading (called by the timer, or manually in tests). */
  tick(): void {
    if (!this.powered) return;
    if (this.state.pending?.booted && this.state.pending.selftest === "fail:sensor") return; // sensor broken
    this.temperature = Math.min(26, Math.max(18, this.temperature + (Math.random() - 0.5) * 0.6));
    this.pushTelemetry({ type: "temperature", celsius: Math.round(this.temperature * 10) / 10 });
    if (Math.random() < this.t.boxEventChance) this.boxEvent();
  }

  /** Box opened/closed (reed switch). */
  boxEvent(open = !this.boxOpen): void {
    if (!this.powered) return;
    this.boxOpen = open;
    this.pushTelemetry({ type: "box", open });
  }

  snapshot(): DeviceSnapshot {
    const s = this.state;
    return {
      deviceId: this.id,
      powered: this.powered,
      network: this.network,
      connected: this.connected,
      fwVersion: this.fwVersion,
      slots: `a=${s.slots.a ?? "-"}${s.active === "a" ? "*" : ""} b=${s.slots.b ?? "-"}${s.active === "b" ? "*" : ""}`,
      state: s.lastStatus.state,
      pending: s.pending ? `${s.pending.targetVersion} (${s.pending.booted ? "booted" : "installed"})` : null,
      buffered: s.buffer.length,
      seq: s.seq,
    };
  }

  // -------------------------------------------------------------------------
  // boot, bootloader and self-test (M3)
  // -------------------------------------------------------------------------

  private boot(): void {
    const gen = ++this.bootGen;
    const p = this.state.pending;
    if (p?.booted) {
      // ESP-IDF bootloader: the new image was booted before but never confirmed
      // (crash or power loss during the self-test) → back to the previous slot.
      this.state.active = other(this.state.active);
      this.markFailed(p.rolloutId);
      this.state.pending = null;
      void this.setStatus("ROLLED_BACK", { rolloutId: p.rolloutId, targetVersion: p.targetVersion,
        reason: p.selftest === "crash" ? "boot:crash" : "boot:unconfirmed" });
      this.log(`bootloader: ${p.targetVersion} was not confirmed → back to ${this.fwVersion}`);
    } else if (p) {
      p.booted = true;
      this.save();
    }
    this.log(`boot fw ${this.fwVersion} (slot ${this.state.active})${this.state.pending ? " – unconfirmed, running self-test" : ""}`);

    if (this.t.telemetryIntervalMs > 0) this.telemetryTimer = setInterval(() => this.tick(), this.t.telemetryIntervalMs);
    this.connect();
    if (this.state.pending) void this.runSelftest(gen);
    else this.maybeStartUpdate();
  }

  private async runSelftest(gen: number): Promise<void> {
    const p = this.state.pending!;
    void this.setStatus("PENDING_SELFTEST", { rolloutId: p.rolloutId, targetVersion: p.targetVersion, reason: null });
    await sleep(this.t.selftestMs);
    if (gen !== this.bootGen) return;

    switch (p.selftest) {
      case "crash":
        this.log("CRASH during start-up (simulated)");
        await this.reboot(); // not confirmed → bootloader rolls back on the next boot
        return;
      case "fail:sensor":
        this.log("self-test FAILED: sensor not readable");
        await this.localRollback("selftest:sensor");
        return;
      case "fail:mqtt":
        // Only a firmware fault if the network itself is reachable.
        if (!(await this.waitFor(() => this.network, gen))) return;
        this.log("self-test FAILED: network reachable, but no MQTT session possible with this firmware");
        await this.localRollback("selftest:mqtt");
        return;
      case "pass":
        this.log("self-test: local checks OK");
        if (!this.connected) this.log("self-test: waiting for the network – NO rollback, telemetry is buffered");
        if (!(await this.waitFor(() => this.connected, gen))) return;
        this.state.pending = null;
        await this.setStatus("SUCCESS", { rolloutId: p.rolloutId, targetVersion: p.targetVersion, reason: null });
        this.log(`self-test PASSED → ${this.fwVersion} confirmed as last known good`);
        this.maybeStartUpdate();
        return;
    }
  }

  /** The application itself goes back to the previous slot (no server involved). */
  private async localRollback(reason: string): Promise<void> {
    const p = this.state.pending!;
    this.state.active = other(this.state.active);
    this.state.pending = null;
    this.markFailed(p.rolloutId);
    await this.setStatus("ROLLED_BACK", { rolloutId: p.rolloutId, targetVersion: p.targetVersion, reason });
    this.log(`LOCAL ROLLBACK to ${this.fwVersion} (${reason})`);
    await this.reboot();
  }

  private async reboot(): Promise<void> {
    this.bootGen++;
    this.goOffline();
    await sleep(this.t.rebootMs);
    if (this.powered) this.boot();
  }

  private goOffline(): void {
    clearInterval(this.telemetryTimer);
    this.telemetryTimer = undefined;
    this.disconnectAbruptly();
  }

  // -------------------------------------------------------------------------
  // MQTT connection
  // -------------------------------------------------------------------------

  private connect(): void {
    if (!this.powered || !this.network || this.client) return;
    if (this.state.pending?.booted && this.state.pending.selftest === "fail:mqtt") {
      this.log("cannot open MQTT session (faulty firmware)");
      return;
    }
    const client = mqtt.connect(this.opts.mqttUrl, {
      clientId: this.id,
      clean: true,
      keepalive: 10,
      reconnectPeriod: 2000,
      connectTimeout: 5000,
      will: { topic: topics.online(this.id), payload: Buffer.from(JSON.stringify({ online: false })), qos: 1, retain: true },
    });
    this.client = client;
    client.on("error", () => {}); // connection errors are retried by mqtt.js
    client.on("connect", () => void this.onConnected(client));
    client.on("message", (topic, payload) => {
      if (topic === topics.updateCommand(this.id)) this.onCommand(payload);
    });
  }

  private async onConnected(client: MqttClient): Promise<void> {
    if (client !== this.client) return;
    try {
      const online: OnlineMessage = { online: true, fwVersion: this.fwVersion };
      await client.publishAsync(topics.online(this.id), JSON.stringify(online), { qos: 1, retain: true });
      await this.publishStatus();
      await client.subscribeAsync(topics.updateCommand(this.id), { qos: 1 });
    } catch {
      return; // connection dropped again – next "connect" event retries
    }
    void this.flush();
  }

  /** Drop the connection without DISCONNECT (like a real outage) → broker publishes the last will. */
  private disconnectAbruptly(): void {
    const c = this.client;
    this.client = null;
    if (c) c.end(true);
  }

  // -------------------------------------------------------------------------
  // telemetry + store-and-forward (M1)
  // -------------------------------------------------------------------------

  private pushTelemetry(data: { type: "temperature"; celsius: number } | { type: "box"; open: boolean }): void {
    const msg = { deviceId: this.id, fwVersion: this.fwVersion, seq: ++this.state.seq, ts: Date.now(), ...data } as Telemetry;
    this.state.buffer.push(msg);
    this.save();
    void this.flush();
  }

  /** Send buffered telemetry in order; a message leaves the buffer only after the broker's PUBACK. */
  private async flush(): Promise<void> {
    const client = this.client;
    if (!client?.connected || this.flushingClient === client) return;
    this.flushingClient = client;
    const resent = this.state.buffer.length > 1 ? this.state.buffer.length : 0;
    try {
      while (this.state.buffer.length && this.client === client && client.connected) {
        const msg = this.state.buffer[0]!;
        const ok = await Promise.race([
          client.publishAsync(topics.telemetry(this.id), JSON.stringify(msg), { qos: 1 }).then(() => true),
          sleep(5000).then(() => false),
        ]).catch(() => false);
        if (!ok || this.client !== client) break; // stays in the buffer; a possible duplicate is removed by the backend
        this.state.buffer.shift();
        this.save();
      }
      if (resent && this.state.buffer.length === 0) this.log(`store-and-forward: ${resent} buffered messages delivered`);
    } finally {
      if (this.flushingClient === client) this.flushingClient = null;
    }
  }

  // -------------------------------------------------------------------------
  // OTA update (M2)
  // -------------------------------------------------------------------------

  private onCommand(payload: Buffer): void {
    if (payload.length === 0) {
      this.latestCommand = null;
      return;
    }
    const res = parsePayload(UpdateCommand, payload);
    if (!res.ok) {
      this.log(`invalid update command ignored: ${res.error.split("\n")[0]}`);
      return;
    }
    this.latestCommand = res.value;
    this.maybeStartUpdate();
  }

  private maybeStartUpdate(): void {
    const cmd = this.latestCommand;
    if (!cmd || this.busy || this.state.pending || !this.powered) return;
    if (cmd.version === this.fwVersion) return; // already running it
    if (this.state.failedRollouts.includes(cmd.rolloutId)) return; // failed here before – never again
    this.busy = true;
    clearTimeout(this.retryTimer);
    void this.runUpdate(cmd, this.bootGen).finally(() => {
      this.busy = false;
    });
  }

  private async runUpdate(cmd: UpdateCommand, gen: number): Promise<void> {
    const ids = { rolloutId: cmd.rolloutId, targetVersion: cmd.version };
    this.log(`update ${this.fwVersion} → ${cmd.version} (${cmd.rolloutId})`);
    await this.setStatus("DOWNLOADING", { ...ids, reason: null });

    const image = await this.download(cmd, gen);
    if (gen !== this.bootGen) return; // rebooted / powered off meanwhile – the retained command restarts it
    if (!image) {
      await this.setStatus("DOWNLOAD_FAILED", { ...ids, reason: "download" });
      this.log(`download failed – keeping ${this.fwVersion}, retry in ${this.t.retryDownloadAfterMs / 1000}s`);
      this.retryTimer = setTimeout(() => this.maybeStartUpdate(), this.t.retryDownloadAfterMs);
      return;
    }

    await this.setStatus("VERIFYING", { ...ids, reason: null });
    const fw = parseSimFirmware(image);
    const reason =
      createHash("sha256").update(image).digest("hex") !== cmd.sha256 ? "sha256"
      : !verifyImage(image, cmd.signature, this.opts.publicKeyPem) ? "signature"
      : !fw ? "image"
      : fw.version !== cmd.version ? "version"
      : null;
    if (reason || !fw) {
      this.markFailed(cmd.rolloutId);
      await this.setStatus("VERIFY_FAILED", { ...ids, reason: reason ?? "image" });
      this.log(`verification FAILED (${reason}) – image rejected, never booted, staying on ${this.fwVersion}`);
      return;
    }

    // write into the inactive slot – the running slot is never touched
    const target = other(this.state.active);
    this.state.slots[target] = cmd.version;
    this.state.pending = { ...ids, previousVersion: this.fwVersion, selftest: fw.selftest, booted: false };
    this.state.active = target;
    this.save();
    this.log(`verified ✓ – written to slot ${target}, rebooting`);
    await this.reboot();
  }

  private async download(cmd: UpdateCommand, gen: number): Promise<Buffer | null> {
    for (let attempt = 1; attempt <= this.t.downloadRetries; attempt++) {
      if (gen !== this.bootGen) return null;
      const image = await this.downloadOnce(cmd.url, gen);
      if (image) return image;
      this.log(`download attempt ${attempt}/${this.t.downloadRetries} failed`);
      if (attempt < this.t.downloadRetries) await sleep(this.t.downloadRetryDelayMs);
    }
    return null;
  }

  private async downloadOnce(url: string, gen: number): Promise<Buffer | null> {
    // simulated transfer time; a network outage in this window breaks the download
    for (let waited = 0; waited < this.t.downloadMs; waited += 50) {
      if (!this.network || gen !== this.bootGen) return null;
      await sleep(Math.min(50, this.t.downloadMs - waited));
    }
    if (!this.network) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // status reporting
  // -------------------------------------------------------------------------

  /** Store + publish the update state. Awaitable, so a status is on the wire before a reboot. */
  private setStatus(
    state: UpdateState,
    extra: { rolloutId: string | null; targetVersion: string | null; reason: string | null },
  ): Promise<void> {
    this.state.lastStatus = { fwVersion: this.fwVersion, state, ...extra };
    this.save();
    return this.publishStatus();
  }

  private async publishStatus(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return; // retained status is republished after the next connect
    const status: DeviceStatus = { deviceId: this.id, ...this.state.lastStatus, fwVersion: this.fwVersion, ts: Date.now() };
    await client.publishAsync(topics.status(this.id), JSON.stringify(status), { qos: 1, retain: true }).catch(() => {});
  }

  private markFailed(rolloutId: string): void {
    if (!this.state.failedRollouts.includes(rolloutId)) this.state.failedRollouts.push(rolloutId);
  }

  private save(): void {
    this.file.save(this.state);
  }

  private async waitFor(cond: () => boolean, gen: number): Promise<boolean> {
    while (!cond()) {
      if (gen !== this.bootGen) return false;
      await sleep(100);
    }
    return gen === this.bootGen;
  }
}
