# Simulated fleet

Desired state for the simulated devices (`npm run devices`). The controller follows
`sim/fleet/` by default (`FLEET_PATH`), the real devices will use `fleet/`.

The release manifests are generated on each machine with `npm run sim:init`, because they are
signed with the local development key (`keys/`, private part not committed).

| Release | Behaviour |
|---|---|
| 1.0.0 | baseline, self-test passes |
| 1.1.0 | good update, self-test passes |
| 1.2.0 | self-test fails (sensor) → local rollback on the canary → rollout ABORTED |
| 1.3.0 | invalid signature → VERIFY_FAILED on the canary → rollout ABORTED |

Health deadline per wave: 60 s (short for the demo).
