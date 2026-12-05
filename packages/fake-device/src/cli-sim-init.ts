/**
 * Create the simulated demo releases in sim/fleet/releases (signed with the local dev key).
 *   npm run sim:init            # creates missing releases
 *   npm run sim:init -- --force # recreate all
 */
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ensureDevKeys, repoRoot, type SelftestBehaviour } from "./firmware";
import { createSimRelease, manifestToYaml } from "./release";

const { values } = parseArgs({ options: { force: { type: "boolean", default: false } } });

const RELEASES: Array<{ version: string; selftest?: SelftestBehaviour; badSignature?: boolean }> = [
  { version: "1.0.0" },
  { version: "1.1.0" },
  { version: "1.2.0", selftest: "fail:sensor" },
  { version: "1.3.0", badSignature: true },
];

const { privateKeyPem } = ensureDevKeys();
const fleetDir = path.join(repoRoot, "sim", "fleet", "releases");
const baseUrl = process.env.ARTIFACT_BASE_URL ?? "http://localhost:8080";

for (const r of RELEASES) {
  const out = path.join(fleetDir, `${r.version}.yaml`);
  const bin = path.join(repoRoot, "artifacts", "sim", `medibox-${r.version}.bin`);
  if (!values.force && existsSync(out) && existsSync(bin)) {
    console.log(`exists   ${r.version}`);
    continue;
  }
  const { manifest } = createSimRelease({
    ...r, privateKeyPem, artifactDir: path.join(repoRoot, "artifacts", "sim"), baseUrl, healthDeadlineSeconds: 60,
  });
  const yaml = manifestToYaml(manifest);
  writeFileSync(out, yaml);
  writeFileSync(path.join(repoRoot, "artifacts", "sim", `medibox-${r.version}.yaml`), yaml);
  console.log(`created  ${r.version}  ${manifest.spec.notes}`);
}
console.log(`\nsim/fleet/releases is ready – commit it, then start the controller (npm run controller).`);
