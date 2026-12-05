/**
 * Device simulator: runs simulated MediBox devices and lets you inject faults live.
 *
 *   npm run devices                          # all devices from fleet/groups.yaml
 *   npm run devices -- --ids medibox-01      # only some devices
 *   npm run devices -- --interval 2          # telemetry every 2 s
 *
 * Env: MQTT_URL (default mqtt://localhost:1883)
 * Device state (flash/NVS) is kept in data/devices/<id>.json.
 */
import { rmSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { loadFleet } from "@medibox/contract";
import { FakeDevice } from "./device";
import { ensureDevKeys, repoRoot } from "./firmware";

const { values } = parseArgs({
  options: {
    ids: { type: "string" },
    fw: { type: "string", default: "1.0.0" },
    interval: { type: "string", default: "5" },
    fleet: { type: "string", default: path.join(repoRoot, "fleet") },
  },
});

let ids = values.ids?.split(",").map((s) => s.trim()).filter(Boolean);
if (!ids?.length) {
  const { fleet } = await loadFleet(path.resolve(process.env.INIT_CWD ?? process.cwd(), values.fleet!));
  ids = fleet ? fleet.groups.spec.groups.flatMap((g) => g.devices) : ["medibox-01", "medibox-02"];
}

const mqttUrl = process.env.MQTT_URL ?? "mqtt://localhost:1883";
const { publicKeyPem } = ensureDevKeys();
const stateFile = (id: string) => path.join(repoRoot, "data", "devices", `${id}.json`);

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "sim> " });
const log = (line: string) => {
  process.stdout.write(`\r\x1b[K${new Date().toLocaleTimeString()} ${line}\n`);
  rl.prompt(true);
};

const makeDevice = (id: string) =>
  new FakeDevice({
    deviceId: id,
    mqttUrl,
    initialVersion: values.fw,
    statePath: stateFile(id),
    publicKeyPem,
    timings: { telemetryIntervalMs: Number(values.interval) * 1000 },
    log,
  });

const devices = new Map(ids.map((id) => [id, makeDevice(id)]));
for (const d of devices.values()) await d.start();
console.log(`simulating ${ids.join(", ")} on ${mqttUrl} – type "help" for commands`);

/** "01" → medibox-01, "all" → every device */
function pick(arg: string | undefined): FakeDevice[] {
  if (!arg || arg === "all") return [...devices.values()];
  const d = [...devices.values()].find((x) => x.id === arg || x.id.endsWith(arg));
  if (!d) {
    log(`unknown device "${arg}"`);
    return [];
  }
  return [d];
}

const HELP = `commands:
  status                 table of all devices
  net off|on [id|all]    simulate a network outage / its end (default: all)
  box [id]               open/close the box (reed switch event)
  power [id]             power cycle – flash (seq, slots, buffer) survives
  reset [id|all]         factory reset: delete the device state, start again on --fw
  quit                   stop all devices
  (ids can be shortened: "01" = medibox-01)`;

rl.on("line", async (line) => {
  const [cmd, a, b] = line.trim().split(/\s+/);
  switch (cmd) {
    case "":
      break;
    case "status":
    case "s":
      console.table([...devices.values()].map((d) => d.snapshot()));
      break;
    case "net":
      if (a !== "on" && a !== "off") log('usage: net off|on [id|all]');
      else for (const d of pick(b)) d.setNetwork(a === "on");
      break;
    case "box":
      for (const d of pick(a)) d.boxEvent();
      break;
    case "power":
      for (const d of pick(a)) void d.powerCycle();
      break;
    case "reset":
      for (const d of pick(a)) {
        await d.stop();
        rmSync(stateFile(d.id), { force: true });
        const fresh = makeDevice(d.id);
        devices.set(d.id, fresh);
        await fresh.start();
        log(`[${d.id}] factory reset → ${values.fw}`);
      }
      break;
    case "help":
    case "h":
      console.log(HELP);
      break;
    case "quit":
    case "exit":
      rl.close();
      return;
    default:
      log(`unknown command "${cmd}" – type "help"`);
  }
  rl.prompt();
});

rl.on("close", async () => {
  for (const d of devices.values()) await d.stop();
  process.exit(0);
});
rl.prompt();
