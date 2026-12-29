import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComputerMcpServer } from './server.js';
import { WindowSnapshotTracker } from './snapshot-tracker.js';
import type { ComputerMcpDeps, LiziMcpLogger } from '../types.js';

function textPayload(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  const first = content[0];
  if (!first?.text) throw new Error('missing text payload');
  return JSON.parse(first.text) as Record<string, unknown>;
}

function makeLogger(): LiziMcpLogger & { warn: ReturnType<typeof vi.fn> } {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

async function makeHarness(deps: ComputerMcpDeps, options?: Parameters<typeof createComputerMcpServer>[1]) {
  const server = createComputerMcpServer(deps, options);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'snapshot-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  const call = async (name: string, args: Record<string, unknown>) =>
    textPayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));
  return {
    call,
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('WindowSnapshotTracker', () => {
  it('matches canonical aliases but never treats two unknown ids as equal', () => {
    const tracker = new WindowSnapshotTracker();
    const id = tracker.record('s', 1, 2);
    tracker.registerAlias(id, 's01234567');
    expect(tracker.sameSnapshot('s', id, 's01234567')).toBe(true);
    expect(tracker.sameSnapshot('s', 'unknown', id)).toBe(false);
    expect(tracker.sameSnapshot('s', 'unknown', 'unknown')).toBe(false);
  });
  it('treats only the latest recorded snapshot per window as fresh', () => {
    const tracker = new WindowSnapshotTracker();
    const first = tracker.record('s1', 100, 1);
    expect(tracker.validate('s1', first, 100, 1)).toEqual({ ok: true });

    const second = tracker.record('s1', 100, 1);
    expect(tracker.validate('s1', second, 100, 1)).toEqual({ ok: true });
    expect(tracker.validate('s1', first, 100, 1)).toEqual({
      ok: false,
      reason: 'superseded',
      latestSnapshotId: second,
    });
  });

  it('isolates snapshots per session and per window', () => {
    const tracker = new WindowSnapshotTracker();
    const id = tracker.record('s1', 100, 1);
    expect(tracker.validate('s2', id, 100, 1)).toEqual({ ok: false, reason: 'unknown_snapshot' });
    expect(tracker.validate('s1', 'ws-made-up', 100, 1)).toEqual({
      ok: false,
      reason: 'unknown_snapshot',
    });
    expect(tracker.validate('s1', id, 100, 2)).toMatchObject({ ok: false, reason: 'window_mismatch' });
    expect(tracker.validate('s1', id, 200, 1)).toMatchObject({ ok: false, reason: 'window_mismatch' });
    expect(tracker.validate('s1', id, 100)).toEqual({ ok: true });
  });

  it('accepts registered driver snapshot aliases without weakening freshness checks', () => {
    const tracker = new WindowSnapshotTracker();
    const first = tracker.record('s1', 100, 1);
    tracker.registerAlias(first, 's000c');

    expect(tracker.validate('s1', 's000c', 100, 1)).toEqual({ ok: true });

    const second = tracker.record('s1', 100, 1);
    tracker.registerAlias(second, 's000d');
    expect(tracker.validate('s1', 's000c', 100, 1)).toEqual({
      ok: false,
      reason: 'superseded',
      latestSnapshotId: second,
    });
    expect(tracker.validate('s1', 's000d', 100, 1)).toEqual({ ok: true });
  });

  it('keeps driver snapshot aliases isolated per session', () => {
    const tracker = new WindowSnapshotTracker();
    const first = tracker.record('s1', 100, 1);
    const second = tracker.record('s2', 100, 1);
    tracker.registerAlias(first, 's000c');
    tracker.registerAlias(second, 's000c');

    expect(tracker.validate('s1', 's000c', 100, 1)).toEqual({ ok: true });
    expect(tracker.validate('s2', 's000c', 100, 1)).toEqual({ ok: true });
  });

  it('does not overwrite a repeated driver alias with a newer observation', () => {
    const tracker = new WindowSnapshotTracker();
    const first = tracker.record('s1', 100, 1);
    tracker.registerAlias(first, 'stable-window-alias');

    const second = tracker.record('s1', 100, 1);
    tracker.registerAlias(second, 'stable-window-alias');
    expect(tracker.driverSnapshotId('s1', second)).toBe('stable-window-alias');

    expect(tracker.validate('s1', 'stable-window-alias', 100, 1)).toEqual({
      ok: false,
      reason: 'superseded',
      latestSnapshotId: second,
    });
    expect(tracker.validate('s1', second, 100, 1)).toEqual({ ok: true });
  });
});

describe("opaque element credentials", () => {
  it.each(["window_id_not_found", "ax_window_unresolved"])(
    "invalidates stale window credentials after a driver %s error without replay",
    async (code) => {
      let failNextAction = true;
      const dispatch = vi.fn(async (name: string) => {
        if (name === "get_window_state")
          return { snapshot_id: "native-id", elements: [] };
        if (name === "list_windows") return { windows: [] };
        if (failNextAction) {
          failNextAction = false;
          throw Object.assign(new Error(code), { code });
        }
        return { effect: "confirmed" };
      });
      const h = await makeHarness(
        { getStatus: vi.fn(), callTool: dispatch },
        { sessionId: "window-gone" },
      );
      try {
        const state = await h.call("get_window_state", {
          pid: 1,
          window_id: 2,
        });
        const other = await h.call("get_window_state", {
          pid: 1,
          window_id: 3,
        });
        const args = {
          pid: 1,
          element_index: 0,
          snapshot_id: state.snapshot_id,
        };
        expect(await h.call("click", args)).toMatchObject({
          ok: false,
          errorCode: code,
          data: { next_step: "list_windows" },
        });
        expect(await h.call("click", args)).toMatchObject({
          errorCode: "STALE_SNAPSHOT",
        });
        expect(dispatch).toHaveBeenCalledTimes(4);
        expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
          "get_window_state",
          "get_window_state",
          "click",
          "list_windows",
        ]);
        expect(
          await h.call("click", { ...args, snapshot_id: other.snapshot_id }),
        ).toMatchObject({ ok: true });
        const fresh = await h.call("get_window_state", {
          pid: 1,
          window_id: 2,
        });
        expect(
          await h.call("click", { ...args, snapshot_id: fresh.snapshot_id }),
        ).toMatchObject({ ok: true });
      } finally {
        await h.cleanup();
      }
    },
  );
  it("disambiguates repeated tokens with an explicit fresh observation without reviving old references", async () => {
    let index = 3;
    const dispatch = vi.fn(async (name: string) =>
      name === "get_window_state"
        ? {
            snapshot_id: "stable-window",
            elements: [{ element_index: index, element_token: "reused-token" }],
          }
        : { effect: "confirmed" },
    );
    const h = await makeHarness(
      { getStatus: vi.fn(), callTool: dispatch },
      { sessionId: "reused" },
    );
    try {
      const first = await h.call("get_window_state", { pid: 1, window_id: 2 });
      index = 4;
      const second = await h.call("get_window_state", { pid: 1, window_id: 2 });
      const args = { pid: 1, window_id: 2, element_token: "reused-token" };
      for (const snapshot_id of [
        undefined,
        first.snapshot_id,
        "stable-window",
        "unknown",
      ]) {
        expect(await h.call("click", { ...args, snapshot_id })).toMatchObject({
          errorCode: "STALE_SNAPSHOT",
        });
      }
      expect(
        await h.call("click", {
          ...args,
          snapshot_id: second.snapshot_id,
          element_index: 3,
        }),
      ).toMatchObject({ errorCode: "STALE_SNAPSHOT" });
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(
        await h.call("click", {
          ...args,
          snapshot_id: second.snapshot_id,
          element_index: 4,
        }),
      ).toMatchObject({ ok: true });
      expect(dispatch).toHaveBeenLastCalledWith(
        "click",
        expect.objectContaining({
          snapshot_id: "stable-window",
          element_token: "reused-token",
          element_index: 4,
        }),
        expect.anything(),
      );
    } finally {
      await h.cleanup();
    }
  });
  it("invalidates an interrupted index action even when window_id was omitted", async () => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === "get_window_state")
        return { snapshot_id: "native-id", elements: [] };
      throw Object.assign(new Error("connection closed"), {
        outcomeUnknown: true,
      });
    });
    const h = await makeHarness(
      { getStatus: vi.fn(), callTool: dispatch },
      { sessionId: "interrupted" },
    );
    try {
      const state = await h.call("get_window_state", { pid: 1, window_id: 2 });
      const args = { pid: 1, element_index: 0, snapshot_id: state.snapshot_id };
      expect(await h.call("click", args)).toMatchObject({
        ok: false,
        data: { outcome_unknown: true },
      });
      expect(dispatch).toHaveBeenNthCalledWith(
        2,
        "click",
        expect.objectContaining({ window_id: 2 }),
        expect.anything(),
      );
      expect(dispatch).toHaveBeenLastCalledWith(
        "get_window_state",
        expect.objectContaining({ window_id: 2 }),
        expect.anything(),
      );
      expect(await h.call("click", args)).toMatchObject({
        errorCode: "STALE_SNAPSHOT",
      });
      expect(dispatch).toHaveBeenCalledTimes(3);
    } finally {
      await h.cleanup();
    }
  });
  it("forwards exact tokens and native ids, rejects conflicts and invalidates on failed observation", async () => {
    let observation: unknown = {
      snapshot_id: "s01234567",
      elements: [{ element_index: 3, element_token: "opaque-token" }],
    };
    const dispatch = vi.fn(async (name: string) =>
      name === "get_window_state" ? observation : { effect: "confirmed" },
    );
    const h = await makeHarness(
      { getStatus: vi.fn(), callTool: dispatch },
      { sessionId: "tokens" },
    );
    try {
      const state = await h.call("get_window_state", { pid: 1, window_id: 2 });
      const action = { pid: 1, window_id: 2, element_token: "opaque-token" };
      expect(
        await h.call("click", { ...action, snapshot_id: "unknown" }),
      ).toMatchObject({ errorCode: "STALE_SNAPSHOT" });
      expect(
        await h.call("click", { ...action, element_index: 4 }),
      ).toMatchObject({ errorCode: "STALE_SNAPSHOT" });
      expect(await h.call("click", { ...action, pid: 9 })).toMatchObject({
        errorCode: "STALE_SNAPSHOT",
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(
        await h.call("click", { ...action, snapshot_id: state.snapshot_id }),
      ).toMatchObject({ ok: true });
      expect(dispatch).toHaveBeenLastCalledWith(
        "click",
        { ...action, snapshot_id: "s01234567", session: "tokens" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      observation = { isError: true };
      expect(
        await h.call("get_window_state", { pid: 1, window_id: 2 }),
      ).toMatchObject({ ok: false });
      expect(await h.call("click", action)).toMatchObject({
        errorCode: "STALE_SNAPSHOT",
      });
      expect(dispatch).toHaveBeenCalledTimes(4);
    } finally {
      await h.cleanup();
    }
  });
});

describe('computer snapshot guard', () => {
  const windowState = { ok: true, elements: [{ index: 0 }, { index: 1 }] };

  function makeDeps(logger = makeLogger()) {
    const callTool = vi.fn(
      async (_name: string, _args: Record<string, unknown>) => windowState as unknown,
    );
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool,
      logger,
    };
    return { deps, callTool, logger };
  }

  it('stamps a snapshot_id on successful get_window_state and strips it from driver args', async () => {
    const { deps, callTool } = makeDeps();
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.ok).toBe(true);
    const snapshotId = observed.snapshot_id as string;
    expect(typeof snapshotId).toBe('string');
    expect(snapshotId.length).toBeGreaterThan(0);

    const clicked = await h.call('click', {
      pid: 100,
      window_id: 1,
      element_index: 1,
      snapshot_id: snapshotId,
    });
    expect(clicked.ok).toBe(true);
    const clickArgs = callTool.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(clickArgs).not.toHaveProperty('snapshot_id');
    expect(clickArgs.element_index).toBe(1);
    await h.cleanup();
  });

  it('accepts an element_token prefix as a snapshot_id alias', async () => {
    const callTool = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        return {
          ok: true,
          elements: [
            { element_index: 0, element_token: 's000c:0' },
            { element_index: 1, element_token: 's000c:1' },
          ],
        };
      }
      return { ok: true };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.ok).toBe(true);
    expect(observed.snapshot_id).toMatch(/^ws-/);

    const clicked = await h.call('click', {
      pid: 100,
      window_id: 1,
      element_index: 1,
      snapshot_id: 's000c',
    });
    expect(clicked.ok).toBe(true);
    expect(callTool).toHaveBeenLastCalledWith('click', {
      pid: 100,
      window_id: 1,
      element_index: 1,
      snapshot_id: 's000c',
      session: 'sess-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'sess-1' });
    await h.cleanup();
  });

  it('registers tokens from a Markdown-plus-elements read and preserves the revision and link targets for the model', async () => {
    const callTool = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        return {
          ok: true,
          snapshot_id: 's0000002d',
          ui_tree_revision: 17,
          tree_markdown: '- [0] AXWindow "Calc"\n  - [1] AXLink "Docs"',
          elements: [
            { element_index: 0, element_token: 's0000002d:0' },
            { element_index: 1, element_token: 's0000002d:1', url: 'https://example.test/docs' },
          ],
        };
      }
      return { ok: true };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.data).toEqual({
      ui_tree_revision: 17,
      links: [{ element_index: 1, url: 'https://example.test/docs' }],
      ok: true,
      snapshot_id: 's0000002d',
      tree_markdown: '- [0] AXWindow "Calc"\n  - [1] AXLink "Docs"',
    });

    expect((await h.call('click', { pid: 100, window_id: 1, element_token: 's0000002d:1' })).ok).toBe(true);
    expect(callTool).toHaveBeenLastCalledWith('click', {
      pid: 100,
      window_id: 1,
      element_token: 's0000002d:1',
      session: 'sess-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'sess-1' });
    await h.cleanup();
  });

  it('keeps elements when the Markdown tree is empty so the model still has targets', async () => {
    const callTool = vi.fn(async (name: string) =>
      name === 'get_window_state'
        ? { ok: true, snapshot_id: 's0000002d', tree_markdown: '', elements: [{ element_index: 0, element_token: 's0000002d:0' }] }
        : { ok: true });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.ok).toBe(true);
    expect(observed.data).toMatchObject({ elements: [{ element_token: 's0000002d:0' }] });
    await h.cleanup();
  });

  it('accepts a driver data.snapshot_id as a snapshot_id alias', async () => {
    const callTool = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        return { ok: true, snapshot_id: 's000c', elements: [] };
      }
      return { ok: true };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.ok).toBe(true);
    expect(observed.snapshot_id).toMatch(/^ws-/);

    const clicked = await h.call('click', {
      pid: 100,
      window_id: 1,
      element_index: 1,
      snapshot_id: 's000c',
    });
    expect(clicked.ok).toBe(true);
    expect(callTool).toHaveBeenLastCalledWith('click', {
      pid: 100,
      window_id: 1,
      element_index: 1,
      snapshot_id: 's000c',
      session: 'sess-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'sess-1' });
    await h.cleanup();
  });

  it('rejects an action whose snapshot has been superseded, without dispatching to the driver', async () => {
    const { deps, callTool } = makeDeps();
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const first = await h.call('get_window_state', { pid: 100, window_id: 1 });
    await h.call('get_window_state', { pid: 100, window_id: 1 });
    const dispatchesBefore = callTool.mock.calls.length;

    const rejected = await h.call('click', {
      pid: 100,
      window_id: 1,
      element_index: 0,
      snapshot_id: first.snapshot_id,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.errorCode).toBe('STALE_SNAPSHOT');
    const data = rejected.data as Record<string, unknown>;
    expect(data.reason).toBe('superseded');
    expect(String(data.hint)).toContain('get_window_state');
    expect(callTool.mock.calls.length).toBe(dispatchesBefore);
    await h.cleanup();
  });

  it('rejects unknown snapshot ids and snapshots from another window', async () => {
    const { deps } = makeDeps();
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const unknown = await h.call('set_value', {
      pid: 100,
      window_id: 1,
      element_index: 0,
      value: 'x',
      snapshot_id: 'ws-nope',
    });
    expect(unknown.errorCode).toBe('STALE_SNAPSHOT');
    expect((unknown.data as Record<string, unknown>).reason).toBe('unknown_snapshot');

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    const mismatched = await h.call('click', {
      pid: 100,
      window_id: 2,
      element_index: 0,
      snapshot_id: observed.snapshot_id,
    });
    expect(mismatched.errorCode).toBe('STALE_SNAPSHOT');
    expect((mismatched.data as Record<string, unknown>).reason).toBe('window_mismatch');
    await h.cleanup();
  });

  it('lets element_index actions without snapshot_id through but logs telemetry', async () => {
    const { deps, callTool, logger } = makeDeps();
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const clicked = await h.call('click', { pid: 100, window_id: 1, element_index: 0 });
    expect(clicked.ok).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('element_index action without snapshot_id', {
      server: 'cindy_computer',
      tool: 'click',
      sessionId: 'sess-1',
    });
    await h.cleanup();
  });

  it('tells a pid-only element_index action to pass window_id and snapshot_id, and succeeds once it does', async () => {
    let reads = 0;
    const callTool = vi.fn(async (name: string) => {
      if (name !== 'get_window_state') return { ok: true };
      const driverSnapshotId = `s0000000${++reads}`;
      return {
        ok: true,
        snapshot_id: driverSnapshotId,
        elements: [
          { element_index: 0, element_token: `${driverSnapshotId}:0` },
          { element_index: 2, element_token: `${driverSnapshotId}:2` },
        ],
      };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'sess-1' });
    try {
      expect((await h.call('get_window_state', { pid: 100, window_id: 1 })).ok).toBe(true);

      const rejected = await h.call('click', { pid: 100, element_index: 2 });
      expect(rejected).toMatchObject({
        ok: false,
        errorCode: 'STALE_SNAPSHOT',
        data: {
          message: expect.stringContaining('top-level snapshot_id with window_id and element_index'),
          hint: expect.stringContaining('window_id and the top-level snapshot_id'),
        },
      });
      expect(callTool).toHaveBeenCalledTimes(1);

      const reread = await h.call('get_window_state', { pid: 100, window_id: 1 });
      expect(await h.call('click', { pid: 100, element_index: 2 })).toMatchObject({
        ok: false,
        errorCode: 'STALE_SNAPSHOT',
      });
      expect(callTool).toHaveBeenCalledTimes(2);

      const clicked = await h.call('click', {
        pid: 100,
        window_id: 1,
        element_index: 2,
        snapshot_id: reread.snapshot_id,
      });
      expect(clicked.ok).toBe(true);
      expect(callTool).toHaveBeenCalledTimes(3);
      expect(callTool).toHaveBeenLastCalledWith(
        'click',
        {
          pid: 100,
          window_id: 1,
          element_index: 2,
          snapshot_id: 's00000002',
          session: 'sess-1',
        },
        { signal: expect.any(AbortSignal), sessionId: 'sess-1' },
      );

      const second = await h.call('get_window_state', { pid: 100, window_id: 1 });
      expect(second.data).toMatchObject({ snapshot_id: 's00000003' });
      expect(await h.call('click', { pid: 100, element_token: 's00000003:2' })).toMatchObject({
        ok: true,
      });
    } finally {
      await h.cleanup();
    }
  });

  it('does not validate or log for coordinate-based actions', async () => {
    const { deps, logger } = makeDeps();
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const clicked = await h.call('click', { pid: 100, window_id: 1, x: 10, y: 20 });
    expect(clicked.ok).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('does not stamp a snapshot_id when the driver reports a failed observation', async () => {
    const logger = makeLogger();
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: false, error: 'window gone' })),
      logger,
    };
    const h = await makeHarness(deps, { sessionId: 'sess-1' });

    const observed = await h.call('get_window_state', { pid: 100, window_id: 1 });
    expect(observed.ok).toBe(false);
    expect(observed.errorCode).toBe('CUA_UNAVAILABLE');
    expect(observed).not.toHaveProperty('snapshot_id');
    await h.cleanup();
  });
  const failedCapture = {
    degraded: true,
    degraded_reason: 'ax_window_unresolved',
    elements: [],
    tree_markdown: '',
    screenshot_frame_valid: false,
    screenshot_error: {
      code: 'px_capture_unavailable',
      reason: 'ScreenCaptureKit and shell capture failed',
    },
    background_input: {
      routes: [{ route: 'accessibility', status: 'refused' }],
    },
  };

  it.each(['returned failure', 'thrown failure'])(
    'invalidates only the failed window and recovers after a fresh observation: %s',
    async (failure) => {
      let fail = false;
      const callTool = vi.fn(async (name: string) => {
        if (name === 'get_window_state') {
          if (fail) {
            if (failure === 'thrown failure') throw new Error('window gone');
            return failedCapture;
          }
          return { elements: [{ element_token: 'driver-first:0' }] };
        }
        return { ok: true };
      });
      let sessionId = 's1';
      const h = await makeHarness(
        { getStatus: vi.fn(), callTool },
        {
          getSessionContext: () => ({
            sessionId,
            workingDir: '',
            agentKind: 'codex',
          }),
        },
      );
      try {
        const first = await h.call('get_window_state', {
          pid: 100,
          window_id: 1,
        });
        const otherWindow = await h.call('get_window_state', {
          pid: 100,
          window_id: 2,
        });
        sessionId = 's2';
        const otherSession = await h.call('get_window_state', {
          pid: 100,
          window_id: 1,
        });
        sessionId = 's1';
        fail = true;
        const result = await h.client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'get_window_state',
            args: { pid: 100, window_id: 1, capture_mode: 'vision' },
          },
        });
        expect(result.isError).toBe(true);
        const payload = textPayload(result);
        expect(payload.ok).toBe(false);
        expect(payload).not.toHaveProperty('snapshot_id');
        if (failure === 'returned failure')
          expect(payload.data).toEqual(failedCapture);
        const dispatchCount = callTool.mock.calls.length;
        for (const snapshot_id of [first.snapshot_id, 'driver-first']) {
          expect(
            await h.call('click', {
              pid: 100,
              window_id: 1,
              element_index: 0,
              snapshot_id,
            }),
          ).toMatchObject({ ok: false, errorCode: 'STALE_SNAPSHOT' });
        }
        expect(callTool).toHaveBeenCalledTimes(dispatchCount);
        expect(
          await h.call('click', {
            pid: 100,
            window_id: 2,
            element_index: 0,
            snapshot_id: otherWindow.snapshot_id,
          }),
        ).toMatchObject({ ok: true });
        sessionId = 's2';
        expect(
          await h.call('click', {
            pid: 100,
            window_id: 1,
            element_index: 0,
            snapshot_id: otherSession.snapshot_id,
          }),
        ).toMatchObject({ ok: true });
        sessionId = 's1';
        fail = false;
        const recovered = await h.call('get_window_state', {
          pid: 100,
          window_id: 1,
        });
        expect(
          await h.call('click', {
            pid: 100,
            window_id: 1,
            element_index: 0,
            snapshot_id: recovered.snapshot_id,
          }),
        ).toMatchObject({ ok: true });
      } finally {
        await h.cleanup();
      }
    },
  );

  it.each([
    { args: { include_screenshot: false }, state: { ...failedCapture, elements: [{ index: 0 }] }, ok: true },
    { args: { include_screenshot: false }, state: { degraded: true, elements: [] }, ok: false },
    { args: { include_screenshot: true }, state: { ...failedCapture, elements: [{ index: 0 }] }, ok: false },
    { args: { include_screenshot: false, screenshot_out_file: 'state.png' }, state: { ...failedCapture, elements: [{ index: 0 }] }, ok: false },
    { mode: undefined, state: failedCapture, ok: false },
    {
      mode: 'vision',
      state: { ...failedCapture, elements: [{ index: 0 }] },
      ok: false,
    },
    { mode: 'som', state: failedCapture, ok: false },
    {
      mode: 'ax',
      state: { degraded: true, elements: [], tree_markdown: '' },
      ok: false,
    },
    {
      mode: 'ax',
      state: { ...failedCapture, elements: [{ index: 0 }] },
      ok: true,
    },
    {
      mode: undefined,
      state: { ...failedCapture, tree_markdown: 'Button: Save' },
      ok: true,
    },
    {
      mode: 'vision',
      state: {
        degraded: true,
        elements: [],
        screenshot_frame_valid: true,
        screenshot_file_path: 'state.png',
      },
      ok: true,
    },
    { mode: undefined, state: { elements: [] }, ok: true },
  ])(
    "respects requested observation mode: $mode / ok=$ok",
    async ({ mode, args, state, ok }) => {
      const callTool = vi.fn(async (name: string) =>
        name === "list_windows" ? { windows: [] } : state,
      );
      const h = await makeHarness(
        { getStatus: vi.fn(), callTool },
        {
          getSessionContext: () => ({
            workingDir: process.cwd(),
            agentKind: "test",
          }),
        },
      );
      try {
        const observed = await h.call("get_window_state", {
          pid: 100,
          window_id: 1,
          capture_mode: mode,
          ...args,
        });
        expect(observed.ok).toBe(ok);
        expect(Boolean(observed.snapshot_id)).toBe(ok);
        const { elements: _elements, ...markdownOnly } = state as Record<string, unknown>;
        const hasMarkdown = "tree_markdown" in state && typeof state.tree_markdown === "string" && state.tree_markdown.trim() !== "";
        expect(observed.data).toEqual(ok && hasMarkdown ? markdownOnly : state);
        const rediscovered = !ok;
        expect(callTool.mock.calls.map(([name]) => name)).toEqual(
          rediscovered
            ? ["get_window_state", "list_windows"]
            : ["get_window_state"],
        );
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('password fields', () => {
  it.each([false, true])('refuses typing into passwords, including action observations (observe=%s)', async (observe) => {
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          elements: [
            { element_index: 0, element_token: 'w:0', role: 'AXTextField', frame: { x: 10, y: 20, w: 100, h: 20 } },
            { element_index: 1, element_token: 'w:1', role: 'AXTextField', frame: { x: 10, y: 60, w: 100, h: 20 } },
          ],
        }
      : { effect: 'confirmed' });
    let focusedSecure = false;
    const isSecureTarget = vi.fn(async ({ point }: { pid: number; point?: { x: number; y: number } }) =>
      point ? point.y === 70 : focusedSecure);
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch, isSecureTarget }, { sessionId: 'secure' });
    try {
      const state = observe
        ? (await h.call('click', { pid: 1, window_id: 2, x: 1, y: 1, observe: {} })).observation as Record<string, unknown>
        : await h.call('get_window_state', { pid: 1, window_id: 2 });
      for (const [tool, extra] of [['type_text', { text: 'synthetic', literal: true }], ['set_value', { value: 'synthetic' }]] as const) {
        expect(await h.call(tool, { pid: 1, window_id: 2, element_token: 'w:1', ...extra })).toMatchObject({
          ok: false,
          errorCode: 'SECURE_FIELD',
          data: { hint: expect.stringContaining('request_input_handoff') },
        });
        expect(await h.call(tool, { pid: 1, window_id: 2, element_index: 1, snapshot_id: state.snapshot_id, ...extra }))
          .toMatchObject({ errorCode: 'SECURE_FIELD' });
      }
      expect(isSecureTarget).toHaveBeenCalledWith({ pid: 1, point: { x: 60, y: 70 } });
      expect(dispatch).toHaveBeenCalledTimes(observe ? 2 : 1);
      expect(await h.call('type_text', { pid: 1, window_id: 2, element_token: 'w:0', text: 'sample</text>', literal: true }))
        .toMatchObject({ ok: true });
      expect(dispatch).toHaveBeenLastCalledWith('type_text', expect.objectContaining({ text: 'sample</text>', literal: true }), expect.anything());
      expect(await h.call('hotkey', { pid: 1, window_id: 2, keys: ['cmd', 'v'] })).toMatchObject({ ok: true });
      focusedSecure = true;
      expect(await h.call('type_text', { pid: 1, text: 'synthetic' })).toMatchObject({ errorCode: 'SECURE_FIELD' });
      expect(isSecureTarget).toHaveBeenLastCalledWith({ pid: 1 });
      for (const paste of [
        ['hotkey', { keys: ['cmd', 'v'] }], ['hotkey', { keys: ['Control', 'V'] }], ['hotkey', { keys: ['shift', 'insert'] }],
        ['press_key', { key: 'v', modifiers: ['command'] }],
      ] as const) {
        expect(await h.call(paste[0], { pid: 1, window_id: 2, ...paste[1] })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      }
      expect(await h.call('hotkey', { pid: 1, window_id: 2, keys: ['cmd', 'c'] })).toMatchObject({ ok: true });
    } finally {
      await h.cleanup();
    }
  });

  it('uses unindexed password focus only for the current window observation', async () => {
    let focused = true;
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? { elements: [{ role: 'password text', is_focused: focused }, { role: 'Edit', element_index: 1, is_focused: !focused }] }
      : { effect: 'confirmed' });
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-focus' });
    const target = { pid: 1, window_id: 2 };
    try {
      await h.call('get_window_state', target);
      expect(await h.call('type_text', { ...target, text: 'sample' })).toMatchObject({ errorCode: 'SECURE_FIELD' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      focused = false;
      await h.call('get_window_state', target);
      expect(await h.call('type_text', { ...target, text: 'sample' })).toMatchObject({ ok: true });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'get_window_state', 'type_text']);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps unindexed password protection on a carried snapshot when focus is not reported', async () => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        reads += 1;
        return reads === 1
          ? {
              snapshot_id: 's1',
              elements: [
                { role: 'Edit', is_password: true },
                { element_index: 1, element_token: 's1:1', role: 'Edit', frame: { x: 10, y: 20, w: 100, h: 20 } },
              ],
            }
          : { snapshot_id: 's2', since: 's1', since_status: 'no_change', tree_diff: 'no change since s1' };
      }
      return { effect: 'unverifiable' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-carried' });
    const target = { pid: 1, window_id: 2 };
    try {
      await h.call('get_window_state', target);
      const action = await h.call('click', { ...target, x: 5, y: 5 });
      expect(action.postcheck).toMatchObject({ reusable_snapshot: true });
      expect(await h.call('type_text', { ...target, text: 'sample' })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'get_window_state']);
    } finally {
      await h.cleanup();
    }
  });

  it('refuses unindexed text without window_id while an observed window for the pid has a password field with unknown focus', async () => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => {
      if (name !== 'get_window_state') return { effect: 'confirmed' };
      reads += 1;
      return {
        elements: reads === 1
          ? [{ role: 'Edit', is_password: true }, { element_index: 1, role: 'Edit' }]
          : [{ role: 'Edit', is_password: true, is_focused: false }, { element_index: 1, role: 'Edit', is_focused: true }],
      };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-omitted-window' });
    try {
      await h.call('get_window_state', { pid: 1, window_id: 2 });
      expect(await h.call('type_text', { pid: 1, text: 'sample' })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      await h.call('get_window_state', { pid: 1, window_id: 2 });
      expect(await h.call('type_text', { pid: 1, text: 'sample' })).toMatchObject({ ok: true });
    } finally {
      await h.cleanup();
    }
  });

  it('keeps unindexed password protection when a secure element reports a true focus alias alongside a false alias', async () => {
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          elements: [
            { element_index: 0, role: 'Edit', is_password: true, focused: false, is_focused: true },
            { element_index: 1, role: 'Edit', focused: false },
          ],
        }
      : { effect: 'confirmed' });
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-focus-alias' });
    const target = { pid: 1, window_id: 2 };
    try {
      await h.call('get_window_state', target);
      expect(await h.call('type_text', { ...target, text: 'sample' })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await h.cleanup();
    }
  });

  it('refuses unindexed text when a password field has no focus metadata and another element reports unfocused', async () => {
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          elements: [
            { element_index: 0, role: 'Edit', is_password: true },
            { element_index: 1, role: 'Edit', focused: false },
          ],
        }
      : { effect: 'confirmed' });
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-mixed-focus' });
    const target = { pid: 1, window_id: 2 };
    try {
      await h.call('get_window_state', target);
      expect(await h.call('type_text', { ...target, text: 'sample' })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await h.cleanup();
    }
  });

  it('fails closed when the secure-target probe throws and checks AX secure roles and printable press_key', async () => {
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          snapshot_id: 'sec-1',
          elements: [
            { element_index: 0, element_token: 'sec-1:0', role: 'AXSecureTextField' },
            { element_index: 2, element_token: 'sec-1:2', role: 'Edit', isPassword: true, focused: true },
            { element_index: 3, element_token: 'sec-1:3', role: 'password text' },
            { element_index: 4, element_token: 'sec-1:4', role: 'AXTextField', subrole: 'AXSecureTextField' },
            { element_index: 1, element_token: 'sec-1:1', role: 'AXTextField', frame: { x: 10, y: 20, w: 100, h: 20 } },
          ],
        }
      : { effect: 'confirmed' });
    const axOnly = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, { sessionId: 'secure-ax' });
    try {
      await axOnly.call('get_window_state', { pid: 1, window_id: 2 });
      expect(await axOnly.call('hotkey', { pid: 1, window_id: 2, keys: ['ctrl', 'v'] }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(await axOnly.call('type_text', { pid: 1, window_id: 2, text: 'pw' }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      for (const token of ['sec-1:2', 'sec-1:3', 'sec-1:4']) {
        expect(await axOnly.call('set_value', { pid: 1, window_id: 2, element_token: token, value: 'pw' }))
          .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      }
      expect(await axOnly.call('set_value', { pid: 1, window_id: 2, element_token: 'sec-1:0', value: 'pw' }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(await axOnly.call('press_key', { pid: 1, window_id: 2, element_token: 'sec-1:0', key: 'a' }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(await axOnly.call('press_key', { pid: 1, window_id: 2, element_token: 'sec-1:0', key: 'a', modifiers: ['option'] }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(dispatch).toHaveBeenCalledTimes(1);
      for (const keys of [{ key: 'Escape' }, { key: 'Return' }, { key: 'w', modifiers: ['cmd'] }]) {
        expect(await axOnly.call('press_key', { pid: 1, window_id: 2, element_token: 'sec-1:0', ...keys }))
          .toMatchObject({ ok: true });
      }
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'press_key', 'press_key', 'press_key']);
    } finally {
      await axOnly.cleanup();
    }

    const failingProbe = vi.fn(async () => {
      throw new Error('HOST_SECURE_INPUT_PROBE_UNAVAILABLE');
    });
    const hostGuard = await makeHarness({ getStatus: vi.fn(), callTool: dispatch, isSecureTarget: failingProbe }, { sessionId: 'secure-fail-closed' });
    try {
      expect(await hostGuard.call('type_text', { pid: 1, text: 'secret' })).toMatchObject({
        ok: false,
        errorCode: 'SECURE_FIELD_CHECK_UNAVAILABLE',
      });
      expect(await hostGuard.call('press_key', { pid: 1, key: 's' })).toMatchObject({
        ok: false,
        errorCode: 'SECURE_FIELD_CHECK_UNAVAILABLE',
      });
      expect(await hostGuard.call('hotkey', { pid: 1, keys: ['cmd', 'v'] })).toMatchObject({
        ok: false,
        errorCode: 'SECURE_FIELD_CHECK_UNAVAILABLE',
      });
      expect(await hostGuard.call('press_key', { pid: 1, key: 'Escape' })).toMatchObject({ ok: true });
      expect(await hostGuard.call('press_key', { pid: 1, key: 'w', modifiers: ['cmd'] })).toMatchObject({ ok: true });
    } finally {
      await hostGuard.cleanup();
    }
  });
});
