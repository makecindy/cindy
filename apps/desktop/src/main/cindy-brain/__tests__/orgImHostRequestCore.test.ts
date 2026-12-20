import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import { GhostErrandSlot } from '../errandSlot';
import {
  openOrgImSettings,
  orgImPluginDiscoverUrl,
  readOrgImStatus,
  readRegisteredOrgImLane,
  sanitizeOrgImBotName,
  setOrgImLaneSource,
  type OpenOrgImSettingsPorts,
  type OrgImLaneSnapshot,
  type OrgImRequestingGhost,
} from '../orgImHostRequestCore';

const DEV_WS = 'wss://feishu-hook-dev.cindy.com.cn/wecom';

function lane(overrides: Partial<OrgImLaneSnapshot> = {}): OrgImLaneSnapshot {
  return {
    url: DEV_WS,
    enabled: true,
    binding: { state: 'confirmed', scopeName: 'Acme 助手' },
    ...overrides,
  };
}

describe('orgImPluginDiscoverUrl', () => {
  it.each([
    [DEV_WS, 'https://feishu-hook-dev.cindy.com.cn/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app/wecom', 'https://feishu-hook.cindy.app/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app/dingtalk', 'https://feishu-hook.cindy.app/dingtalk/plugin/discover'],
    ['wss://feishu-hook-dev.cindy.com.cn/dingtalk', 'https://feishu-hook-dev.cindy.com.cn/dingtalk/plugin/discover'],
    ['ws://127.0.0.1:8794/wecom', 'http://127.0.0.1:8794/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app/wecom/', 'https://feishu-hook.cindy.app/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app/wecom///', 'https://feishu-hook.cindy.app/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app', 'https://feishu-hook.cindy.app/plugin/discover'],
    ['wss://feishu-hook.cindy.app/', 'https://feishu-hook.cindy.app/plugin/discover'],
    ['  WSS://Feishu-Hook.Cindy.App/wecom  ', 'https://feishu-hook.cindy.app/wecom/plugin/discover'],
    ['wss://feishu-hook.cindy.app/wecom?token=x#frag', 'https://feishu-hook.cindy.app/wecom/plugin/discover'],
  ])('derives the discover URL from %s', (ws, expected) => {
    expect(orgImPluginDiscoverUrl(ws)).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['null', null],
    ['undefined', undefined],
    ['number', 42],
    ['https', 'https://feishu-hook.cindy.app/wecom'],
    ['http', 'http://feishu-hook.cindy.app/wecom'],
    ['file', 'file:///etc/passwd'],
    ['not a URL', 'feishu-hook.cindy.app/wecom'],
    ['credentials', 'wss://user:secret@feishu-hook.cindy.app/wecom'],
  ])('returns null for %s', (_label, ws) => {
    expect(orgImPluginDiscoverUrl(ws)).toBeNull();
  });
});

describe('sanitizeOrgImBotName', () => {
  it('trims, flattens control characters and strips bidi overrides', () => {
    expect(sanitizeOrgImBotName('  Acme\n助手\t\u0007bot  ')).toBe('Acme 助手 bot');
    expect(sanitizeOrgImBotName('\u202eevil\u202c name')).toBe('evil name');
    expect(sanitizeOrgImBotName('a\u2028b')).toBe('a b');
  });

  it('caps the name at 64 UTF-16 units without splitting a surrogate pair', () => {
    expect(sanitizeOrgImBotName('x'.repeat(80))).toBe('x'.repeat(64));
    const emoji = sanitizeOrgImBotName('x'.repeat(63) + '\u{1F600}tail')!;
    expect(emoji).toBe('x'.repeat(63));
    expect(sanitizeOrgImBotName('\u{1F600}'.repeat(40))!.length).toBe(64);
  });

  it.each([null, undefined, 1, '', '   ', '\u0000\u0001'])('returns null for %j', (value) => {
    expect(sanitizeOrgImBotName(value)).toBeNull();
  });
});

describe('readOrgImStatus', () => {
  afterEach(() => {
    setOrgImLaneSource('wecom', null);
    setOrgImLaneSource('dingtalk', null);
  });

  it('reports a linked WeCom (organization) bot with its sanitized name', () => {
    expect(readOrgImStatus({ type: 'host-request', kind: 'org-im-status', provider: 'wecom' }, () => lane({
      binding: { state: 'confirmed', scopeName: ' Acme\n助手 ' },
    }))).toEqual({
      ok: true,
      provider: 'wecom',
      discoverUrl: 'https://feishu-hook-dev.cindy.com.cn/wecom/plugin/discover',
      enabled: true,
      linked: true,
      botName: 'Acme 助手',
    });
  });

  it.each([
    ['no binding', null],
    ['pending binding', { state: 'pending' as const, scopeName: 'Acme 助手' }],
    ['revoked binding', { state: 'revoked' as const, scopeName: 'Acme 助手' }],
  ])('reports an unlinked computer for %s without leaking the bot name', (_label, binding) => {
    expect(readOrgImStatus({ provider: 'wecom' }, () => lane({ binding }))).toEqual({
      ok: true,
      provider: 'wecom',
      discoverUrl: 'https://feishu-hook-dev.cindy.com.cn/wecom/plugin/discover',
      enabled: true,
      linked: false,
      botName: null,
    });
  });

  it('reports the switch independently of the binding when the WeCom (organization) switch is off', () => {
    expect(readOrgImStatus({ provider: 'wecom' }, () => lane({ enabled: false, binding: null }))).toMatchObject({
      ok: true, enabled: false, linked: false, botName: null,
    });
    expect(readOrgImStatus({ provider: 'wecom' }, () => lane({ enabled: false }))).toMatchObject({
      ok: true, enabled: false, linked: true, botName: 'Acme 助手',
    });
  });

  it('returns a null discover URL when no WeCom hook URL is configured', () => {
    expect(readOrgImStatus({ provider: 'wecom' }, () => lane({ url: '', enabled: false, binding: null }))).toEqual({
      ok: true, provider: 'wecom', discoverUrl: null, enabled: false, linked: false, botName: null,
    });
  });

  it('returns HOST_NOT_READY while hook-control is not initialized', () => {
    const readLane = vi.fn(() => null);
    expect(readOrgImStatus({ provider: 'wecom' }, readLane)).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(readLane).toHaveBeenCalledWith('wecom');
    expect(readOrgImStatus({ provider: 'wecom' }, readRegisteredOrgImLane)).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it.each([
    ['missing provider', {}],
    ['another provider', { provider: 'feishu' }],
    ['non-string provider', { provider: ['wecom'] }],
    ['null payload', null],
  ])('rejects %s with INVALID_REQUEST before reading hook-control', (_label, payload) => {
    const readLane = vi.fn(() => lane());
    expect(readOrgImStatus(payload, readLane)).toEqual({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(readLane).not.toHaveBeenCalled();
  });

  it('reads the DingTalk (organization) lane on its own, with the /dingtalk discover URL', () => {
    setOrgImLaneSource('wecom', () => lane());
    setOrgImLaneSource('dingtalk', () => lane({
      url: 'wss://feishu-hook.cindy.app/dingtalk',
      binding: { state: 'confirmed', scopeName: '钉钉助手' },
    }));
    expect(readOrgImStatus({ provider: 'dingtalk' }, readRegisteredOrgImLane)).toEqual({
      ok: true,
      provider: 'dingtalk',
      discoverUrl: 'https://feishu-hook.cindy.app/dingtalk/plugin/discover',
      enabled: true,
      linked: true,
      botName: '钉钉助手',
    });
    setOrgImLaneSource('dingtalk', null);
    expect(readOrgImStatus({ provider: 'dingtalk' }, readRegisteredOrgImLane)).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(readOrgImStatus({ provider: 'wecom' }, readRegisteredOrgImLane)).toMatchObject({ ok: true, provider: 'wecom' });
  });

  it('reads the lane registered by hook-control at request time', () => {
    let current: OrgImLaneSnapshot | null = null;
    setOrgImLaneSource('wecom', () => current);
    expect(readOrgImStatus({ provider: 'wecom' }, readRegisteredOrgImLane)).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
    current = lane();
    expect(readOrgImStatus({ provider: 'wecom' }, readRegisteredOrgImLane)).toMatchObject({ ok: true, linked: true });
    setOrgImLaneSource('wecom', null);
    expect(readRegisteredOrgImLane('wecom')).toBeNull();
  });
});

describe('openOrgImSettings', () => {
  const OFFICIAL = { level: 'cindy-official' };
  const approved = {
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'wecom' },
    namespace: null,
    trust: OFFICIAL,
  };

  function ports(overrides: Partial<OpenOrgImSettingsPorts> = {}) {
    return {
      getGhost: vi.fn((): OrgImRequestingGhost | null => approved),
      isOfficialTrust: vi.fn((trust: unknown) => trust === OFFICIAL),
      consumeUserGesture: vi.fn(() => true),
      open: vi.fn(),
      ...overrides,
    } satisfies OpenOrgImSettingsPorts;
  }

  it('opens the WeCom (organization) settings card after a click in the plugin page', () => {
    const p = ports();
    expect(openOrgImSettings('wecom', { kind: 'open-org-im-settings', provider: 'wecom' }, p)).toEqual({ ok: true });
    expect(p.getGhost).toHaveBeenCalledWith('wecom');
    expect(p.consumeUserGesture).toHaveBeenCalledWith('wecom');
    expect(p.open).toHaveBeenCalledWith('imBot.cindy.wecom', null);
  });

  it('asks the card to generate and copy a link code when the official WeCom plugin requests it', () => {
    const p = ports();
    expect(openOrgImSettings('wecom', { provider: 'wecom', intent: 'connect' }, p)).toEqual({ ok: true });
    expect(p.open).toHaveBeenCalledWith('imBot.cindy.wecom', 'wecom');
  });

  it('lets only the official DingTalk plugin ask the DingTalk (organization) card for a link code', () => {
    const dingtalk = { ...approved, manifest: { id: 'dingtalk' } };
    const p = ports({ getGhost: vi.fn(() => dingtalk) });
    expect(openOrgImSettings('dingtalk', { provider: 'dingtalk', intent: 'connect' }, p)).toEqual({ ok: true });
    expect(p.open).toHaveBeenCalledWith('imBot.cindy.dingtalk', 'dingtalk');
    const wecomAsking = ports();
    expect(openOrgImSettings('wecom', { provider: 'dingtalk', intent: 'connect' }, wecomAsking)).toEqual({ ok: true });
    expect(wecomAsking.open).toHaveBeenCalledWith('imBot.cindy.dingtalk', null);
  });

  it.each([
    ['another plugin', { ...approved, manifest: { id: 'not-wecom' } }],
    ['a namespaced copy', { ...approved, namespace: 'acme' }],
    ['a plugin without Cindy official trust', { ...approved, trust: { level: 'community' } }],
  ])('only opens the card, without generating a link code, for %s', (_label, ghost) => {
    const p = ports({ getGhost: vi.fn(() => ghost) });
    expect(openOrgImSettings('wecom', { provider: 'wecom', intent: 'connect' }, p)).toEqual({ ok: true });
    expect(p.open).toHaveBeenCalledWith('imBot.cindy.wecom', null);
  });

  it.each([{}, { provider: 'slack' }, null, { provider: 'wecom', intent: 'unlink' }])('rejects %j with INVALID_REQUEST without spending the click', (payload) => {
    const p = ports();
    expect(openOrgImSettings('wecom', payload, p)).toEqual({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(p.consumeUserGesture).not.toHaveBeenCalled();
    expect(p.open).not.toHaveBeenCalled();
  });

  it.each([
    ['missing plugin', null],
    ['disabled plugin', { ...approved, enabled: false }],
    ['legacy unapproved plugin', { ...approved, approval: { state: 'legacy-unapproved' } }],
    ['invalid approval', { ...approved, approval: { state: 'invalid' } }],
  ])('denies a %s', (_label, ghost) => {
    const p = ports({ getGhost: vi.fn(() => ghost) });
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(p.consumeUserGesture).not.toHaveBeenCalled();
    expect(p.open).not.toHaveBeenCalled();
  });

  it('denies a request without a fresh click in that plugin page and spends each click once', () => {
    let now = 1_000;
    const gestures = new GhostErrandSlot({ getGhost: () => ({ enabled: true } as InstalledGhost), now: () => now });
    const p = ports({ consumeUserGesture: vi.fn((id: string) => gestures.consumeUserGesture(id)) });
    const denied = { ok: false, errorCode: 'PERMISSION_DENIED' };
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual(denied);
    gestures.noteUserGesture('another-plugin');
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual(denied);
    gestures.noteUserGesture('wecom');
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual({ ok: true });
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual(denied);
    gestures.noteUserGesture('wecom');
    now += 3_001;
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual(denied);
    expect(p.open).toHaveBeenCalledTimes(1);
  });

  it('returns HOST_NOT_READY when the settings navigation cannot be dispatched', () => {
    const p = ports({ open: vi.fn(() => { throw new Error('Invalid settings target'); }) });
    expect(openOrgImSettings('wecom', { provider: 'wecom' }, p)).toEqual({ ok: false, errorCode: 'HOST_NOT_READY' });
  });
});
