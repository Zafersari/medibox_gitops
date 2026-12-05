/**
 * Create a simulated firmware release (artifact + signed manifest).
 *
 *   npm run sim:release -- 1.1.0
 *   npm run sim:release -- 1.2.0 --selftest fail:sensor
 *   npm run sim:release -- 1.3.0 --bad-signature
 *   npm run sim:release -- 1.1.0 --fleet fleet     # also writes fleet/releases/1.1.0.yaml
 *
 * --selftest: pass | fail:sensor | fail:mqtt | crash
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Version } from "@medibox/contract";
import { SELFTEST_BEHAVIOURS, ensureDevKeys, repoRoot, type SelftestBehaviour } from "./firmware";
import { createSimRelease, manifestToYaml } from "./release";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    selftest: { type: "string", default: "pass" },
    "bad-signature": { type: "boolean", default: false },
    "bad-hash": { type: "boolean", default: false },
    fleet: { type: "string" },
    "base-url": { type: "string", default: process.env.ARTIFACT_BASE_URL ?? "http://localhost:8080" },
    "health-deadline": { type: "string", default: "600" },
  },
});

const version = positionals[0];
if (!version || !Version.safeParse(version).success) {
  console.error("usage: npm run sim:release -- <version> [--selftest pass|fail:sensor|fail:mqtt|crash] [--bad-signature] [--bad-hash] [--fleet <dir>]");
  process.exit(1);
}
if (!SELFTEST_BEHAVIOURS.includes(values.selftest as SelftestBehaviour)) {
  console.error(`--selftest must be one of: ${SELFTEST_BEHAVIOURS.join(", ")}`);
  process.exit(1);
}

const { privateKeyPem } = ensureDevKeys();
const { file, manifest } = createSimRelease({
  version,
  selftest: values.selftest as SelftestBehaviour,
  badSignature: values["bad-signature"],
  badHash: values["bad-hash"],
  privateKeyPem,
  artifactDir: path.join(repoRoot, "artifacts", "sim"),
  baseUrl: values["base-url"]!,
  healthDeadlineSeconds: Number(values["health-deadline"]),
});
console.log(`artifact: ${path.relative(repoRoot, file)}`);

const yaml = manifestToYaml(manifest);
// always keep a copy next to the artifact (used by "npm run sim:update")
writeFileSync(path.join(repoRoot, "artifacts", "sim", `medibox-${version}.yaml`), yaml);
if (values.fleet) {
  const out = path.resolve(process.env.INIT_CWD ?? process.cwd(), values.fleet, "releases", `${version}.yaml`);
  writeFileSync(out, yaml);
  console.log(`manifest: ${path.relative(repoRoot, out)}`);
} else {
  console.log(`\n${yaml}`);
}
