import { describe, expect, it, vi } from "vitest";
import type { Scheduler } from "@cindy/maker-scheduler";

import {
  SchedulerToolRegistry,
  type SchedulerToolResult,
} from "../cindy_schedulerToolRegistry.js";
import {
  registerScheduleCreateTool,
  registerScheduleDeleteTool,
  registerScheduleGetTool,
  registerScheduleListRunsTool,
  registerScheduleListTool,
  registerSchedulePauseTool,
  registerScheduleResumeTool,
  registerScheduleRunNowTool,
  registerScheduleUpdateTool,
  type SchedulerDevice,
  type SchedulerRemoteDeps,
  type SchedulerRemoteResult,
} from "../scheduler/index.js";
import { filterSchedulesByText } from "../scheduler/list.js";

const LOCAL = [
  {
    id: "l1",
    name: "local heartbeat",
    prompt: "跟进 https://github.com/o/r/pull/1",
    status: "active",
  },
  { id: "l2", name: "weekly report", prompt: "report", status: "paused" },
];
const REMOTE = [
  {
    id: "r1",
    name: "PR heartbeat",
    prompt: "x",
    preRunHook: { command: "node gate.mjs https://github.com/o/r/pull/7" },
  },
  { id: "r2", name: "other", prompt: "y", targetSessionId: "sess-9" },
];
const DEVICES: SchedulerDevice[] = [
  { deviceId: "local", deviceName: "This Mac", local: true, available: true },
  {
    deviceId: "mbp",
    deviceName: "Dash Macbook Pro",
    local: false,
    available: true,
  },
  { deviceId: "old", deviceName: "Old PC", local: false, available: true },
  {
    deviceId: "off",
    deviceName: "Sleeping",
    local: false,
    available: false,
    unavailableReason: "REMOTE_DEVICE_OFFLINE",
  },
];

function setup(
  opts: {
    remote?: boolean;
    listDevices?: () => Promise<SchedulerDevice[]>;
    getLocalDeviceId?: () => string | null;
  } = {},
) {
  const scheduler = {
    list: vi.fn(async (filter?: { status?: string }) =>
      filter?.status
        ? LOCAL.filter((row) => row.status === filter.status)
        : LOCAL,
    ),
    get: vi.fn(
      async (id: string) => LOCAL.find((row) => row.id === id) ?? null,
    ),
    listRuns: vi.fn(async () => [{ id: "run-local" }]),
    pause: vi.fn(async (id: string) => ({ id, status: "paused" })),
    resume: vi.fn(async (id: string) => ({ id, status: "active" })),
    delete: vi.fn(async () => undefined),
    runNow: vi.fn(async () => ({ runId: "run-1" })),
    resolveInflightRunForSession: vi.fn(() => undefined),
    updateFromCurrent: vi.fn(async (id: string) => ({ id })),
  };
  const invoke = vi.fn(
    async (
      deviceId: string,
      op: string,
      args: unknown[],
    ): Promise<SchedulerRemoteResult> => {
      if (deviceId === "old") {
        return {
          ok: false,
          code: "REMOTE_UNSUPPORTED",
          message: "目标电脑的版本不支持远程管理定时任务",
        };
      }
      if (op === "list") return { ok: true, data: REMOTE };
      if (op === "get")
        return {
          ok: true,
          data: REMOTE.find((row) => row.id === args[0]) ?? null,
        };
      if (op === "list-runs") return { ok: true, data: [{ id: "run-remote" }] };
      if (op === "delete") return { ok: true, data: null };
      return { ok: true, data: { id: args[0], op } };
    },
  );
  const remote: SchedulerRemoteDeps = {
    listDevices: opts.listDevices ?? (async () => DEVICES),
    invoke,
  };
  const registry = new SchedulerToolRegistry();
  const deps = {
    getScheduler: () => scheduler as unknown as Scheduler,
    getLocalDeviceId: opts.getLocalDeviceId,
    ...(opts.remote === false ? {} : { remote }),
  };
  registerScheduleListTool(registry, deps);
  registerScheduleGetTool(registry, deps);
  registerScheduleListRunsTool(registry, deps);
  registerScheduleUpdateTool(registry, deps, () => ({
    sessionId: "caller",
    agentKind: "claude-code",
    workingDir: "",
  }));
  registerSchedulePauseTool(registry, deps);
  registerScheduleResumeTool(registry, deps);
  registerScheduleRunNowTool(registry, deps);
  registerScheduleDeleteTool(registry, deps);
  return { registry, scheduler, invoke };
}

function parse(result: SchedulerToolResult): Record<string, any> {
  const [block] = result.content;
  if (!block || block.type !== "text") throw new Error("expected text");
  return JSON.parse(block.text);
}

describe("cindy_scheduler cross-device routing", () => {
  it("returns the selected run and the device that actually passed the plugin host check", async () => {
    const s = setup();
    const completed = {
      id: "ran", status: "success",
      preRunHookResult: { automationHost: { reason: "HOST_VERIFIED", attemptedDeviceId: "mbp" } },
    };
    const skipped = {
      id: "skipped", status: "skipped",
      preRunHookResult: { automationHost: { reason: "HOST_MISMATCH", attemptedDeviceId: "mbp" } },
    };
    s.invoke.mockResolvedValueOnce({ ok: true, data: [skipped, completed] });
    const reply = parse(await s.registry.call("schedule_list_runs", { scheduleId: "r1", runId: "ran", device: "mbp" }));
    expect(reply.groups).toMatchObject([{ deviceId: "mbp", data: [{ ...completed, execution_device_id: "mbp" }] }]);
    s.invoke.mockResolvedValueOnce({ ok: true, data: [skipped, completed] });
    const other = parse(await s.registry.call("schedule_list_runs", { scheduleId: "r1", runId: "skipped", device: "mbp" }));
    expect(other.groups[0].data).toEqual([skipped]);
  });

  it("preserves the local data array and reports summary coverage with or without remote support", async () => {
    for (const remote of [true, false]) {
      const s = setup({ remote });
      const payload = parse(await s.registry.call("schedule_list", {}));
      expect(payload).toEqual({
        ok: true,
        data: LOCAL.map(({ prompt, ...row }) => ({ ...row, promptChars: prompt.length })),
        scope: "local",
        page: {
          total: 2, offset: 0, limit: 10, hasMore: false, nextOffset: null,
          compact: true, detail: expect.stringContaining("schedule_get"),
        },
        ...(remote ? { note: expect.stringContaining('device="all"') } : {}),
      });
      expect(s.invoke).not.toHaveBeenCalled();
    }
  });

  it("pages each device independently after filtering without sending paging options to older peers", async () => {
    const s = setup();
    const first = parse(await s.registry.call("schedule_list", { device: "all", limit: 1, query: "heartbeat" }));
    expect(first.groups.slice(0, 2)).toMatchObject([
      { data: [{ id: "l1" }], page: { total: 1, hasMore: false, nextOffset: null } },
      { data: [{ id: "r1", hasPreRunHook: true }], page: { total: 1, hasMore: false, nextOffset: null } },
    ]);
    expect(first.groups[1].data[0]).not.toHaveProperty("preRunHook");
    expect(s.invoke).toHaveBeenCalledWith("mbp", "list", [undefined]);
    const second = parse(await s.registry.call("schedule_list", { device: "all", limit: 1, offset: 1 }));
    expect(second.groups.slice(0, 2)).toMatchObject([
      { data: [{ id: "l2" }], page: { total: 2, offset: 1, nextOffset: null } },
      { data: [{ id: "r2", targetSessionId: "mbp::sess-9" }], page: { total: 2, offset: 1, nextOffset: null } },
    ]);
    expect(second.partial).toBe(true);
    expect(second.groups[2]).not.toHaveProperty("page");
  });

  it("groups device=all per computer and keeps unreachable or older computers with a reason", async () => {
    const s = setup();
    const payload = parse(
      await s.registry.call("schedule_list", { device: "all", compact: false }),
    );
    expect(payload.partial).toBe(true);
    expect(payload.groups.map((g: any) => [g.deviceId, g.ok, g.code])).toEqual([
      ["local", true, undefined],
      ["mbp", true, undefined],
      ["old", false, "REMOTE_UNSUPPORTED"],
      ["off", false, "REMOTE_DEVICE_OFFLINE"],
    ]);
    expect(payload.groups[1]).toMatchObject({
      deviceName: "Dash Macbook Pro",
      data: [REMOTE[0], { ...REMOTE[1], targetSessionId: "mbp::sess-9" }],
    });
    expect(s.invoke.mock.calls.map(([deviceId]) => deviceId).sort()).toEqual([
      "mbp",
      "old",
    ]);
  });

  it("filters by text on every computer, including the check script command", async () => {
    const s = setup();
    const payload = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        device: "all",
        query: "PULL/7",
      }),
    );
    expect(payload.groups[0].data).toEqual([]);
    expect(payload.groups[1].data).toEqual([REMOTE[0]]);
    const local = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        query: "pull/1",
        status: "active",
      }),
    );
    expect(local.data).toEqual([LOCAL[0]]);
    expect(filterSchedulesByText(REMOTE, "sess-9")).toEqual([REMOTE[1]]);
  });

  it("matches remote schedules for bare targetSessionId while keeping explicit device prefix scoped", async () => {
    const s = setup();
    const bare = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        device: "all",
        targetSessionId: "sess-9",
      }),
    );
    expect(bare.groups[0].data).toEqual([]);
    expect(bare.groups[1].data).toEqual([
      { ...REMOTE[1], targetSessionId: "mbp::sess-9" },
    ]);

    const scopedMatch = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        device: "mbp",
        targetSessionId: "mbp::sess-9",
      }),
    );
    expect(scopedMatch.groups[0].data).toEqual([
      { ...REMOTE[1], targetSessionId: "mbp::sess-9" },
    ]);

    const scopedOther = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        device: "mbp",
        targetSessionId: "other::sess-9",
      }),
    );
    expect(scopedOther.groups[0].data).toEqual([]);
  });

  it.each(["local", "self-device"])(
    "matches qualified local bindings with local group ID %s",
    async (localGroupId) => {
      const listDevices = vi.fn(async () => [
        { ...DEVICES[0], deviceId: localGroupId },
        DEVICES[1],
      ]);
      const s = setup({ listDevices, getLocalDeviceId: () => "self-device" });
      const localRow = { ...LOCAL[0], targetSessionId: "sess-9" };
      s.scheduler.list.mockResolvedValue([localRow]);
      const remoteRow = { ...REMOTE[1], targetSessionId: "mbp::sess-9" };

      const direct = parse(await s.registry.call("schedule_list", {
        compact: false,
        targetSessionId: "self-device::sess-9",
      }));
      expect(direct).toMatchObject({ scope: "local", data: [localRow] });
      expect(listDevices).not.toHaveBeenCalled();

      for (const [targetSessionId, expected] of [
        ["self-device::sess-9", [[localRow], []]],
        ["local::sess-9", [[localRow], []]],
        ["mbp::sess-9", [[], [remoteRow]]],
        ["sess-9", [[localRow], [remoteRow]]],
      ] as const) {
        const result = parse(await s.registry.call("schedule_list", {
          compact: false,
          device: "all",
          targetSessionId,
        }));
        expect(result.groups.map((group: { data: unknown }) => group.data)).toEqual(expected);
      }
    },
  );

  it("reads one named computer and reports an unknown one", async () => {
    const s = setup();
    expect(
      parse(await s.registry.call("schedule_get", { id: "r1", device: "mbp" }))
        .groups,
    ).toEqual([
      expect.objectContaining({ deviceId: "mbp", ok: true, data: REMOTE[0] }),
    ]);
    expect(
      parse(
        await s.registry.call("schedule_list_runs", {
          scheduleId: "r1",
          device: "mbp",
          limit: 5,
        }),
      ).groups[0].data,
    ).toEqual([{ id: "run-remote" }]);
    expect(s.invoke).toHaveBeenLastCalledWith("mbp", "list-runs", ["r1", 5]);
    const missing = await s.registry.call("schedule_get", {
      id: "r1",
      device: "nope",
    });
    expect(missing.isError).toBe(true);
    expect(parse(missing)).toMatchObject({
      ok: false,
      code: "DEVICE_NOT_FOUND",
    });
  });

  it("still returns local results when the computer list cannot be read", async () => {
    const s = setup({
      listDevices: async () => {
        throw new Error("offline");
      },
    });
    const all = parse(
      await s.registry.call("schedule_list", { device: "all", compact: false }),
    );
    expect(all).toMatchObject({
      partial: true,
      discoveryError: "DEVICE_DISCOVERY_FAILED",
    });
    expect(all.groups).toEqual([
      expect.objectContaining({ deviceId: "local", ok: true, data: LOCAL }),
    ]);
    expect(
      parse(await s.registry.call("schedule_list", { device: "mbp" })),
    ).toMatchObject({
      ok: false,
      code: "DEVICE_DISCOVERY_FAILED",
    });
  });

  it("marks every default local read as local, so a local miss is not read as absent everywhere", async () => {
    const s = setup();
    expect(
      parse(await s.registry.call("schedule_get", { id: "nope" })),
    ).toEqual({
      ok: true,
      data: null,
      scope: "local",
    });
    expect(
      parse(await s.registry.call("schedule_list_runs", { scheduleId: "l1" })),
    ).toEqual({ ok: true, data: [{ id: "run-local" }], scope: "local" });
  });

  it("requires an explicit timeout when changing the check script on another computer", async () => {
    const s = setup();
    const missing = await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      preRunHook: { command: "node new.mjs" },
    });
    expect(missing.isError).toBe(true);
    expect(parse(missing)).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
    expect(parse(missing).message).toContain("timeoutMs");
    expect(s.invoke).not.toHaveBeenCalled();
    await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      preRunHook: { command: "node new.mjs", timeoutMs: 5000 },
    });
    expect(s.invoke.mock.calls).toEqual([
      [
        "mbp",
        "update",
        ["r1", { preRunHook: { command: "node new.mjs", timeoutMs: 5000 } }],
      ],
    ]);
    s.invoke.mockClear();
    await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      preRunHook: { command: "node new.mjs", timeoutMs: null },
    });
    expect(s.invoke.mock.calls).toEqual([
      ["mbp", "update", ["r1", { preRunHook: { command: "node new.mjs" } }]],
    ]);
  });

  it("addresses bound tasks on another computer with its device prefix both ways", async () => {
    const s = setup();
    const read = parse(
      await s.registry.call("schedule_get", { id: "r2", device: "mbp" }),
    );
    expect(read.groups[0].data).toMatchObject({
      id: "r2",
      targetSessionId: "mbp::sess-9",
    });
    const found = parse(
      await s.registry.call("schedule_list", {
        compact: false,
        device: "mbp",
        query: "mbp::sess-9",
      }),
    );
    expect(found.groups[0].data).toEqual([
      { ...REMOTE[1], targetSessionId: "mbp::sess-9" },
    ]);
    s.invoke.mockImplementationOnce(async () => ({
      ok: true,
      data: { id: "r2", targetSessionId: "sess-1" },
    }));
    const written = parse(
      await s.registry.call("schedule_update", {
        id: "r2",
        device: "mbp",
        targetSessionId: "mbp::sess-1",
      }),
    );
    expect(s.invoke).toHaveBeenLastCalledWith("mbp", "update", [
      "r2",
      { targetSessionId: "sess-1" },
    ]);
    expect(written.data).toEqual({ id: "r2", targetSessionId: "mbp::sess-1" });
    const calls = s.invoke.mock.calls.length;
    for (const targetSessionId of [
      "pc::sess-1",
      "mbp::",
      "::sess-1",
      "mbp::a::b",
    ]) {
      const rejected = await s.registry.call("schedule_update", {
        id: "r2",
        device: "mbp",
        targetSessionId,
      });
      expect(parse(rejected)).toMatchObject({
        ok: false,
        code: "INVALID_PARAMS",
      });
    }
    expect(s.invoke.mock.calls.length).toBe(calls);
  });

  it("runs write tools on the named computer only", async () => {
    const s = setup();
    expect(
      parse(
        await s.registry.call("schedule_pause", { id: "r1", device: "mbp" }),
      ),
    ).toEqual({
      ok: true,
      deviceId: "mbp",
      data: { id: "r1", op: "pause" },
    });
    expect(
      parse(
        await s.registry.call("schedule_delete", { id: "r1", device: "mbp" }),
      ),
    ).toEqual({
      ok: true,
      deviceId: "mbp",
      data: { deleted: "r1" },
    });
    await s.registry.call("schedule_resume", { id: "r1", device: "mbp" });
    await s.registry.call("schedule_run_now", { id: "r1", device: "mbp" });
    await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      name: "renamed",
      intervalMs: null,
      expireAt: null,
    });
    expect(s.invoke.mock.calls).toEqual([
      ["mbp", "pause", ["r1"]],
      ["mbp", "delete", ["r1"]],
      ["mbp", "resume", ["r1"]],
      ["mbp", "run-now", ["r1"]],
      ["mbp", "update", ["r1", { name: "renamed", intervalMs: null, expireAt: null }]],
    ]);
    for (const method of [
      "pause",
      "delete",
      "resume",
      "runNow",
      "updateFromCurrent",
    ] as const) {
      expect(s.scheduler[method]).not.toHaveBeenCalled();
    }
    await s.registry.call("schedule_pause", { id: "l1" });
    expect(s.scheduler.pause).toHaveBeenCalledWith("l1", undefined);
  });

  it("forwards model selection clearing as JSON null without changing omitted fields", async () => {
    const s = setup();
    const patch = { modelAgentDeviceId: null, modelAgentKind: null, model: null, providerId: null, effort: null, fastMode: false };
    const result = parse(await s.registry.call("schedule_update", { id: "r1", device: "mbp", ...patch }));
    expect(result.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(s.invoke.mock.calls[0]))).toEqual(["mbp", "update", ["r1", patch]]);
    expect(s.scheduler.updateFromCurrent).not.toHaveBeenCalled();
  });

  it("rejects writes that cannot be expressed on another computer instead of guessing", async () => {
    const s = setup();
    for (const args of [{ id: "r1", device: "all" }]) {
      const result = await s.registry.call("schedule_delete", args);
      expect(result.isError).toBe(true);
      expect(parse(result)).toMatchObject({
        ok: false,
        code: "INVALID_PARAMS",
      });
    }
    for (const patch of [
      { bindToCurrentSession: true },
      { workingDir: null },
      { cronExpr: "not a cron" },
      { agentDeviceId: "studio", model: "claude-opus-5-5" },
    ]) {
      const result = await s.registry.call("schedule_update", {
        id: "r1",
        device: "mbp",
        ...patch,
      });
      expect(result.isError).toBe(true);
      expect(parse(result)).toMatchObject({
        ok: false,
        code: "INVALID_PARAMS",
      });
    }
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it("rejects the ambiguous legacy full-form patch before remote writes", async () => {
    const s = setup();
    const result = await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      cronExpr: "0 9 * * *",
      manual: true,
      notify: { desktop: true, feishu: false },
    });
    expect(parse(result)).toMatchObject({
      ok: false,
      code: "INVALID_PARAMS",
    });
    await s.registry.call("schedule_update", {
      id: "r1",
      device: "mbp",
      cronExpr: "0 9 * * *",
      agentKind: "codex",
      notify: { desktop: true, feishu: false },
    });
    expect(s.invoke).toHaveBeenCalledOnce();
    expect(s.invoke.mock.calls[0]![2]).toEqual([
      "r1",
      {
        cronExpr: "0 9 * * *",
        agentKind: "codex",
        notify: { desktop: true, feishu: false },
      },
    ]);
  });

  it("reports an older or absent remote host explicitly", async () => {
    const s = setup();
    const old = await s.registry.call("schedule_pause", {
      id: "r1",
      device: "old",
    });
    expect(old.isError).toBe(true);
    expect(parse(old)).toMatchObject({ ok: false, code: "REMOTE_UNSUPPORTED" });
    const none = setup({ remote: false });
    for (const [tool, args] of [
      ["schedule_list", { device: "all" }],
      ["schedule_resume", { id: "r1", device: "mbp" }],
      ["schedule_delete", { id: "r1", device: "all" }],
      ["schedule_update", { id: "r1", device: "mbp", bindToCurrentSession: true }],
    ] as const) {
      expect(parse(await none.registry.call(tool, args))).toMatchObject({
        ok: false,
        code: "REMOTE_UNSUPPORTED",
        message: expect.stringMatching(/当前宿主尚不支持作为发起端.*重连或升级目标电脑均无效/),
      });
    }
    for (const tool of none.registry.list()) {
      const device = (none.registry.get(tool.name)!.inputShape.device as { description?: string }).description;
      expect(`${tool.description} ${device}`, tool.name).toContain("当前宿主尚不支持");
      expect(`${tool.description} ${device}`, tool.name).not.toMatch(/传 device|device="all"|device=</);
    }
    for (const tool of setup().registry.list()) {
      expect(tool.description, tool.name).toMatch(/传 device/);
      expect(tool.description, tool.name).not.toContain("当前宿主尚不支持");
    }
  });
});

describe('remote schedule create', () => {
  function setup() {
    const scheduler = {
      create: vi.fn(async () => ({ id: 'local' })),
    };
    const invoke = vi.fn(async (_deviceId: string, op: string, args: unknown[]): Promise<SchedulerRemoteResult> => {
      if (op === 'create') return { ok: true, data: { ...(args[0] as object), id: 'dst', status: 'active' } };
      return { ok: false, code: 'REMOTE_UNSUPPORTED', message: op };
    });
    const registry = new SchedulerToolRegistry();
    const deps = {
      getScheduler: () => scheduler as unknown as Scheduler,
      remote: { listDevices: async () => [], invoke },
      listModels: vi.fn(async () => ({
        ok: true as const,
        pi: [{ id: 'grok-4.6', label: 'Grok 4.6', providers: [{ id: 'xai-2fdb5bc7', name: 'xAI' }], defaultProviderId: 'xai-2fdb5bc7' }],
      })),
    };
    registerScheduleCreateTool(registry, deps);
    return { registry, invoke, scheduler };
  }

  it('creates on the named computer and does not touch the local scheduler', async () => {
    const s = setup();
    const result = parse(await s.registry.call('schedule_create', {
      device: 'spark',
      name: '游戏领域雷达',
      prompt: '围绕主题搜集动态',
      cronExpr: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'pi',
      model: 'grok-4.6',
      providerId: 'xai-2fdb5bc7',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
    }));
    expect(result.ok).toBe(true);
    expect(s.invoke).toHaveBeenCalledWith('spark', 'create', [expect.objectContaining({
      name: '游戏领域雷达',
      providerId: 'xai-2fdb5bc7',
    })]);
    expect(s.scheduler.create).not.toHaveBeenCalled();
  });

  it('rejects binding the current session when creating remotely', async () => {
    const s = setup();
    const result = parse(await s.registry.call('schedule_create', {
      device: 'spark',
      bindToCurrentSession: true,
      name: 'n',
      prompt: 'p',
      cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      recurring: true,
      agentKind: 'pi',
      useWorktree: false,
      notify: { desktop: true, feishu: false },
    }));
    expect(result).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it('forwards event-only webhook creation without touching the local scheduler', async () => {
    const s = setup();
    const result = parse(await s.registry.call('schedule_create', {
      device: 'spark', name: 'n', prompt: 'p', cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai', recurring: true, manual: true, agentKind: 'pi', useWorktree: false,
      notify: { desktop: true, feishu: false }, webhookTrigger: { events: ['issues.opened'] },
    }));
    expect(result.ok).toBe(true);
    expect(s.invoke).toHaveBeenCalledWith('spark', 'create', [expect.objectContaining({ manual: true, webhookTrigger: { events: ['issues.opened'] } })]);
    expect(s.scheduler.create).not.toHaveBeenCalled();
  });
});

it.each([true, false])('forwards remote manual=%s without changing omitted fields', async (manual) => {
  const s = setup();
  const result = parse(await s.registry.call('schedule_update', { id: 'r1', device: 'mbp', manual }));
  expect(result.ok).toBe(true);
  expect(JSON.parse(JSON.stringify(s.invoke.mock.calls))).toEqual([
    ['mbp', 'update', ['r1', { manual }]],
  ]);
  expect(s.scheduler.updateFromCurrent).not.toHaveBeenCalled();
});

it.each([{ events: ['issues.opened'] }, null])('forwards remote webhook update/clear through the target host: %j', async (webhookTrigger) => {
  const s = setup();
  const result = parse(await s.registry.call('schedule_update', { id: 'r1', device: 'mbp', webhookTrigger }));
  expect(result.ok).toBe(true);
  expect(s.invoke).toHaveBeenCalledWith('mbp', 'update', ['r1', { webhookTrigger }]);
  expect(s.scheduler.updateFromCurrent).not.toHaveBeenCalled();
});
