import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/*
 * Simulated firmware image.
 * A real image is an ESP-IDF .bin; the simulated one is a small JSON document.
 * It goes through exactly the same pipeline: SHA-256, detached ECDSA P-256 signature,
 * download over HTTP, verification on the device. The `selftest` field decides how
 * the image behaves after booting – so a faulty RELEASE (not a faulty device) causes
 * the failure, just like with real firmware.
 */

export const SIM_FIRMWARE_MAGIC = "MEDIBOX-SIM-FW";

export type SelftestBehaviour =
  /** self-test passes */
  | "pass"
  /** sensor cannot be read → local rollback without any network */
  | "fail:sensor"
  /** network is reachable but this firmware cannot open an MQTT session → rollback */
  | "fail:mqtt"
  /** firmware crashes during boot → bootloader returns to the previous slot */
  | "crash";

export const SELFTEST_BEHAVIOURS: readonly SelftestBehaviour[] = ["pass", "fail:sensor", "fail:mqtt", "crash"];

export interface SimFirmware {
  magic: typeof SIM_FIRMWARE_MAGIC;
  version: string;
  selftest: SelftestBehaviour;
  builtAt: string;
}

export function buildSimFirmware(version: string, selftest: SelftestBehaviour = "pass"): Buffer {
  const fw: SimFirmware = { magic: SIM_FIRMWARE_MAGIC, version, selftest, builtAt: new Date().toISOString() };
  return Buffer.from(JSON.stringify(fw, null, 2) + "\n", "utf8");
}

export function parseSimFirmware(image: Buffer): SimFirmware | null {
  try {
    const fw = JSON.parse(image.toString("utf8")) as SimFirmware;
    if (fw.magic !== SIM_FIRMWARE_MAGIC || typeof fw.version !== "string") return null;
    if (!SELFTEST_BEHAVIOURS.includes(fw.selftest)) return null;
    return fw;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hash + signature – identical for simulated and real firmware
// ---------------------------------------------------------------------------

export const sha256Hex = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Detached ECDSA P-256 / SHA-256 signature, DER encoded, base64. Same as `openssl dgst -sha256 -sign`. */
export const signImage = (data: Buffer, privateKeyPem: string): string =>
  sign("sha256", data, privateKeyPem).toString("base64");

export function verifyImage(data: Buffer, signatureB64: string, publicKeyPem: string): boolean {
  try {
    return verify("sha256", data, publicKeyPem, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Development signing key (the real release key lives only in CI, see M7)
// ---------------------------------------------------------------------------

export const repoRoot = path.resolve(import.meta.dirname, "../../..");
export const DEV_PRIVATE_KEY = path.join(repoRoot, "keys", "dev-signing.key"); // git-ignored
export const DEV_PUBLIC_KEY = path.join(repoRoot, "keys", "dev-signing.pub.pem");

/** Load the development key pair, creating it on first use. */
export function ensureDevKeys(): { privateKeyPem: string; publicKeyPem: string } {
  if (!existsSync(DEV_PRIVATE_KEY)) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    mkdirSync(path.dirname(DEV_PRIVATE_KEY), { recursive: true });
    writeFileSync(DEV_PRIVATE_KEY, privateKey.export({ type: "pkcs8", format: "pem" }));
    writeFileSync(DEV_PUBLIC_KEY, publicKey.export({ type: "spki", format: "pem" }));
  }
  return {
    privateKeyPem: readFileSync(DEV_PRIVATE_KEY, "utf8"),
    publicKeyPem: readFileSync(DEV_PUBLIC_KEY, "utf8"),
  };
}
