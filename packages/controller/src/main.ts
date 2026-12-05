/**
 * Rollout controller (M5, M6).
 *   npm run controller
 *
 * Env (all optional):
 *   GIT_REPO        URL or local path of the GitOps repo   (default: this repository, local)
 *   GIT_BRANCH      branch to follow                        (default: main)
 *   FLEET_PATH      fleet directory inside the repo         (default: sim/fleet)
 *   POLL_INTERVAL   seconds between Git polls               (default: 10)
 *   MQTT_URL        broker                                  (default: mqtt://localhost:1883)
 *   HTTP_PORT       status API + dashboard                  (default: 8090)
 */
import path from "node:path";
import { Controller } from "./controller";
import { startStatusServer } from "./http";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const dataDir = process.env.DATA_DIR ?? path.join(repoRoot, "data", "controller");

const controller = new Controller({
  gitRepo: process.env.GIT_REPO ?? repoRoot,
  gitBranch: process.env.GIT_BRANCH ?? "main",
  fleetPath: process.env.FLEET_PATH ?? "sim/fleet",
  workdir: path.join(dataDir, "checkout"),
  statePath: path.join(dataDir, "rollouts.json"),
  mqttUrl: process.env.MQTT_URL ?? "mqtt://localhost:1883",
  pollIntervalMs: Number(process.env.POLL_INTERVAL ?? 10) * 1000,
});

const http = await startStatusServer(controller, Number(process.env.HTTP_PORT ?? 8090));
console.log(`controller: following ${process.env.GIT_BRANCH ?? "main"} of ${process.env.GIT_REPO ?? repoRoot}`);
console.log(`controller: dashboard on ${http.url}`);
await controller.start();

const shutdown = async () => {
  await controller.stop();
  await http.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
