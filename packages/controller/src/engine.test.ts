import { describe, expect, it } from "vitest";
import { validateFleetDocs, type DeviceStatus, type Fleet, type UpdateState } from "@medibox/contract";
import { RolloutEngine, type Observed } from "./engine";

const COMMIT = "c0ffee1234567890";

function fleet(target: string, opts: { groups?: Record<string, string[]>; threshold?: number } = {}): Fleet {
  const groups = opts.groups ?? { canary: ["medibox-01"], rest: ["medibox-02", "medibox-03"] };
  const release = (v: string) => ({
    file: `releases/${v}.yaml`,
    data: {
      apiVersion: "medibox.dev/v1", kind: "FirmwareRelease", metadata: { name: `medibox-fw-${v}` },
      spec: {
        version: v,
        artifact: { url: `https://example.org/${v}.bin`, sha256: "a".repeat(64), signature: "QUJDRA==" },
        rollout: { waves: Object.keys(groups), healthDeadlineSeconds: 60, failureThreshold: opts.threshold ?? 1 },
      },
    },
  });
  const res = validateFleetDocs({
    groups: { file: "groups.yaml", data: { apiVersion: "medibox.dev/v1", kind: "DeviceGroups",
      spec: { groups: Object.entries(groups).map(([name, devices]) => ({ name, devices })) } } },
    target: { file: "target.yaml", data: { apiVersion: "medibox.dev/v1", kind: "FleetTarget", spec: { release: target } } },
    releases: ["1.0.0", "1.1.0", "1.2.0"].map(release),
  });
  if (!res.fleet) throw new Error(JSON.stringify(res.errors));
  return res.fleet;
}

const status = (deviceId: string, fwVersion: string, state: UpdateState = "IDLE", rolloutId: string | null = null, reason: string | null = null): DeviceStatus =>
  ({ deviceId, fwVersion, state, rolloutId, targetVersion: null, reason, ts: 0 });

function world(versions: Record<string, string>) {
  const observed = new Map<string, Observed>();
  for (const [d, v] of Object.entries(versions)) observed.set(d, { online: true, status: status(d, v) });
  return observed;
}

const commanded = (e: RolloutEngine, f: Fleet) =>
  [...e.desiredCommands(f)].filter(([, c]) => c).map(([d]) => d);

describe("RolloutEngine", () => {
  it("completes at once when every device already runs the target – no commands (M5)", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.0.0");
    e.onDesiredState(f, COMMIT, 0);
    e.evaluate(f, world({ "medibox-01": "1.0.0", "medibox-02": "1.0.0", "medibox-03": "1.0.0" }), 1);
    expect(e.current?.state).toBe("COMPLETED");
    expect(commanded(e, f)).toEqual([]);
  });

  it("updates the canary first and the rest only after the canary is healthy (M5)", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.1.0");
    const obs = world({ "medibox-01": "1.0.0", "medibox-02": "1.0.0", "medibox-03": "1.1.0" });
    e.onDesiredState(f, COMMIT, 0);
    e.evaluate(f, obs, 1);
    expect(e.current?.rolloutId).toBe("1.1.0@c0ffee1");
    expect(commanded(e, f)).toEqual(["medibox-01"]);

    obs.get("medibox-01")!.status = status("medibox-01", "1.1.0", "PENDING_SELFTEST", "1.1.0@c0ffee1");
    e.evaluate(f, obs, 2);
    expect(commanded(e, f)).toEqual(["medibox-01"]); // not confirmed yet

    obs.get("medibox-01")!.status = status("medibox-01", "1.1.0", "SUCCESS", "1.1.0@c0ffee1");
    e.evaluate(f, obs, 3);
    expect(e.current?.wave).toBe(1);
    expect(commanded(e, f)).toEqual(["medibox-01", "medibox-02"]); // 03 already runs 1.1.0 → no command

    obs.get("medibox-02")!.status = status("medibox-02", "1.1.0", "SUCCESS", "1.1.0@c0ffee1");
    e.evaluate(f, obs, 4);
    expect(e.current?.state).toBe("COMPLETED");
  });

  it("aborts when the canary rolls back locally – the rest never gets the release (M6)", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.2.0");
    const obs = world({ "medibox-01": "1.1.0", "medibox-02": "1.1.0", "medibox-03": "1.1.0" });
    e.onDesiredState(f, COMMIT, 0);
    e.evaluate(f, obs, 1);
    obs.get("medibox-01")!.status = status("medibox-01", "1.1.0", "ROLLED_BACK", "1.2.0@c0ffee1", "selftest:sensor");
    e.evaluate(f, obs, 2);
    expect(e.current?.state).toBe("ABORTED");
    expect(e.current?.reason).toContain("medibox-01: ROLLED_BACK (selftest:sensor)");
    expect(commanded(e, f)).toEqual([]); // all commands cleared, medibox-02/03 never had one
    expect(e.current?.commanded).toEqual(["medibox-01"]);
  });

  it("does not count an offline device or a failed download as a failure – it pauses after the deadline (M6)", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.1.0");
    const obs = world({ "medibox-01": "1.0.0", "medibox-02": "1.0.0", "medibox-03": "1.0.0" });
    e.onDesiredState(f, COMMIT, 0);
    e.evaluate(f, obs, 1);

    obs.get("medibox-01")!.status = status("medibox-01", "1.0.0", "DOWNLOAD_FAILED", "1.1.0@c0ffee1", "download");
    obs.get("medibox-01")!.online = false;
    e.evaluate(f, obs, 30_000);
    expect(e.current?.state).toBe("RUNNING");

    e.evaluate(f, obs, 61_000); // health deadline 60 s exceeded
    expect(e.current?.state).toBe("PAUSED");
    expect(e.current?.reason).toContain("medibox-01 offline");
    expect(commanded(e, f)).toEqual(["medibox-01"]); // command stays – nothing is rolled back

    obs.set("medibox-01", { online: true, status: status("medibox-01", "1.1.0", "SUCCESS", "1.1.0@c0ffee1") });
    e.evaluate(f, obs, 70_000);
    expect(e.current?.state).toBe("RUNNING"); // resumed with the next wave
    expect(e.current?.wave).toBe(1);
  });

  it("aborts only when the failure threshold of the wave is reached", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.1.0", { groups: { canary: ["medibox-01", "medibox-02"], rest: ["medibox-03"] }, threshold: 2 });
    const obs = world({ "medibox-01": "1.0.0", "medibox-02": "1.0.0", "medibox-03": "1.0.0" });
    e.onDesiredState(f, COMMIT, 0);
    obs.get("medibox-01")!.status = status("medibox-01", "1.0.0", "VERIFY_FAILED", "1.1.0@c0ffee1", "signature");
    e.evaluate(f, obs, 1);
    expect(e.current?.state).toBe("RUNNING");
    obs.get("medibox-02")!.status = status("medibox-02", "1.0.0", "VERIFY_FAILED", "1.1.0@c0ffee1", "signature");
    e.evaluate(f, obs, 2);
    expect(e.current?.state).toBe("ABORTED");
  });

  it("ignores failures that belong to an older rollout", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const f = fleet("1.1.0");
    const obs = world({ "medibox-02": "1.0.0", "medibox-03": "1.0.0" });
    obs.set("medibox-01", { online: true, status: status("medibox-01", "1.0.0", "ROLLED_BACK", "1.2.0@deadbee", "selftest:sensor") });
    e.onDesiredState(f, COMMIT, 0);
    e.evaluate(f, obs, 1);
    expect(e.current?.state).toBe("RUNNING");
  });

  it("a new target supersedes the running rollout; an aborted target stays aborted until the target changes", () => {
    const e = new RolloutEngine({ rollouts: [] });
    const obs = world({ "medibox-01": "1.0.0", "medibox-02": "1.0.0", "medibox-03": "1.0.0" });
    e.onDesiredState(fleet("1.1.0"), COMMIT, 0);
    expect(e.onDesiredState(fleet("1.2.0"), "abcdef0000", 1)).toBe(true);
    expect(e.state.rollouts.map((r) => r.state)).toEqual(["SUPERSEDED", "RUNNING"]);

    obs.get("medibox-01")!.status = status("medibox-01", "1.0.0", "ROLLED_BACK", "1.2.0@abcdef0", "selftest:sensor");
    e.evaluate(fleet("1.2.0"), obs, 2);
    expect(e.current?.state).toBe("ABORTED");
    expect(e.onDesiredState(fleet("1.2.0"), "abcdef1111", 3)).toBe(false); // other commit, same target → no new rollout
    expect(e.onDesiredState(fleet("1.0.0"), "abcdef2222", 4)).toBe(true); // git revert → rollout of the old version (S1)
  });
});
