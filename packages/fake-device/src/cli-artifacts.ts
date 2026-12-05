/**
 * Serve simulated firmware artifacts over HTTP (development stand-in for GitHub Releases).
 *   npm run artifacts          # http://localhost:8080/medibox-<version>.bin
 */
import path from "node:path";
import { startArtifactServer } from "./artifact-server";
import { repoRoot } from "./firmware";

const dir = path.join(repoRoot, "artifacts", "sim");
const port = Number(process.env.ARTIFACT_PORT ?? 8080);
const { url } = await startArtifactServer({ dir, port, log: (l) => console.log(`artifacts: ${l}`) });
console.log(`artifacts: serving ${path.relative(repoRoot, dir)} on ${url}`);
