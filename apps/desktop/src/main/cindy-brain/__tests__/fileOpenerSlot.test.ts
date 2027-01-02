import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import { GHOST_FILE_OPEN_TIMEOUT_MS, GhostFileOpenerSlot, type GhostFileOpenerDeps } from '../fileOpenerSlot';

const FILE = 'C:\\work\\季度报告.docx';

function plugin(id: string, opts: { enabled?: boolean; node?: boolean; extensions?: string[]; approved?: boolean } = {}): InstalledGhost {
  return {
    enabled: opts.enabled ?? true,
    approval: { state: 'approved' },
    approvedFileOpenerExtensions: opts.approved === false ? undefined : opts.extensions ?? ['.docx'],
    manifest: {
      id,
      name: `Plugin ${id}`,
      ...(opts.node === false ? {} : { node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' } }),
      fileOpener: { extensions: opts.extensions ?? ['.docx'] },
    },
  } as unknown as InstalledGhost;
}

function setup(ghosts: InstalledGhost[], overrides: Partial<GhostFileOpenerDeps> = {}) {
  const sent: Array<{ instanceId: string; payload: Record<string, unknown> }> = [];
  const deps: GhostFileOpenerDeps = {
    listGhosts: () => ghosts,
    instanceId: (ghost) => ghost.manifest.id,
    isEnabledByUser: () => true,
    isRunning: () => true,
    isCurrent: () => true,
    wake: vi.fn(async () => undefined),
    send: (instanceId, payload) => {
      sent.push({ instanceId, payload: payload as Record<string, unknown> });
      return true;
    },
    now: () => 1_000,
    newRequestId: () => 'req-1',
    log: { warn: vi.fn() },
    ...overrides,
  };
  return { slot: new GhostFileOpenerSlot(deps), deps, sent };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GhostFileOpenerSlot', () => {
  it('keeps manual and automatic choices independent before wake', async () => {
    const { slot, deps, sent } = setup([plugin('manual'), plugin('automatic'), plugin('other')], {
      isEnabledByUser: (id, mode) => id === mode || id === 'other',
    });
    expect(slot.list(FILE).map(item => item.instanceId)).toEqual(['manual', 'other']);
    await expect(slot.open(FILE, () => true, 'automatic')).resolves.toEqual({ handled: false, reason: 'no-plugin' });
    expect(deps.wake).not.toHaveBeenCalled();
    const pending = slot.open(FILE, () => true);
    expect(sent.map(item => item.instanceId)).toEqual(['automatic']);
    slot.handleResult('automatic', { requestId: 'req-1', ok: true });
    await expect(pending).resolves.toMatchObject({ handled: true });
  });

  it('lists approved matches without waking plugins and sends only to the chosen instance', async () => {
    const { slot, sent, deps } = setup([
      plugin('first'), plugin('disabled', { enabled: false }), plugin('unapproved', { approved: false }),
      plugin('off'), plugin('notes', { extensions: ['.md'] }), plugin('second'),
    ], { isEnabledByUser: (id) => id !== 'off' });
    expect(slot.list(FILE)).toEqual([
      { instanceId: 'first', name: 'Plugin first' },
      { instanceId: 'second', name: 'Plugin second' },
    ]);
    expect(slot.list('README.MD')).toEqual([{ instanceId: 'notes', name: 'Plugin notes' }]);
    expect(slot.list('report.pdf')).toEqual([]);
    expect(deps.wake).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    const pending = slot.open(FILE, () => true, 'second');
    expect(sent.map((entry) => entry.instanceId)).toEqual(['second']);
    slot.handleResult('second', { requestId: 'req-1', ok: true });
    await expect(pending).resolves.toMatchObject({ handled: true, instanceId: 'second' });
  });

  it('rechecks a selection without falling back to another matching plugin', async () => {
    const selected = plugin('second');
    const { slot, sent } = setup([plugin('first'), selected]);
    expect(slot.list(FILE)).toHaveLength(2);
    selected.enabled = false;
    await expect(slot.open(FILE, () => true, 'second')).resolves.toEqual({
      handled: false, reason: 'no-plugin',
    });
    expect(sent).toHaveLength(0);
  });

  it('does not deliver an open request that loses its account during startup', async () => {
    let current = true;
    const send = vi.fn(() => true);
    const { slot } = setup([plugin('office')], {
      isRunning: () => false,
      wake: async () => { current = false; },
      send,
    });
    await expect(slot.open(FILE, () => current)).resolves.toEqual({
      handled: false, reason: 'unavailable',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('hands the file to the first eligible plugin, waking it, and reports handled on its ok reply', async () => {
    const { slot, deps, sent } = setup(
      [plugin('off'), plugin('pdf', { extensions: ['.pdf'] }), plugin('office'), plugin('later')],
      { isEnabledByUser: (id) => id !== 'off', isRunning: () => false },
    );
    const pending = slot.open(FILE, () => true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(deps.wake).toHaveBeenCalledTimes(1);
    expect(sent[0]).toEqual({
      instanceId: 'office',
      payload: {
        type: 'event', name: 'open-file', requestId: 'req-1', ts: 1_000,
        deadline: 1_000 + GHOST_FILE_OPEN_TIMEOUT_MS, data: { path: FILE },
      },
    });
    slot.handleResult('office', { type: 'file-open-result', requestId: 'req-1', ok: true });
    await expect(pending).resolves.toEqual({ handled: true, instanceId: 'office', name: 'Plugin office' });
  });

  it('ignores a reply from another plugin and falls back when the asked plugin never answers', async () => {
    vi.useFakeTimers();
    const { slot } = setup([plugin('office')]);
    const pending = slot.open(FILE, () => true);
    await vi.advanceTimersByTimeAsync(0);
    slot.handleResult('impostor', { requestId: 'req-1', ok: true });
    await vi.advanceTimersByTimeAsync(GHOST_FILE_OPEN_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ handled: false, reason: 'timeout' });
  });

  it.each([
    ['no plugin declares the extension', [plugin('pdf', { extensions: ['.pdf'] })], 'no-plugin'],
    ['the plugin is disabled', [plugin('office', { enabled: false })], 'no-plugin'],
    ['the plugin has no node worker', [plugin('office', { node: false })], 'no-plugin'],
    ['an older host stored the declaration without approving it', [plugin('office', { approved: false })], 'no-plugin'],
  ] as const)('does not offer the file when %s', async (_label, ghosts, reason) => {
    const { slot, sent } = setup([...ghosts]);
    await expect(slot.open(FILE, () => true)).resolves.toEqual({ handled: false, reason });
    expect(sent).toHaveLength(0);
  });

  it('drops the request if the approved plugin changes while it is starting', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const { slot, sent } = setup([plugin('office')], {
      isRunning: () => false,
      wake: () => promise,
      isCurrent: () => false,
    });
    const pending = slot.open(FILE, () => true);
    expect(sent).toHaveLength(0);
    resolve();
    await expect(pending).resolves.toEqual({ handled: false, reason: 'unavailable' });
    expect(sent).toHaveLength(0);
  });

  it('falls back when the plugin declines or its logic page is offline', async () => {
    const declined = setup([plugin('office')]);
    const pending = declined.slot.open(FILE, () => true);
    await vi.waitFor(() => expect(declined.sent).toHaveLength(1));
    declined.slot.handleResult('office', { requestId: 'req-1', ok: false });
    await expect(pending).resolves.toEqual({ handled: false, reason: 'declined' });

    const offline = setup([plugin('office')], { send: () => false });
    await expect(offline.slot.open(FILE, () => true)).resolves.toEqual({ handled: false, reason: 'unavailable' });
  });
});
