# medibox-gitops

GitOps firmware rollout & fallback for the MediBox ESP32 fleet – WPF2 (DevOps), FH Campus Wien.
Topic 02 of the WPF2 catalogue, applied to MediBox (temperature + box-opened telemetry).

```
 fleet/ (Git)  ──►  rollout controller  ──MQTT──►  MediBox devices (ESP32 / simulated)
     ▲                    │    ▲                         │
     │ PR with manifest   │    └──── status / telemetry ─┘
 CI: build, sign, publish │
                          └──►  Mosquitto + PostgreSQL (telemetry, dedup, gaps)
```

## Repository layout

| Path | Content | Requirement |
|---|---|---|
| `fleet/` | desired state: device groups, release manifests, fleet target | M4 |
| `packages/contract/` | shared MQTT contract + manifest schemas and validation (TypeScript, zod) | M1–M6 |
| `packages/ingest/` | telemetry ingest: MQTT → SQLite, deduplication, gap report | M9 |
| `packages/fake-device/` | simulated MediBox devices, simulated releases, artifact server | M1–M3, S3 |
| `packages/controller/` | rollout controller: Git → waves → MQTT, abort, pause, dashboard | M5, M6 |
| `sim/fleet/` | desired state of the simulated fleet (the controller's default) | M4 |
| `deploy/` | Docker Compose with Mosquitto for local development | M9 |
| `scripts/` | `validate-fleet.ts` (CI check), `send-sample-telemetry.ts` (manual test) | M4, M9 |
| `test-utils/` | in-process MQTT broker for tests (no Docker needed) | – |
| `docs/mqtt-contract.md` | topics, payloads, device update states | M2, M3 |
| `.github/workflows/` | CI | M4, M7 |

Coming next: `firmware/` (ESP-IDF, M1–M3), the firmware pipeline (M7) and `deploy/k8s/` (k3s).

## Getting started

Requires Node.js 22.13+ (SQLite is built into Node) and Docker for the broker.

```bash
npm install
npm test            # unit + integration tests (uses an in-process broker)
npm run validate    # validate fleet/ (same check as in CI)
npm run typecheck
```

## Telemetry storage (M9)

Only the MQTT broker runs in Docker; telemetry goes into a SQLite file (`data/telemetry.db`).

```bash
npm run broker:up   # Mosquitto on localhost:1883
npm run ingest      # terminal 2: subscribes to medibox/+/telemetry and stores it
npm run sample      # terminal 3: 10 test messages with one gap and one duplicate
npm run report      # messages per device, duplicates ignored, gaps
```

- **Deduplication:** primary key `(device_id, seq)` – a resent message is stored once and
  logged in the `duplicates` table.
- **Gap detection:** `GAP_QUERY` in `packages/ingest/src/store.ts` (SQL window function `LAG`).
- **No data loss while ingest is down:** the ingest service uses a persistent MQTT session,
  so Mosquitto keeps QoS 1 telemetry for it until it is back.

## Simulated devices

Until the ESP32 boards are available, `packages/fake-device` simulates MediBox devices.
They speak exactly the MQTT contract and behave like the planned firmware: telemetry with a
persistent sequence number, store-and-forward, two OTA slots, SHA-256 + signature check,
self-test and local rollback. Device "flash" is kept in `data/devices/<id>.json`.

```bash
npm run broker:up
npm run artifacts                              # terminal 2: firmware download server (:8080)
npm run devices                                # terminal 3: medibox-01 + medibox-02, interactive
npm run sim:release -- 1.1.0                   # build + sign a simulated release
npm run sim:release -- 1.2.0 --selftest fail:sensor
npm run sim:update -- medibox-01 1.1.0         # manual update command (until the controller exists)
```

Simulator commands: `status`, `net off|on [id]`, `box [id]`, `power [id]`, `reset [id]`, `help`.

A simulated release behaves like real firmware – the fault is in the **release**, not in the device:

| `--selftest` / flag | Result on the device |
|---|---|
| `pass` (default) | DOWNLOADING → VERIFYING → PENDING_SELFTEST → SUCCESS |
| `fail:sensor` | self-test fails → local rollback (no network needed) |
| `fail:mqtt` | network reachable but no MQTT session → local rollback; network down → wait, no rollback |
| `crash` | crash during boot → bootloader returns to the previous slot |
| `--bad-signature` / `--bad-hash` | VERIFY_FAILED, image never booted |

The development signing key is created in `keys/` on first use; only the public key is committed.

## Rollout controller (M5, M6)

The controller follows the **committed** state of a Git branch, compares it with what the
devices report and sends retained update commands wave by wave.

```bash
npm run sim:init                 # once: signed simulated releases 1.0.0–1.3.0 in sim/fleet/releases
git add sim && git commit -m "Simulated releases"

npm run broker:up
npm run artifacts                # terminal 2
npm run devices                  # terminal 3
npm run controller               # terminal 4 – dashboard: http://localhost:8090
```

Then change `spec.release` in `sim/fleet/target.yaml` and **commit**:

| Change | What happens |
|---|---|
| `1.1.0` | canary updated first, then rest → COMPLETED |
| `1.2.0` | canary fails its self-test and rolls back locally → rollout ABORTED, `medibox-02` never gets the release |
| `git revert HEAD` | rollout rollback (S1): a normal rollout of the previous version |
| `1.3.0` | invalid signature → VERIFY_FAILED on the canary → ABORTED |
| `net off 01` in the simulator during a rollout | rollout PAUSED after the health deadline (60 s) – no abort, no rollback; continues after `net on 01` |
| invalid manifest (e.g. target without release) | ignored, shown on the dashboard, nothing rolled out |

| Env | Default | |
|---|---|---|
| `GIT_REPO` | this folder | URL or path, e.g. `https://github.com/Zafersari/medibox-gitops.git` (then a push is needed) |
| `GIT_BRANCH` | `main` | |
| `FLEET_PATH` | `sim/fleet` | `fleet` for the real devices |
| `POLL_INTERVAL` | `10` | seconds between Git polls |
| `HTTP_PORT` | `8090` | status API (`/api/status`) and dashboard |

Rollout state is kept in `data/controller/rollouts.json`, so a restarted controller continues.

## How a rollout is started

1. CI builds and signs a firmware release and opens a pull request that adds
   `fleet/releases/<version>.yaml` and changes `fleet/target.yaml`.
2. The `fleet-validate` workflow checks the manifests; an invalid manifest cannot be merged.
3. After the merge the controller sees the new target and rolls it out wave by wave
   (`rollout.waves`, canary first).
4. Rolling the whole fleet back = `git revert` of the merge commit.
