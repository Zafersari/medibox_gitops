/**
 * Manual stand-in for the controller (until step 4): send one update command to one device.
 *
 *   npm run sim:release -- 1.1.0          # build the release first
 *   npm run sim:update -- medibox-01 1.1.0
 *   npm run sim:update -- medibox-01 --clear   # remove the retained command
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import mqtt from "mqtt";
import { parse } from "yaml";
import { FirmwareRelease, UpdateCommand, makeRolloutId, topics } from "@medibox/contract";
import { repoRoot } from "./firmware";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { clear: { type: "boolean", default: false } } });
const [deviceId, version] = positionals;
if (!deviceId || (!version && !values.clear)) {
  console.error("usage: npm run sim:update -- <deviceId> <version> | <deviceId> --clear");
  process.exit(1);
}

const client = await mqtt.connectAsync(process.env.MQTT_URL ?? "mqtt://localhost:1883", { clientId: `manual-update-${process.pid}` });

if (values.clear) {
  await client.publishAsync(topics.updateCommand(deviceId), "", { qos: 1, retain: true });
  console.log(`cleared update command for ${deviceId}`);
} else {
  const file = path.join(repoRoot, "artifacts", "sim", `medibox-${version}.yaml`);
  const release = FirmwareRelease.parse(parse(readFileSync(file, "utf8")));
  const cmd: UpdateCommand = UpdateCommand.parse({
    rolloutId: makeRolloutId(version!, `manual${Date.now().toString(16)}`),
    version,
    url: release.spec.artifact.url,
    sha256: release.spec.artifact.sha256,
    signature: release.spec.artifact.signature,
    issuedAt: Date.now(),
  });
  await client.publishAsync(topics.updateCommand(deviceId), JSON.stringify(cmd), { qos: 1, retain: true });
  console.log(`sent update ${version} to ${deviceId} (rollout ${cmd.rolloutId})`);
}
await client.endAsync();
