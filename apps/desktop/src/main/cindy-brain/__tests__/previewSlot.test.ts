import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import { GhostPreviewSlot, type PreviewSlotDeps } from '../previewSlot';

function previewGhost(
  options: { hosts?: string[]; preview?: boolean; enabled?: boolean } = {},
): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: 'preview-ghost',
      name: 'Preview Ghost',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(options.preview !== false
        ? { preview: { hosts: options.hosts ?? ['*.example.dev', 'localhost'] } }
        : {}),
    },
    dir: '/fake/preview-ghost',
    enabled: options.enabled ?? true,
    iconDataUrl: 'data:image/png;base64,AAAA',
  } as InstalledGhost;
}

function makeSlot(overrides: Partial<PreviewSlotDeps> = {}) {
  let clock = 0;
  const pushes: Array<Record<string, unknown>> = [];
  const deps: PreviewSlotDeps = {
    getGhost: () => previewGhost(),
    broadcast: vi.fn((payload) => {
      pushes.push(payload as unknown as Record<string, unknown>);
      return true;
    }),
    focusedSessionId: () => 'focused-session',
    now: () => (clock += 60_000),
    ...overrides,
  };
  return { slot: new GhostPreviewSlot(deps), deps, pushes };
}

describe('previewSlot · 资格审与 URL 守门', () => {
  it('未声明 preview 能力 / 未启用 一律 PERMISSION_DENIED', () => {
    const noSlot = makeSlot({ getGhost: () => previewGhost({ preview: false }) });
    expect(
      noSlot.slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' }),
    ).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    const disabled = makeSlot({ getGhost: () => previewGhost({ enabled: false }) });
    expect(
      disabled.slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' }),
    ).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('白名单外 / http 非 loopback / 内嵌凭证 = URL_NOT_ALLOWED', () => {
    const { slot } = makeSlot();
    for (const url of [
      'https://evil.com/',
      'http://a.example.dev/',
      'https://u:p@a.example.dev/',
      'file:///etc/passwd',
    ]) {
      expect(slot.handleRequest('preview-ghost', { url })).toMatchObject({
        ok: false,
        errorCode: 'URL_NOT_ALLOWED',
      });
    }
  });

  it('url 缺失 / sessionId 形状不合法 = INVALID_REQUEST', () => {
    const { slot } = makeSlot();
    expect(slot.handleRequest('preview-ghost', {})).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(
      slot.handleRequest('preview-ghost', {
        url: 'https://a.example.dev/',
        sessionId: 'bad session!',
      }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
  });
});

describe('previewSlot · 落点会话与广播', () => {
  it('forwards opt-in reuse, slot and reload through the authorized preview push and validates shape', () => {
    const { slot, pushes } = makeSlot();
    const url = 'https://a.example.dev/build/1';
    expect(slot.handleRequest('preview-ghost', { url, reuseExisting: true, slot: 'studio', reload: true, pauseWhenHidden: true })).toEqual({ ok: true });
    expect(pushes[0]).toMatchObject({ ghostId: 'preview-ghost', url, reuseExisting: true, slot: 'studio', reload: true, pauseWhenHidden: true });
    expect(slot.handleRequest('preview-ghost', { url, reuseExisting: false, reload: false, pauseWhenHidden: false })).toEqual({ ok: true });
    expect(pushes[1]).not.toHaveProperty('reuseExisting');
    expect(pushes[1]).not.toHaveProperty('slot');
    expect(pushes[1]).not.toHaveProperty('reload');
    expect(pushes[1]).not.toHaveProperty('pauseWhenHidden');
    expect(slot.handleRequest('preview-ghost', { url, reuseExisting: 'true' })).toMatchObject({
      ok: false, errorCode: 'INVALID_REQUEST',
    });
    expect(slot.handleRequest('preview-ghost', { url, slot: 'bad slot!' })).toMatchObject({
      ok: false, errorCode: 'INVALID_REQUEST',
    });
    expect(slot.handleRequest('preview-ghost', { url, reload: 'yes' })).toMatchObject({
      ok: false, errorCode: 'INVALID_REQUEST',
    });
    expect(slot.handleRequest('preview-ghost', { url, pauseWhenHidden: 'yes' })).toMatchObject({
      ok: false, errorCode: 'INVALID_REQUEST',
    });
    expect(pushes).toHaveLength(2);
  });

  it('accepts underscore and long session ids up to 128 characters', () => {
    const { slot, pushes } = makeSlot();
    const sessionId = 'feishu_cli_aae4722842785d27_g-oc_a2a01ae2049917a984851cab73213b88-omt_19e7233cc14f5ce0';
    expect(
      slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/build/1', sessionId }),
    ).toEqual({ ok: true });
    expect(pushes[0]).toMatchObject({ sessionId });
  });

  it('显式 sessionId 优先;缺省落台前会话;身份三件套由主机填', () => {
    const { slot, pushes } = makeSlot();
    expect(
      slot.handleRequest('preview-ghost', {
        url: 'https://a.example.dev/build/1',
        sessionId: 'explicit-session',
      }),
    ).toEqual({ ok: true });
    expect(pushes[0]).toMatchObject({
      ghostId: 'preview-ghost',
      name: 'Preview Ghost',
      iconDataUrl: 'data:image/png;base64,AAAA',
      sessionId: 'explicit-session',
      url: 'https://a.example.dev/build/1',
    });
    expect(
      slot.handleRequest('preview-ghost', { url: 'http://localhost:5173/' }),
    ).toEqual({ ok: true });
    expect(pushes[1]).toMatchObject({ sessionId: 'focused-session' });
  });

  it('没有显式会话也没有台前会话 = HOST_NOT_READY,不广播', () => {
    const { slot, deps } = makeSlot({ focusedSessionId: () => null });
    expect(
      slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' }),
    ).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(deps.broadcast).not.toHaveBeenCalled();
  });

  it('一个宿主窗口都不在 = HOST_NOT_READY', () => {
    const { slot } = makeSlot({ broadcast: vi.fn(() => false) });
    expect(
      slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' }),
    ).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it('限速按尝试记账:间隔不足 = RATE_LIMITED', () => {
    let clock = 0;
    const { slot } = makeSlot({ now: () => (clock += 1000) });
    expect(slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' }).ok).toBe(true);
    expect(slot.handleRequest('preview-ghost', { url: 'https://a.example.dev/' })).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });
  });
});

describe('previewSlot · 在用户正在用的电脑上打开', () => {
  const studio = 'http://localhost:8792/_studio/?game=1';
  const linkedOrigins = ['http://127.0.0.1:8792', 'http://127.0.0.1:8793'];
  const loopbackGhost = () => previewGhost({ hosts: ['localhost', '127.0.0.1'] });

  it('opens on the computer that started the turn and falls back to this one', () => {
    const openOnSourceComputer = vi.fn(() => true);
    const remember = vi.fn();
    const { slot, deps } = makeSlot({ getGhost: loopbackGhost, openOnSourceComputer, remember });
    const request = { url: studio, sessionId: 'task-1', slot: 'studio', reuseExisting: true, linkedOrigins };
    expect(slot.handleRequest('preview-ghost', request)).toEqual({ ok: true });
    expect(openOnSourceComputer).toHaveBeenCalledWith({
      sessionId: 'task-1', pluginId: 'preview-ghost', name: 'Preview Ghost',
      preview: { url: studio, slot: 'studio', reuseExisting: true },
    });
    expect(remember).toHaveBeenCalledWith({ ghostId: 'preview-ghost', sessionId: 'task-1', url: studio, linkedOrigins });
    expect(deps.broadcast).not.toHaveBeenCalled();
    openOnSourceComputer.mockReturnValue(false);
    expect(slot.handleRequest('preview-ghost', request)).toEqual({ ok: true });
    expect(deps.broadcast).toHaveBeenCalledWith(expect.not.objectContaining({ linkedOrigins: expect.anything() }));
  });

  it('offers a remote click both the phone page and the computer page', () => {
    const openMobile = vi.fn<NonNullable<PreviewSlotDeps['openMobile']>>(() => 'computer');
    const remember = vi.fn();
    const { slot, deps } = makeSlot({ getGhost: loopbackGhost, openMobile, remember });
    const computer = { url: studio, sessionId: 'task-1', slot: 'studio', reload: true, pauseWhenHidden: true, linkedOrigins };
    const url = 'http://127.0.0.1:8792/_m/index.html';
    expect(slot.handleRequest('preview-ghost', { url, sessionId: 'card-task', mobilePageId: 'page-1', computer })).toEqual({ ok: true, openedOn: 'computer' });
    expect(remember).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'task-1', url: studio }));
    expect(openMobile).toHaveBeenLastCalledWith('page-1', 'preview-ghost', { url, computer: { url: studio, sessionId: 'task-1', slot: 'studio', reload: true, pauseWhenHidden: true } });
    openMobile.mockReturnValue('page');
    expect(slot.handleRequest('preview-ghost', { mobilePageId: 'page-1', computer })).toEqual({ ok: true });
    expect(openMobile).toHaveBeenLastCalledWith('page-1', 'preview-ghost', { computer: { url: studio, sessionId: 'task-1', slot: 'studio', reload: true, pauseWhenHidden: true } });
    expect(remember).toHaveBeenCalledTimes(2);
    openMobile.mockReturnValue(null);
    expect(slot.handleRequest('preview-ghost', { mobilePageId: 'page-1', computer })).toMatchObject({ errorCode: 'HOST_NOT_READY' });
    expect(deps.broadcast).not.toHaveBeenCalled();
  });

  it.each([
    ['INVALID_REQUEST', { url: studio, linkedOrigins: ['http://127.0.0.1:8793/path'] }],
    ['INVALID_REQUEST', { url: studio, linkedOrigins: [1, 2, 3, 4].map((n) => `http://127.0.0.1:${n}`) }],
    ['INVALID_REQUEST', { url: studio, linkedOrigins: ['http://10.0.0.5:8793'] }],
    ['INVALID_REQUEST', { url: 'https://a.example.dev/', linkedOrigins }],
    ['URL_NOT_ALLOWED', { url: studio, linkedOrigins }],
    ['INVALID_REQUEST', { mobilePageId: 'page-1', computer: { url: studio } }],
    ['INVALID_REQUEST', { mobilePageId: 'page-1', computer: 'studio' }],
    ['INVALID_REQUEST', { computer: { url: studio, sessionId: 'task-1' } }],
    ['URL_NOT_ALLOWED', { url: studio, mobilePageId: 'page-1', computer: { url: 'https://evil.com/', sessionId: 'task-1' } }],
  ])('refuses with %s: %j', (errorCode, request) => {
    const remember = vi.fn();
    const { slot } = makeSlot({ remember, openMobile: () => 'page' });
    expect(slot.handleRequest('preview-ghost', request)).toMatchObject({ ok: false, errorCode });
    expect(remember).not.toHaveBeenCalled();
  });
});
