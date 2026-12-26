import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createComputerMcpServer } from "./server.js";
import { readForRecovery } from "./recovery.js";
import type { ComputerMcpDeps } from "../types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map((close) => close()));
});

async function harness(dispatch: ComputerMcpDeps["callTool"], isSecureTarget?: ComputerMcpDeps["isSecureTarget"]) {
  const server = createComputerMcpServer(
    { getStatus: vi.fn(), callTool: dispatch, isSecureTarget },
    { sessionId: "recovery-test" },
  );
  const client = new Client({ name: "recovery-test", version: "1" });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  cleanups.push(
    () => client.close(),
    () => server.close(),
  );
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({
      name: "call_tool",
      arguments: { name, args },
    });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
}

describe("bounded Computer Use recovery", () => {
  it('encodes an attached observation only at the outer host boundary', async () => {
    const server = createComputerMcpServer({
      getStatus: vi.fn(),
      callTool: async name => name === 'get_window_state'
        ? { screenshot_file_path: 'current.png', capture_id: 'frame-1' }
        : { effect: 'confirmed' },
    }, { sessionId: 'visual-host' });
    cleanups.push(() => server.close());
    const stringify = vi.spyOn(JSON, 'stringify');
    const result = await (async () => {
      try {
        const response = await server.hostTools.call('drag', {
          pid: 1, window_id: 2, from_x: 1, from_y: 1, to_x: 2, to_y: 2, observe: { include_accessibility_tree: false },
        });
        const encodedTools = stringify.mock.calls.map(([value]) => value?.tool).filter(Boolean);
        expect(encodedTools).toEqual(['drag']);
        return response;
      } finally {
        stringify.mockRestore();
      }
    })();
    expect(result.content).toHaveLength(1);
    const block = result.content[0];
    if (block?.type !== 'text') throw new Error('Expected one text result');
    expect(JSON.parse(block.text)).toMatchObject({
      ok: true, observation: { ok: true, data: { capture_id: 'frame-1', screenshot_file_path: 'current.png' } },
    });
  });

  it('chains eight visual drags from one initial read and each attached frame without reusing stale coordinates', async () => {
    let reads = 0;
    const target = { pid: 1, window_id: 2 };
    const observe = { include_accessibility_tree: false };
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_window_state') return { screenshot_file_path: `frame-${++reads}.png` };
      expect(args.to_x).toBe(reads);
      return { effect: 'unverifiable', next_call: { tool: 'get_window_state' } };
    });
    const call = await harness(dispatch);
    let frame = await call('get_window_state', { ...target, ...observe });
    for (let i = 1; i <= 8; i++) {
      expect(frame.data.screenshot_file_path).toBe(`frame-${i}.png`);
      const result = await call('drag', {
        ...target, from_x: 0, from_y: 0, to_x: i, to_y: 10, observe,
      });
      expect(result.data.next_call).toBeUndefined();
      expect(result.data.hint).toContain('observation.data.screenshot_file_path');
      expect(result.data.hint).not.toContain('snapshot_id');
      frame = result.observation;
    }
    expect(reads).toBe(9);
    expect(dispatch).toHaveBeenCalledTimes(17);
    expect((await call('get_window_state', { ...target, ...observe })).data.screenshot_file_path).toBe('frame-10.png');
  });

  it('keeps recovery advice when a drag has no usable attachment', async () => {
    const next_call = { tool: 'get_window_state' };
    const call = await harness(async name => name === 'drag' ? { effect: 'confirmed', next_call } : {});
    const result = await call('drag', {
      pid: 1, window_id: 2, from_x: 0, from_y: 0, to_x: 1, to_y: 2, observe: { include_accessibility_tree: false },
    });
    expect(result).toMatchObject({ ok: true, data: { next_call }, observation: { ok: false } });
  });
  it('requests only pixels for direct, action and batch reads and invalidates old elements', async () => {
    const target = { pid: 1, window_id: 2 };
    const observe = { include_accessibility_tree: false };
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name !== 'get_window_state') return { effect: 'confirmed' };
      if (args.include_accessibility_tree === false) return { screenshot_file_path: 'frame.png' };
      return { snapshot_id: 's1', elements: [{ element_index: 0, element_token: 's1:0' }] };
    });
    const call = await harness(dispatch);
    await call('get_window_state', target);
    const pixels = await call('get_window_state', { ...target, ...observe });
    expect(pixels).toMatchObject({ ok: true, data: { screenshot_file_path: 'frame.png' } });
    expect(pixels).not.toHaveProperty('snapshot_id');
    expect(await call('click', { ...target, element_token: 's1:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    const point = { x: 10, y: 12 };
    const attached = { ok: true, observation: { ok: true, data: { screenshot_file_path: 'frame.png' } } };
    expect(await call('click', { ...target, ...point, observe })).toMatchObject(attached);
    expect(await call('run_steps', { ...target, steps: [{ tool: 'click', args: point }], observe })).toMatchObject(attached);
    const reads = dispatch.mock.calls.filter(([name]) => name === 'get_window_state').slice(1);
    expect(reads).toHaveLength(3);
    for (const [, args] of reads) expect(args).toMatchObject({ ...target, ...observe, include_screenshot: true });
  });

  it('requires fresh elements after a screenshot even when a legacy driver returns password metadata', async () => {
    const target = { pid: 1, window_id: 2 };
    const dispatch = vi.fn(async () => ({
      screenshot_file_path: 'frame.png', snapshot_id: 'legacy', elements: [{ element_index: 0, role: 'AXSecureTextField' }],
    }));
    const call = await harness(dispatch);
    const type = () => call('type_text', { ...target, element_index: 0, text: 'x' });
    await call('get_window_state', target);
    expect(await type()).toMatchObject({ errorCode: 'SECURE_FIELD' });
    const pixels = await call('get_window_state', { ...target, include_accessibility_tree: false });
    expect(pixels.data).toEqual({ screenshot_file_path: 'frame.png' });
    expect(await type()).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    await call('get_window_state', target);
    expect(await type()).toMatchObject({ errorCode: 'SECURE_FIELD' });
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it.each([{}, { elements: [] }, { elements: [{ element_index: 1 }] }])(
    'does not restore a missing password index from a partial read %j',
    async partial => {
      const target = { pid: 1, window_id: 2 };
      const probe = vi.fn(async () => false);
      const dispatch = vi.fn()
        .mockResolvedValueOnce({ elements: [{ element_index: 0, is_password: true }] })
        .mockResolvedValueOnce({ screenshot_file_path: 'frame.png' })
        .mockResolvedValueOnce(partial)
        .mockResolvedValueOnce({ elements: [{ element_index: 0, frame: { x: 2, y: 4, w: 10, h: 20 } }] })
        .mockResolvedValue({ effect: 'confirmed' });
      const call = await harness(dispatch, probe);
      const input = { ...target, element_index: 0, text: 'sample' };
      await call('get_window_state', target);
      expect(await call('type_text', input)).toMatchObject({ errorCode: 'SECURE_FIELD' });
      await call('get_window_state', { ...target, include_accessibility_tree: false });
      const read = await call('get_window_state', target);
      for (const ref of [{}, { snapshot_id: read.snapshot_id }]) {
        expect(await call('type_text', { ...input, ...ref })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
      }
      expect(await call('click', { ...target, element_index: 0 })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(probe).not.toHaveBeenCalled();
      await call('get_window_state', target);
      expect(await call('type_text', input)).toMatchObject({ ok: true });
      expect(probe).toHaveBeenCalledWith({ pid: 1, point: { x: 7, y: 14 } });
    },
  );

  it.each(['index', 'snapshot', 'token', 'focus', 'other window'])(
    'checks the same observation after the secure probe for %s input',
    async mode => {
      const target = { pid: 1, window_id: 2 };
      const field = { element_index: 0, element_token: 'v:0', frame: { x: 1, y: 2, w: 8, h: 6 } };
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const ready = new Promise<void>(resolve => { started = resolve; });
      const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name !== 'get_window_state') return { effect: 'confirmed' };
        return args.include_accessibility_tree === false ? { screenshot_file_path: 'frame.png' } : { elements: [field] };
      });
      const call = await harness(dispatch, async () => { started(); await pending; return false; });
      const first = await call('get_window_state', target);
      const ref = mode === 'focus' ? {} : mode === 'token' ? { element_token: 'v:0' }
        : mode === 'snapshot' ? { element_index: 0, snapshot_id: first.snapshot_id } : { element_index: 0 };
      const input = call('type_text', { ...target, ...ref, text: 'sample' });
      await Promise.race([ready, input.then(() => { throw new Error('Expected a secure probe'); })]);
      try {
        await call('get_window_state', mode === 'index' ? target : {
          ...target, window_id: mode === 'other window' ? 3 : 2, include_accessibility_tree: false,
        });
      } finally {
        release();
      }
      const allowed = mode === 'other window';
      expect(await input).toMatchObject(allowed ? { ok: true } : { ok: false, errorCode: 'STALE_SNAPSHOT' });
      expect(dispatch.mock.calls.filter(([name]) => name === 'type_text')).toHaveLength(allowed ? 1 : 0);
    },
  );

  it.each(['explicit', 'postcheck'])('prevents a late %s read from reviving elements after a screenshot', async mode => {
    const target = { pid: 1, window_id: 2 };
    const original = { snapshot_id: 's1', elements: [{ element_index: 0, element_token: 's1:0', role: 'AXButton' }] };
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    let reads = 0;
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'click') return { effect: 'unverifiable' };
      if (args.include_accessibility_tree === false) return { screenshot_file_path: 'frame.png' };
      if (mode === 'postcheck' && !reads++) return original;
      started();
      await pending;
      return mode === 'explicit' ? original : { snapshot_id: 's2', ...unchanged };
    });
    const call = await harness(dispatch);
    if (mode === 'postcheck') await call('get_window_state', target);
    const late = mode === 'explicit' ? call('get_window_state', target) : call('click', { ...target, element_token: 's1:0' });
    await ready;
    await call('get_window_state', { ...target, include_accessibility_tree: false });
    release();
    expect(await late).toMatchObject(mode === 'explicit' ? { errorCode: 'STALE_SNAPSHOT' } : { postcheck: { reusable_snapshot: false } });
    const before = dispatch.mock.calls.length;
    for (const element_token of ['s1:0', 's2:0']) {
      expect(await call('click', { ...target, element_token })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    }
    expect(dispatch).toHaveBeenCalledTimes(before);
  });

  it('rejects empty capture modes before sending any input', async () => {
    const dispatch = vi.fn();
    const call = await harness(dispatch);
    const target = { pid: 1, window_id: 2 };
    const observe = { include_accessibility_tree: false, include_screenshot: false };
    expect(await call('get_window_state', { ...target, ...observe })).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(await call('click', { ...target, x: 1, y: 2, observe })).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rejects a screenshot-only read without an image even when a tree was returned', async () => {
    const call = await harness(async () => ({ tree_markdown: 'Window' }));
    expect(await call('get_window_state', { pid: 1, window_id: 2, include_accessibility_tree: false }))
      .toMatchObject({ ok: false, errorCode: 'CUA_UNAVAILABLE', data: {} });
  });

  it.each(['direct', 'attached'])('strips legacy tree data from a failed %s screenshot', async mode => {
    const target = { pid: 1, window_id: 2 };
    const observe = { include_accessibility_tree: false };
    const call = await harness(async name => {
      if (name === 'list_windows') return { windows: [] };
      if (name !== 'get_window_state') return { effect: 'confirmed' };
      return {
        screenshot_error: { code: 'capture_failed' }, elements: [{ element_index: 0, role: 'Edit' }],
        tree_markdown: 'Window', tree_diff: 'changed', snapshot_id: 'old', ui_tree_revision: 5, links: [{ element_index: 0 }],
      };
    });
    const result = mode === 'direct' ? await call('get_window_state', { ...target, ...observe })
      : (await call('click', { ...target, x: 1, y: 2, observe })).observation;
    expect(result).toMatchObject({ ok: false, errorCode: 'CUA_UNAVAILABLE' });
    expect(result).not.toHaveProperty('snapshot_id');
    expect(result.data).toEqual({ screenshot_error: { code: 'capture_failed' } });
  });
  it('returns one usable observation after an action, preserving the read scope and session', async () => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          snapshot_id: `s${++reads}`,
          tree_markdown: '- [0] AXButton Next',
          elements: [{ element_index: 0, element_token: `s${reads}:0`, frame: { x: 1, y: 1, w: 20, h: 20 } }],
        }
      : { effect: 'unverifiable' });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2, query: 'Next', max_elements: 70, max_depth: 6 });
    const result = await call('click', { pid: 1, element_token: 's1:0', observe: {} });
    expect(result).toMatchObject({
      ok: true, outcome: { status: 'unknown' },
      observation: { ok: true, snapshot_id: expect.any(String), data: { snapshot_id: 's2' } },
    });
    expect(result).not.toHaveProperty('postcheck');
    expect(result.observation.data).not.toHaveProperty('elements');
    expect(dispatch).toHaveBeenLastCalledWith('get_window_state', {
      pid: 1, window_id: 2, session: 'recovery-test', query: 'Next', max_elements: 70, max_depth: 6, include_screenshot: false,
    }, { sessionId: 'recovery-test', signal: expect.any(AbortSignal) });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'get_window_state']);
    expect(await call('click', { pid: 1, element_token: 's1:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    expect(await call('click', { pid: 1, element_token: 's2:0', observe: { include_screenshot: true } }))
      .toMatchObject({ ok: true, observation: { data: { snapshot_id: 's3' } } });
    expect(dispatch).toHaveBeenLastCalledWith('get_window_state', expect.objectContaining({ include_screenshot: true }), expect.any(Object));
  });

  it.each([
    { pid: 1, x: 1, y: 2, observe: {} },
    { pid: 1, window_id: 2, observe: {}, postcondition: [{ window: { exists: true } }] },
    { pid: 1, window_id: 2, observe: { pid: 3 } },
  ])('rejects invalid follow-up observations before dispatch: %j', async (args) => {
    const dispatch = vi.fn();
    const call = await harness(dispatch);
    expect(await call('click', args)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('preserves action delivery when its explicit observation fails, without retrying input', async () => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'get_window_state') throw new Error('Capture unavailable');
      return { effect: 'confirmed' };
    });
    const call = await harness(dispatch);
    expect(await call('click', { pid: 1, window_id: 2, x: 1, y: 2, observe: {} })).toMatchObject({
      ok: true, outcome: { status: 'confirmed' },
      observation: { ok: false, errorCode: 'COMPUTER_DRIVER_ERROR' },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['click', 'get_window_state']);
  });

  it('does not follow a refused action with an explicit observation', async () => {
    const dispatch = vi.fn(async () => ({ effect: 'refused', code: 'background_unavailable' }));
    const call = await harness(dispatch);
    expect(await call('click', { pid: 1, window_id: 2, observe: {} })).toMatchObject({ ok: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  const unchanged = { since: 's1', since_status: 'no_change', tree_diff: 'no change since s1' };
  const valuesOnly = {
    since: 's1', since_status: 'diff', diff_counts: { added: 0, changed: 1, removed: 0 },
    tree_diff: 'since s1: 0 added, 1 changed, 0 removed.\n~ [0] AXButton "Next" = "2"',
  };
  it.each<{ label: string; diff: Record<string, unknown>; reusable: boolean }>([
    { label: 'no change', diff: unchanged, reusable: true },
    { label: 'values only', diff: valuesOnly, reusable: true },
    { label: 'button added', diff: { ...valuesOnly, diff_counts: { added: 1, changed: 0, removed: 0 }, tree_diff: 'since s1: 1 added\n+ [2] AXButton "Back"' }, reusable: false },
    { label: 'unindexed row removed', diff: { ...valuesOnly, diff_counts: { added: 0, changed: 0, removed: 1 }, tree_diff: 'since s1: 1 removed\n- AXStaticText "Saved"' }, reusable: false },
    { label: 'text view added', diff: { ...valuesOnly, diff_counts: { added: 1, changed: 0, removed: 0 }, tree_diff: 'since s1: 1 added\n+ [2] AXTextView "Code"' }, reusable: false },
    { label: 'indented addition contradicts counts', diff: { ...valuesOnly, tree_diff: 'since s1: 0 added\n  + [2] AXTextView "Code"' }, reusable: false },
    { label: 'added rows not all listed', diff: { ...valuesOnly, diff_counts: { added: 2, changed: 0, removed: 0 }, tree_diff: 'since s1: 2 added\n+ [2] AXButton "Back"' }, reusable: false },
    { label: 'rows reindexed', diff: { ...valuesOnly, tree_diff: `${valuesOnly.tree_diff}\nreindexed: [1-1] -> [2-2]` }, reusable: false },
    { label: 'counts missing', diff: { ...valuesOnly, diff_counts: undefined }, reusable: false },
    { label: 'another baseline', diff: { ...unchanged, since: 's0' }, reusable: false },
    { label: 'fallback read', diff: { since: 's1', since_status: 'too_much_changed', tree_markdown: '- [0] AXButton Next' }, reusable: false },
  ])('reuses automatic post-action evidence only when the diff keeps every index ($label)', async ({ diff, reusable }) => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => name === 'click' || name === 'set_value'
      ? { effect: 'unverifiable' }
      : ++reads === 1
        ? {
            snapshot_id: 's1',
            elements: [
              { element_index: 0, element_token: 's1:0', role: 'AXButton' },
              { element_index: 1, element_token: 's1:1', role: 'AXSecureTextField' },
            ],
          }
        : { snapshot_id: 's2', ...diff });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2, query: 'Next', max_elements: 70, max_depth: 6 });
    const result = await call('click', { pid: 1, element_token: 's1:0' });
    expect(result.postcheck).toMatchObject({ ok: true, reusable_snapshot: reusable });
    expect(dispatch).toHaveBeenLastCalledWith('get_window_state', {
      pid: 1, window_id: 2, session: 'recovery-test', query: 'Next', max_elements: 70, max_depth: 6,
      include_screenshot: false, tree_format: 'markdown', since: 's1',
    }, expect.objectContaining({ observationPurpose: 'recovery' }));
    expect(await call('click', { pid: 1, element_token: 's1:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    if (!reusable) {
      expect(result.postcheck).not.toHaveProperty('snapshot_id');
      expect(result.postcheck.data).not.toHaveProperty('snapshot_id');
      expect(await call('click', { pid: 1, element_token: 's2:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
      return;
    }
    expect(result.postcheck).toMatchObject({ snapshot_id: expect.any(String), data: { snapshot_id: 's2' } });
    expect(await call('set_value', { pid: 1, window_id: 2, element_token: 's2:1', value: 'x' })).toMatchObject({ errorCode: 'SECURE_FIELD' });
    const before = dispatch.mock.calls.length;
    expect(await call('click', { pid: 1, snapshot_id: result.postcheck.snapshot_id, element_index: 0 })).toMatchObject({ ok: true });
    expect(dispatch.mock.calls[before]).toEqual(['click', expect.objectContaining({ element_index: 0, snapshot_id: 's2' }), expect.any(Object)]);
  });

  it('strips token advice when a diff swaps two rows at the same index', async () => {
    const header = 'since s1: 1 added, 1 changed, 1 removed. Use element_tokens s2:N for + and ~ rows and unchanged rows; - ids are from s1.';
    const swap = {
      since: 's1', since_status: 'diff', diff_counts: { added: 1, changed: 1, removed: 1 },
      tree_diff: `${header}\n+ [8] AXButton (清除) [id=Clear actions=[press]]\n~ AXStaticText = "85" (编辑字段)\n- [8] AXSecureTextField (旧)`,
    };
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => name === 'click'
      ? { effect: 'unverifiable' }
      : args.since === 's1' ? { snapshot_id: 's2', ...swap } : { snapshot_id: 's1', elements: [{ element_index: 8, element_token: 's1:8', role: 'AXButton' }] });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2 });
    const result = await call('click', { pid: 1, element_token: 's1:8' });
    expect(result.postcheck).toMatchObject({ reusable_snapshot: false });
    expect(result.postcheck.data.tree_diff).not.toContain('Use element_tokens');
    expect(result.postcheck.data.tree_diff).toContain('+ [8] AXButton');
    expect(await call('click', { pid: 1, element_token: 's2:8' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
  });

  it('keeps a run of targeted text entry in one batch until a window step', async () => {
    const field = (index: number) => ({ element_index: index, element_token: `s1:${index}`, role: 'AXTextField', frame: { x: 20, y: 10 + 30 * index, w: 20, h: 10 } });
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? reads++ === 0 ? { snapshot_id: 's1', elements: [field(0), field(1), { element_index: 2, element_token: 's1:2', role: 'AXRadioButton' }] } : { snapshot_id: 's2', elements: [] }
      : { effect: 'unverifiable' });
    const isSecureTarget = vi.fn(async () => false);
    const call = await harness(dispatch, isSecureTarget);
    const window = { pid: 1, window_id: 2 };
    await call('get_window_state', window);
    const result = await call('run_steps', {
      ...window, observe: {},
      steps: [
        { tool: 'set_value', args: { element_token: 's1:0', value: 'Ada' } },
        { tool: 'type_text', args: { element_index: 1, text: 'Lovelace' } },
        { tool: 'click', args: { element_token: 's1:2' } },
        { tool: 'set_value', args: { element_token: 's1:0', value: 'x' } },
      ],
    });
    expect(result).toMatchObject({ errorCode: 'STALE_SNAPSHOT', data: { succeeded: 3, stopped_at_step: 3 }, observation: { ok: true } });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'set_value', 'type_text', 'click', 'get_window_state']);
    expect(isSecureTarget).toHaveBeenCalledTimes(2);
  });

  it.each([
    { effect: 'unverifiable', tool: 'set_value', args: { element_token: 's1:0', value: 'x' }, status: 'unknown' },
    { effect: 'unverifiable', tool: 'type_text', args: { element_index: 0, text: 'x' }, status: 'unknown' },
    { effect: 'confirmed', tool: 'press_key', args: { element_index: 0, key: 'x' }, status: 'failed' },
  ])('requires a fresh read before targeted $tool after a $effect batch step', async ({ effect, tool, args, status }) => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? { snapshot_id: `s${++reads}`, elements: [{ element_index: 0, element_token: `s${reads}:0`, role: 'AXTextField', frame: { x: 20, y: 10, w: 20, h: 10 } }] }
      : { effect });
    const isSecureTarget = vi.fn(async () => false);
    const call = await harness(dispatch, isSecureTarget);
    const window = { pid: 1, window_id: 2 };
    await call('get_window_state', window);
    const result = await call('run_steps', {
      ...window, observe: {},
      steps: [{ tool: 'click', args: { x: 2, y: 3 } }, { tool, args }],
    });
    expect(result).toMatchObject({
      ok: false, errorCode: 'STALE_SNAPSHOT', outcome: { status },
      data: { succeeded: 1, failed: 1, stopped_at_step: 1 },
      observation: { ok: true, data: { snapshot_id: 's2' } },
    });
    expect(isSecureTarget).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'get_window_state']);
  });

  it('requires a full observation for targeted text after a diff without fresh frames', async () => {
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name !== 'get_window_state') return { effect: 'unverifiable' };
      if (args.since === 's1') return { snapshot_id: 's2', ...unchanged };
      const fresh = dispatch.mock.calls.length > 1;
      const snapshotId = fresh ? 's3' : 's1';
      return {
        snapshot_id: snapshotId,
        elements: [{ element_index: 0, element_token: snapshotId + ':0', role: 'AXTextField', frame: { x: 20, y: fresh ? 80 : 10, w: 20, h: 10 } }],
      };
    });
    const isSecureTarget = vi.fn(async () => true);
    const call = await harness(dispatch, isSecureTarget);
    const window = { pid: 1, window_id: 2 };
    await call('get_window_state', window);
    const action = await call('click', { ...window, x: 5, y: 5 });
    expect(action.postcheck).toMatchObject({ reusable_snapshot: true, no_visible_change: true });

    for (const target of [{ element_token: 's2:0' }, { element_index: 0 }]) {
      expect(await call('set_value', { ...window, ...target, value: 'x' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    }
    expect(isSecureTarget).not.toHaveBeenCalled();
    await call('get_window_state', window);
    expect(await call('set_value', { ...window, element_token: 's3:0', value: 'x' })).toMatchObject({ errorCode: 'SECURE_FIELD' });
    expect(isSecureTarget).toHaveBeenCalledExactlyOnceWith({ pid: 1, point: { x: 30, y: 85 } });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'get_window_state', 'get_window_state']);
  });

  it.each<{ label: string; args: Record<string, unknown>; diff: Record<string, unknown>; attached?: string }>([
    { label: 'explicit observation', args: { observe: {} }, diff: { elements: [{ element_index: 0, element_token: 's2:0' }] }, attached: 'observation' },
    { label: 'carried postcheck', args: {}, diff: unchanged, attached: 'postcheck' },
    { label: 'evidence-only postcheck', args: {}, diff: { ...valuesOnly, diff_counts: { added: 1, changed: 0, removed: 0 } } },
  ])('drops the driver re-read advice only when a usable read is attached ($label)', async ({ args, diff, attached }) => {
    let reads = 0;
    const nextCall = { tool: 'get_window_state', arguments: { pid: 1, window_id: 2, since: 'latest' } };
    const dispatch = vi.fn(async (name: string) => name === 'click'
      ? { effect: 'unverifiable', hint: 'The click was sent but nothing confirmed it. Read what changed before clicking again.', next_call: nextCall }
      : ++reads === 1
        ? { snapshot_id: 's1', elements: [{ element_index: 0, element_token: 's1:0', role: 'AXButton' }] }
        : { snapshot_id: 's2', ...diff });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2 });
    const result = await call('click', { pid: 1, window_id: 2, element_token: 's1:0', ...args });
    if (!attached) {
      expect(result.data.next_call).toEqual(nextCall);
      return;
    }
    expect(result.data).not.toHaveProperty('next_call');
    expect(result.data.hint).toContain('nothing confirmed it');
    expect(result.data.hint).toContain(`The ${attached} in this result is that read`);
  });

  it('reads once after a run_steps batch whose steps have no confirmed effect', async () => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => name === 'get_window_state'
      ? ++reads === 1
        ? { snapshot_id: 's1', elements: [{ element_index: 0, element_token: 's1:0', role: 'AXButton' }] }
        : { snapshot_id: 's2', ...valuesOnly }
      : { effect: 'unverifiable' });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2 });
    const steps = ['1', '2', '3'].map((key) => ({ tool: 'press_key', args: { key } }));
    const batch = await call('run_steps', { pid: 1, window_id: 2, steps });
    expect(batch).toMatchObject({
      ok: true, outcome: { status: 'unknown' }, data: { unverified_steps: [0, 1, 2] },
      postcheck: { ok: true, reusable_snapshot: true },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'press_key', 'press_key', 'press_key', 'get_window_state']);
  });

  it.each(['observation', 'postcheck'])('returns one %s after an unconfirmed step followed by a refusal', async (attachment) => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'get_window_state') return { snapshot_id: 's1', tree_markdown: '- [0] AXButton "Next"' };
      if (name === 'press_key') return { effect: 'unverifiable' };
      return { effect: 'refused', code: 'background_unavailable' };
    });
    const call = await harness(dispatch);
    const batch = await call('run_steps', {
      pid: 1,
      window_id: 2,
      steps: [
        { tool: 'press_key', args: { key: '1' } },
        { tool: 'click', args: { x: 1, y: 2 } },
        { tool: 'press_key', args: { key: '2' } },
      ],
      ...(attachment === 'observation' ? { observe: {} } : {}),
    });
    expect(batch).toMatchObject({
      ok: false,
      errorCode: 'background_unavailable',
      outcome: { status: 'unknown', next_step: 'fresh_state' },
      data: { attempted: 2, succeeded: 1, failed: 1, stopped_at_step: 1, unverified_steps: [0], outcome_unknown: true },
      [attachment]: { ok: true },
    });
    expect(batch).not.toHaveProperty(attachment === 'observation' ? 'postcheck' : 'observation');
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['press_key', 'click', 'get_window_state']);
  });

  it("preserves interrupted typing progress without replaying input", async () => {
    const inputProgress = { completed_chars: 400, attempted_chars: 0, remaining_chars: 450 };
    const dispatch = vi.fn(async (name: string) => {
      if (name === "type_text") throw Object.assign(new Error("Agent yielded"), {
        code: "DESKTOP_INPUT_YIELDED", outcomeUnknown: true, inputProgress,
      });
      return { ok: true };
    });
    const call = await harness(dispatch);
    expect(await call("type_text", { pid: 1, window_id: 2, text: "hello" })).toMatchObject({
      ok: false, errorCode: "DESKTOP_INPUT_YIELDED",
      data: { outcome_unknown: true, input_progress: inputProgress },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(["type_text", "get_window_state"]);
  });

  it.each([false, true])('honors observe after partial input without replay, even if observation fails (failedRead=%s)', async (failedRead) => {
    let reads = 0;
    const inputProgress = { completed_chars: 2, remaining_chars: 3 };
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'type_text') throw Object.assign(new Error('Agent yielded'), {
        code: 'DESKTOP_INPUT_YIELDED', outcomeUnknown: true, inputProgress,
      });
      if (name !== 'get_window_state') return { effect: 'confirmed' };
      if (++reads === 2 && failedRead) throw new Error('Capture unavailable');
      return { snapshot_id: `s${reads}`, elements: [{ element_index: 0, element_token: `s${reads}:0` }] };
    });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2, query: 'Next', max_elements: 70, max_depth: 6 });
    const result = await call('type_text', { pid: 1, element_token: 's1:0', text: 'hello', observe: {} });
    expect(result).toMatchObject({
      ok: false, errorCode: 'DESKTOP_INPUT_YIELDED',
      data: { outcome_unknown: true, input_progress: inputProgress },
      observation: failedRead
        ? { ok: false, errorCode: 'COMPUTER_DRIVER_ERROR' }
        : { ok: true, snapshot_id: expect.any(String), data: { snapshot_id: 's2' } },
    });
    expect(result).not.toHaveProperty('postcheck');
    expect(dispatch).toHaveBeenLastCalledWith('get_window_state', {
      pid: 1, window_id: 2, session: 'recovery-test', query: 'Next', max_elements: 70, max_depth: 6, include_screenshot: false,
    }, expect.objectContaining({ sessionId: 'recovery-test' }));
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'type_text', 'get_window_state']);
    expect(await call('click', { pid: 1, element_token: 's1:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    expect(await call('click', { pid: 1, element_token: 's2:0' })).toMatchObject(failedRead
      ? { errorCode: 'STALE_SNAPSHOT' }
      : { ok: true });
  });

  it.each(['automatic evidence', 'failed read', 'failed verification'])('inherits the last successful scope after %s while keeping old tokens stale', async (invalidation) => {
    let reads = 0;
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'click') return { effect: 'unverifiable' };
      if (++reads === 2 && invalidation !== 'automatic evidence') throw new Error('Capture unavailable');
      return { snapshot_id: `s${reads}`, elements: [{ element_index: 0, element_token: `s${reads}:0` }] };
    });
    const call = await harness(dispatch);
    await call('get_window_state', { pid: 1, window_id: 2, query: 'Next', max_elements: 70, max_depth: 6 });
    if (invalidation === 'automatic evidence') {
      await call('click', { pid: 1, element_token: 's1:0' });
    } else if (invalidation === 'failed verification') {
      await call('verify_state', { pid: 1, window_id: 2, expect: [{ window: { exists: true } }] });
    } else {
      await call('get_window_state', { pid: 1, window_id: 2, query: 'Failed override' });
    }
    expect(await call('click', { pid: 1, element_token: 's1:0' })).toMatchObject({ errorCode: 'STALE_SNAPSHOT' });
    expect(await call('click', { pid: 1, window_id: 2, x: 1, y: 2, observe: { max_elements: 90 } }))
      .toMatchObject({ observation: { ok: true, data: { snapshot_id: 's3' } } });
    expect(dispatch).toHaveBeenLastCalledWith('get_window_state', {
      pid: 1, window_id: 2, session: 'recovery-test', query: 'Next', max_elements: 90, max_depth: 6, include_screenshot: false,
    }, expect.any(Object));
    expect(await call('click', { pid: 1, element_token: 's3:0' })).toMatchObject({ ok: true });
  });

  it("observes unknown input exactly once, preserving uncertainty and session provenance", async () => {
    const raw = { effect: "unverifiable", remaining_chars: 450 };
    const dispatch = vi.fn(async (name: string) =>
      name === "type_text"
        ? raw
        : { elements: [], snapshot_id: "fresh-native" },
    );
    const call = await harness(dispatch);
    const result = await call("type_text", {
      pid: 1,
      window_id: 2,
      text: "hello",
    });
    expect(result).toMatchObject({
      ok: true,
      outcome: { status: "unknown" },
      data: raw,
      postcheck: {
        tool: "get_window_state",
        ok: true,
        reusable_snapshot: false,
      },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "type_text",
      "get_window_state",
    ]);
    expect(dispatch).toHaveBeenLastCalledWith(
      "get_window_state",
      {
        pid: 1,
        window_id: 2,
        session: "recovery-test",
        include_screenshot: false,
        tree_format: "markdown",
      },
      expect.objectContaining({
        sessionId: "recovery-test",
        observationPurpose: "recovery",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([false, true])("does not capture recovery screenshots or accept degraded text evidence (thrown=%s)", async (thrown) => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === "click") {
        if (thrown) throw Object.assign(new Error("unknown delivery"), { outcomeUnknown: true });
        return { effect: "unverifiable" };
      }
      return { degraded: true, elements: [], tree_markdown: "" };
    });
    const call = await harness(dispatch);
    const result = await call("click", { pid: 1, window_id: 2, x: 2, y: 3 });
    expect(result.postcheck).toMatchObject({ tool: "get_window_state", ok: false });
    if (thrown) expect(result.data.outcome_unknown).toBe(true);
    else expect(result.outcome.status).toBe("unknown");
    expect(dispatch).toHaveBeenLastCalledWith(
      "get_window_state",
      { pid: 1, window_id: 2, session: "recovery-test", include_screenshot: false, tree_format: "markdown" },
      expect.objectContaining({ observationPurpose: "recovery" }),
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("does not let a late automatic observation supersede a newer explicit snapshot", async () => {
    let reads = 0;
    let clicks = 0;
    let finish!: (value: unknown) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const call = await harness(async (name) => {
      if (name === "click")
        return { effect: ++clicks === 1 ? "unverifiable" : "confirmed" };
      if (++reads === 2) {
        began();
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return { snapshot_id: `native-${reads}`, elements: [] };
    });
    const first = await call("get_window_state", { pid: 1, window_id: 2 });
    const pending = call("click", {
      pid: 1,
      element_index: 0,
      snapshot_id: first.snapshot_id,
    });
    await started;
    const fresh = await call("get_window_state", { pid: 1, window_id: 2 });
    finish({ snapshot_id: "late-auto", elements: [] });
    expect(await pending).toMatchObject({
      postcheck: { reusable_snapshot: false },
    });
    const pendingResult = (await pending) as { postcheck?: { data?: Record<string, unknown>; hint?: string } };
    expect(pendingResult.postcheck?.data).not.toHaveProperty('snapshot_id');
    expect(pendingResult.postcheck?.data).not.toHaveProperty('elements');
    expect(pendingResult.postcheck?.hint).toContain('get_window_state');
    expect(
      await call("click", {
        pid: 1,
        element_index: 0,
        snapshot_id: fresh.snapshot_id,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await call("click", {
        pid: 1,
        element_index: 0,
        snapshot_id: first.snapshot_id,
      }),
    ).toMatchObject({ errorCode: "STALE_SNAPSHOT" });
  });

  it.each(["satisfied", "unsatisfied"])(
    "checks an explicit postcondition: %s",
    async (status) => {
      const dispatch = vi.fn(async (name: string) =>
        name === "verify_state" ? { status } : { effect: "unverifiable" },
      );
      const call = await harness(dispatch);
      const postcondition = [
        {
          element: {
            selector: { role: "AXTextField", label_contains: "Name" },
            value_equals: "hello",
          },
        },
      ];
      const result = await call("type_text", {
        pid: 1,
        window_id: 2,
        text: "hello",
        postcondition,
      });
      expect(result.ok).toBe(status === "satisfied");
      expect(result.outcome.status === "confirmed").toBe(
        status === "satisfied",
      );
      expect(result.data).toEqual({ effect: "unverifiable" });
      expect(dispatch).toHaveBeenNthCalledWith(
        1,
        "type_text",
        { pid: 1, window_id: 2, text: "hello", session: "recovery-test" },
        expect.anything(),
      );
      expect(dispatch).toHaveBeenLastCalledWith(
        "verify_state",
        expect.objectContaining({
          expect: postcondition,
          timeout_ms: 1500,
          stable_samples: 2,
        }),
        expect.anything(),
      );
      expect(dispatch).toHaveBeenCalledTimes(2);
    },
  );

  it("does not confirm incomplete chunked input even when a weak postcondition matches", async () => {
    const call = await harness(async (name) =>
      name === "verify_state"
        ? { status: "satisfied" }
        : { effect: "unverifiable", remaining_chars: 400 },
    );
    expect(
      await call("type_text", {
        pid: 1,
        window_id: 2,
        text: "hello",
        postcondition: [{ window: { exists: true } }],
      }),
    ).toMatchObject({
      outcome: { status: "unknown" },
      data: { remaining_chars: 400 },
    });
  });

  it("rejects unverifiable target/predicate arguments before dispatch", async () => {
    const dispatch = vi.fn();
    const call = await harness(dispatch);
    expect(
      await call("click", {
        pid: 1,
        x: 2,
        y: 3,
        postcondition: [{ window: { exists: true } }],
      }),
    ).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(
      await call("click", {
        pid: 1,
        window_id: 2,
        x: 2,
        y: 3,
        postcondition: [],
      }),
    ).toMatchObject({ ok: false });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps the original action error if the read-only postcheck fails", async () => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === "click")
        throw Object.assign(new Error("Malformed driver success"), {
          code: "DRIVER_OUTPUT_SCHEMA_MISMATCH",
          outcomeUnknown: true,
        });
      throw new Error("Capture failed");
    });
    const call = await harness(dispatch);
    expect(
      await call("click", { pid: 1, window_id: 2, x: 2, y: 3 }),
    ).toMatchObject({
      ok: false,
      errorCode: "DRIVER_OUTPUT_SCHEMA_MISMATCH",
      data: { message: "Malformed driver success", outcome_unknown: true },
      postcheck: { ok: false, error: { message: "Capture failed" } },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "click",
      "get_window_state",
    ]);
  });

  it("discovers replacement PID/window candidates without selecting or clicking one", async () => {
    const windows = [{ pid: 99, window_id: 100, app_name: "Cindy" }];
    const dispatch = vi.fn(async (name: string) => {
      if (name === "list_windows") return { windows };
      throw Object.assign(new Error("gone"), { code: "window_id_not_found" });
    });
    const call = await harness(dispatch);
    expect(
      await call("click", { pid: 1, window_id: 2, x: 2, y: 3 }),
    ).toMatchObject({
      ok: false,
      recovery: {
        target_selected: false,
        requested_target: { pid: 1, window_id: 2 },
        discovery: { data: { windows } },
      },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "click",
      "list_windows",
    ]);
    expect(dispatch).toHaveBeenLastCalledWith(
      "list_windows",
      { session: "recovery-test" },
      expect.anything(),
    );
  });

  it.each([1, 2])(
    "keeps process command lines out of launch_app window discovery (%s matching processes)",
    async (processes) => {
      const windows = Array.from({ length: processes }, (_, i) => ({
        pid: i + 1,
        window_id: i,
        app_name: "Simulator",
        title: "iPhone",
        process: { pid: i + 1, command: "/bin/Simulator --token=hunter2-secret" },
        identity: { kind: "unknown", confidence: 0, labels: [] },
      }));
      const dispatch = vi.fn(async (name: string) => {
        if (name === "list_apps") return { apps: [] };
        if (name === "list_windows") return { windows };
        throw new Error('No installed macOS app found for name "Simulator"');
      });
      const call = await harness(dispatch);
      const result = await call("launch_app", { name: "Simulator" });
      expect(JSON.stringify(result)).not.toContain("hunter2-secret");
      expect(JSON.stringify(result)).not.toContain("--token");
      const discovery = (result.recovery as { discovery: { data: { windows: Array<Record<string, unknown>> } } })
        .discovery.data.windows;
      expect(discovery).toHaveLength(processes);
      expect(discovery[0]).toEqual({ pid: 1, window_id: 0, app_name: "Simulator", title: "iPhone", identity: { kind: "unknown" } });
    },
  );

  it.each([1, 2])(
    "locates only an unambiguous running app (%s matching processes)",
    async (processes) => {
      const windows = Array.from({ length: processes }, (_, i) => ({
        pid: i + 1,
        window_id: i,
        app_name: "Simulator",
      }));
      const dispatch = vi.fn(async (name: string) => {
        if (name === "list_apps") return { apps: [] };
        if (name === "list_windows") return { windows };
        throw new Error('No installed macOS app found for name "Simulator"');
      });
      const call = await harness(dispatch);
      const result = await call("launch_app", { name: "Simulator" });
      expect(result.ok).toBe(processes === 1);
      if (processes === 1)
        expect(result.data).toMatchObject({
          located: true,
          launched: false,
          pid: 1,
        });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
        "launch_app",
        "list_apps",
        "list_windows",
      ]);
    },
  );

  it.each([
    { urls: ["https://example.test"] },
    { creates_new_application_instance: true },
    { additional_arguments: ["--flag"] },
    { bundle_id: "example.app" },
    { webkit_inspector_port: 1234 },
  ])(
    "does not substitute locating for launch side effects: %j",
    async (extra) => {
      const dispatch = vi.fn(async (name: string) => {
        if (name === "list_apps") return { apps: [] };
        throw new Error('No installed macOS app found for name "Simulator"');
      });
      const call = await harness(dispatch);
      expect(
        await call("launch_app", { name: "Simulator", ...extra }),
      ).toMatchObject({ ok: false });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual(
        "bundle_id" in extra ? ["launch_app"] : ["launch_app", "list_apps"],
      );
    },
  );

  it("resolves a unique installed bundle once while preserving all launch intent", async () => {
    const dispatch = vi.fn<ComputerMcpDeps["callTool"]>(async (name, args) => {
      if (name === "list_apps")
        return { apps: [{ name: "Example", bundle_id: "com.example.app" }] };
      if (args.bundle_id) return { pid: 12, launched: true };
      throw Object.assign(
        new Error('No installed macOS app found for name "Example"'),
        { code: "APP_NOT_INSTALLED" },
      );
    });
    const call = await harness(dispatch);
    const args = {
      name: "Example",
      urls: ["https://example.test"],
      additional_arguments: ["--flag"],
      creates_new_application_instance: true,
    };
    expect(await call("launch_app", args)).toMatchObject({
      ok: true,
      data: { pid: 12, launched: true },
      recovery: { resolved_bundle_id: "com.example.app" },
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "launch_app",
      "list_apps",
      "launch_app",
    ]);
    expect(dispatch).toHaveBeenLastCalledWith(
      "launch_app",
      { ...args, bundle_id: "com.example.app" },
      expect.objectContaining({ sessionId: "recovery-test" }),
    );
  });

  it("does not guess among duplicate installed names or missing bundle IDs", async () => {
    for (const apps of [
      [{ name: "Example" }],
      [
        { name: "Example", bundle_id: "one" },
        { name: "Example", bundle_id: "two" },
      ],
    ]) {
      const dispatch = vi.fn(async (name: string) => {
        if (name === "list_apps") return { apps };
        if (name === "list_windows") return { windows: [] };
        throw new Error('No installed macOS app found for name "Example"');
      });
      expect(
        await (
          await harness(dispatch)
        )("launch_app", { name: "Example" }),
      ).toMatchObject({ ok: false });
      expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
        "launch_app",
        "list_apps",
        "list_windows",
      ]);
    }
  });

  it("stops after one resolved-bundle launch attempt, even on another resolution error", async () => {
    const dispatch = vi.fn(async (name: string) => {
      if (name === "list_apps")
        return { apps: [{ name: "Example", bundle_id: "com.example.app" }] };
      throw new Error('No installed macOS app found for name "Example"');
    });
    expect(
      await (
        await harness(dispatch)
      )("launch_app", { name: "Example" }),
    ).toMatchObject({ ok: false, recovery: { retry_exhausted: true } });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "launch_app",
      "list_apps",
      "launch_app",
    ]);
  });

  it.each([false, true])("does not create recovery traffic after the host has closed an action session (observe=%s)", async (observe) => {
    const dispatch = vi.fn(async () => {
      throw Object.assign(new Error("Closed"), {
        code: "REQUEST_CANCELLED",
        outcomeUnknown: true,
      });
    });
    const call = await harness(dispatch);
    expect(
      await call("click", { pid: 1, window_id: 2, x: 2, y: 3, ...(observe ? { observe: {} } : {}) }),
    ).toMatchObject({ errorCode: "REQUEST_CANCELLED" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("does not treat a similar name or a generic launch error as successful discovery", async () => {
    const call = await harness(async (name) => {
      if (name === "list_windows")
        return { windows: [{ pid: 1, app_name: "Simulator Helper" }] };
      throw new Error('No installed macOS app found for name "Simulator"');
    });
    expect(await call("launch_app", { name: "Simulator" })).toMatchObject({
      ok: false,
    });
    const dispatch = vi.fn(async () => {
      throw new Error("transport closed");
    });
    expect(
      await (
        await harness(dispatch)
      )("launch_app", { name: "Simulator" }),
    ).toMatchObject({ ok: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("bounds a stalled read and cancels the underlying request without retry", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn<ComputerMcpDeps["callTool"]>(
      () => new Promise(() => {}),
    );
    const pending = readForRecovery(
      { getStatus: vi.fn(), callTool: dispatch },
      "list_windows",
      {},
      {},
      20,
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "RECOVERY_TIMEOUT" },
    });
    expect(dispatch.mock.calls[0]![2]!.signal!.aborted).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("honors cancellation before and during recovery and ignores late responses", async () => {
    const controller = new AbortController();
    let finish!: (data: unknown) => void;
    const dispatch = vi.fn<ComputerMcpDeps["callTool"]>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const deps = { getStatus: vi.fn(), callTool: dispatch };
    const pending = readForRecovery(
      deps,
      "list_windows",
      {},
      { signal: controller.signal },
    );
    controller.abort();
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "REQUEST_CANCELLED" },
    });
    finish({ windows: [] });
    expect(
      await readForRecovery(
        deps,
        "list_windows",
        {},
        { signal: controller.signal },
      ),
    ).toMatchObject({ ok: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
