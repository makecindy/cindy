import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HOOK_FEATURE_IM_OUTBOUND,
  HOOK_FEATURE_IM_OUTBOUND_V2,
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_PROVIDER_DISCORD,
  HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_PROVIDER_WECOM,
  HOOK_FEATURE_PROVIDER_DINGTALK,
  HOOK_FEATURE_SESSION_PICKER,
  TELEGRAM_UPLOAD_FEATURE,
  IM_OUTBOUND_TOOL_SEND_FILE,
  IM_OUTBOUND_TOOL_EDIT_MESSAGE,
  IM_OUTBOUND_TOOL_LIST_TARGETS,
  IM_OUTBOUND_TOOL_READ_MESSAGES,
  IM_OUTBOUND_TOOL_SEND_MESSAGE,
  IM_OUTBOUND_TOOL_SEND_POLL,
  makeProviderBindState,
  makeToolResponse,
  type HookMessage,
} from '@cindy/slack-hook-protocol';

import { createHookControlManager } from '../manager.js';
import type { SlackHookConfigState, SlackHookStore } from '../store.js';
import type { HookTransportOpts } from '../transport.js';

function memoryStore(init: Partial<SlackHookConfigState> = {}): SlackHookStore {
  let state: SlackHookConfigState = {
    enabled: false,
    telegramEnabled: false,
    xEnabled: false,
    feishuEnabled: false,
    discordEnabled: false,
    wecomEnabled: false,
    dingtalkEnabled: false,
    taptapEnabled: false,
    urlOverride: 'wss://slack.test',
    workspaces: {},
    bindingsCache: [],
    lifecycleAnnouncementOverride: null,
    telegramBindingCache: null,
    telegramDefaultWorkspace: null,
    xBindingCache: null,
    xDefaultWorkspace: null,
    feishuBindingCache: null,
    feishuBindingsCache: [],
    feishuDefaultWorkspace: null,
    discordBindingCache: null,
    discordDefaultWorkspace: null,
    wecomBindingCache: null,
    wecomDefaultWorkspace: null,
    dingtalkBindingCache: null,
    dingtalkDefaultWorkspace: null,
    taptapBindingCache: null,
    taptapDefaultWorkspace: null,
    ...init,
  };
  return {
    get: () => ({
      ...state,
      workspaces: { ...state.workspaces },
      bindingsCache: state.bindingsCache.map((e) => ({ ...e })),
      telegramBindingCache: state.telegramBindingCache ? { ...state.telegramBindingCache } : null,
      xBindingCache: state.xBindingCache ? { ...state.xBindingCache } : null,
      feishuBindingCache: state.feishuBindingCache ? { ...state.feishuBindingCache } : null,
      feishuBindingsCache: (state.feishuBindingsCache ?? []).map((e) => ({ ...e })),
      discordBindingCache: state.discordBindingCache ? { ...state.discordBindingCache } : null,
      wecomBindingCache: state.wecomBindingCache ? { ...state.wecomBindingCache } : null,
      dingtalkBindingCache: state.dingtalkBindingCache ? { ...state.dingtalkBindingCache } : null,
      taptapBindingCache: state.taptapBindingCache ? { ...state.taptapBindingCache } : null,
    }),
    effectiveUrl: () => state.urlOverride ?? 'wss://slack.test',
    setEnabled: (enabled) => { state = { ...state, enabled }; return state; },
    setProviderEnabled: (provider, enabled) => {
      const key =
        provider === 'telegram' ? 'telegramEnabled' :
        provider === 'x' ? 'xEnabled' :
        provider === 'feishu' ? 'feishuEnabled' :
        provider === 'discord' ? 'discordEnabled' :
        provider === 'wecom' ? 'wecomEnabled' :
        provider === 'dingtalk' ? 'dingtalkEnabled' :
        provider === 'taptap' ? 'taptapEnabled' : 'enabled';
      state = { ...state, [key]: enabled };
      return state;
    },
    anyProviderEnabled: () =>
      state.enabled || state.telegramEnabled || state.xEnabled || state.feishuEnabled || state.discordEnabled ||
      state.wecomEnabled || state.dingtalkEnabled || state.taptapEnabled,
    setWorkspaces: (workspaces) => { state = { ...state, workspaces }; return state; },
    applyProjectWorkspaces: (plan) => { state = { ...state, workspaces: plan.workspaces, retiredWorkspaces: plan.retired }; return state; },
    markProjectCatalogMigrated: () => { state = { ...state, projectCatalogMigrated: true }; return state; },
    setBindingsCache: (bindingsCache) => { state = { ...state, bindingsCache }; return state; },
    setLifecycleAnnouncementOverride: (lifecycleAnnouncementOverride) => { state = { ...state, lifecycleAnnouncementOverride }; return state; },
    setProviderBindingCache: (provider, cache) => {
      const key =
        provider === 'telegram' ? 'telegramBindingCache' :
        provider === 'x' ? 'xBindingCache' :
        provider === 'feishu' ? 'feishuBindingCache' :
        provider === 'wecom' ? 'wecomBindingCache' :
        provider === 'dingtalk' ? 'dingtalkBindingCache' :
        provider === 'taptap' ? 'taptapBindingCache' : 'discordBindingCache';
      state = { ...state, [key]: cache };
      return state;
    },
    setFeishuBindingsCache: (feishuBindingsCache) => {
      state = { ...state, feishuBindingsCache, feishuBindingCache: feishuBindingsCache[0] ?? null };
      return state;
    },
    setXCompanionBotId: (xCompanionBotId) => { state = { ...state, xCompanionBotId }; return state; },
    setCompanionBotId: (provider, botId) => {
      state = provider === 'x'
        ? { ...state, xCompanionBotId: botId }
        : { ...state, companionBotIds: { ...state.companionBotIds, [provider]: botId } };
      return state;
    },
    setProviderDefaultWorkspace: (provider, alias) => {
      const key =
        provider === 'x' ? 'xDefaultWorkspace' :
        provider === 'feishu' ? 'feishuDefaultWorkspace' :
        provider === 'discord' ? 'discordDefaultWorkspace' :
        provider === 'wecom' ? 'wecomDefaultWorkspace' :
        provider === 'dingtalk' ? 'dingtalkDefaultWorkspace' :
        provider === 'taptap' ? 'taptapDefaultWorkspace' : 'telegramDefaultWorkspace';
      state = { ...state, [key]: alias };
      return state;
    },
  };
}

describe('HookControlManager official IM outbound (im-outbound-v1)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
  });

  function setup(init: Partial<SlackHookConfigState>) {
    const byUrl = new Map<string, { opts: HookTransportOpts; frames: HookMessage[] }>();
    const manager = createHookControlManager({
      store: memoryStore(init),
      resolveTelegramDispatcher: async () => undefined,
      getTelegramUrl: () => 'wss://telegram.test',
      getXUrl: () => '',
      getFeishuUrl: () => 'wss://feishu.test',
      getDiscordUrl: () => 'wss://discord.test',
      getWecomUrl: () => 'wss://wecom.test',
      getDingtalkUrl: () => 'wss://dingtalk.test',
      getAuthToken: async () => 'token',
      refreshAuthToken: async () => true,
      deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Mac' }),
      agents: [],
      createTransport: (opts) => {
        const frames: HookMessage[] = [];
        byUrl.set(opts.url, { opts, frames });
        return {
          sendBinary: frame => {
            const replyTo = frame.toString('utf8', 4, 40);
            queueMicrotask(() => opts.onMessage(makeToolResponse({ replyTo, ok: true, result: {} }), () => true));
            return true;
          },
          send: (msg) => {
            frames.push(msg);
            return true;
          },
          dispose: vi.fn(),
        };
      },
      notifyStatus: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    cleanups.push(() => manager.dispose());
    manager.sync();
    return { manager, byUrl };
  }

  it.each([true, false])('negotiates Telegram file transfer and preserves legacy compatibility (%s)', async (enabled) => {
    const { manager, byUrl } = setup({ telegramEnabled: true });
    const tg = byUrl.get('wss://telegram.test')!;
    expect(tg.opts.buildHello().features).toContain(TELEGRAM_UPLOAD_FEATURE);
    tg.opts.onWelcome?.({ serverName: 'telegram', features: [
      HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_SESSION_PICKER,
      HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_IM_OUTBOUND, ...(enabled ? [TELEGRAM_UPLOAD_FEATURE] : []),
    ] });
    tg.opts.onStatus('connected', null);
    tg.opts.onMessage(
      makeProviderBindState({
        provider: 'telegram',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'tg-b1',
        principalId: '1001',
        principalName: 'Dash',
        scopeId: 'bot-1',
        scopeName: 'cindy_bot',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    const pending = manager.callOfficialImTool('telegram', IM_OUTBOUND_TOOL_SEND_FILE, {
      attachmentBytes: Buffer.from('test'), fileName: 'clip.mp4', checkUpload: vi.fn(),
    });
    await vi.waitFor(() => expect(tg.frames.some(f => f.type === 'tool.request')).toBe(true));
    const request = tg.frames.find(f => f.type === 'tool.request')!;
    expect(request.payload.args).toEqual({ fileName: 'clip.mp4',
      ...(enabled ? { telegramUploadId: expect.any(String) } : { dataBase64: 'dGVzdA==' }) });
    tg.opts.onMessage(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: {} }), () => true);
    expect((await pending).ok).toBe(true);
  });

  it.each(['feishu', 'discord'] as const)('negotiates chunked %s tool delivery and uses an upload reference', async provider => {
    const { manager, byUrl } = setup({ feishuEnabled: true, discordEnabled: true });
    const lane = byUrl.get('wss://' + provider + '.test')!;
    expect(lane.opts.buildHello().features).toContain('attachment-upload-v1');
    lane.opts.onWelcome?.({ serverName: provider, features: [
      HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS,
      provider === 'feishu' ? HOOK_FEATURE_PROVIDER_FEISHU : HOOK_FEATURE_PROVIDER_DISCORD,
      HOOK_FEATURE_IM_OUTBOUND, 'attachment-upload-v1',
    ] });
    lane.opts.onStatus('connected', null);
    expect(manager.getOfficialImAvailability()[provider].serverSupportsAttachmentUpload).toBe(true);
    lane.opts.onMessage(
      makeProviderBindState({
        provider,
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'binding-1',
        principalId: '1001',
        principalName: 'Test',
        scopeId: 'bot-1',
        scopeName: 'cindy_bot',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    const pending = manager.callOfficialImTool(provider, IM_OUTBOUND_TOOL_SEND_FILE, {
      attachmentBytes: Buffer.from('test'), fileName: 'clip.mp4', checkUpload: vi.fn(),
    });
    await vi.waitFor(() => expect(lane.frames.some(f => f.type === 'tool.request')).toBe(true));
    const request = lane.frames.find(f => f.type === 'tool.request')!;
    expect(request.payload.args).toEqual({ fileName: 'clip.mp4',
      attachmentUploadId: expect.any(String) });
    lane.opts.onMessage(makeToolResponse({ replyTo: request.payload.requestId, ok: true, result: {} }), () => true);
    expect((await pending).ok).toBe(true);
  });

  it.each([false, true])('limits Discord to the negotiated upload size (extended: %s)', extended => {
    const { manager, byUrl } = setup({ discordEnabled: true });
    const lane = byUrl.get('wss://discord.test')!;
    lane.opts.onWelcome?.({ serverName: 'discord', features: [
      HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_DISCORD,
      'attachment-upload-v1', ...(extended ? ['discord-upload-25m-v1'] : []),
    ] });
    lane.opts.onStatus('connected', null);
    expect(manager.getOfficialImAvailability().discord.attachmentMaxBytes)
      .toBe(extended ? 25 * 1024 ** 2 - 1 : 20 * 1024 ** 2);
  });

  it('announces im-outbound-v1 in hello, short-circuits old servers cleanly, and routes tool round-trips', async () => {
    const { manager, byUrl } = setup({
      telegramEnabled: true,
      feishuEnabled: true,
      discordEnabled: true,
    });

    const tg = byUrl.get('wss://telegram.test')!;
    const fsLane = byUrl.get('wss://feishu.test')!;
    const dc = byUrl.get('wss://discord.test')!;

    expect(tg.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND);
    expect(tg.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND_V2);
    expect(fsLane.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND);
    expect(fsLane.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND_V2);
    expect(dc.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND);
    expect(dc.opts.buildHello().features).toContain(HOOK_FEATURE_IM_OUTBOUND_V2);

    tg.opts.onWelcome?.({
      serverName: 'tg-old',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_SESSION_PICKER,
        HOOK_FEATURE_PROVIDER_TELEGRAM,
      ],
    });
    tg.opts.onStatus('connected', null);
    tg.opts.onMessage(
      makeProviderBindState({
        provider: 'telegram',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'tg-b1',
        principalId: '1001',
        principalName: 'Dash',
        scopeId: 'bot-1',
        scopeName: 'cindy_bot',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    expect(manager.getOfficialImAvailability().telegram).toMatchObject({
      connected: true,
      bound: true,
      serverSupportsOutbound: false,
      serverSupportsOutboundV2: false,
      serverSupportsAttachmentUpload: false,
    });
    const oldRes = await manager.callOfficialImTool('telegram', IM_OUTBOUND_TOOL_LIST_TARGETS);
    expect(oldRes.ok).toBe(false);
    expect(!oldRes.ok && oldRes.error.code).toBe('SERVER_TOO_OLD');
    expect(tg.frames.filter((f) => f.type === 'tool.request')).toHaveLength(0);

    fsLane.opts.onWelcome?.({
      serverName: 'feishu-new',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_FEISHU,
        HOOK_FEATURE_IM_OUTBOUND,
      ],
    });
    fsLane.opts.onStatus('connected', null);
    fsLane.opts.onMessage(
      makeProviderBindState({
        provider: 'feishu',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'fs-b1',
        principalId: 'ou_dash',
        principalName: 'Dash',
        scopeId: 'cli_1',
        scopeName: 'Cindy',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    expect(manager.getOfficialImAvailability().feishu.serverSupportsAttachmentUpload).toBe(false);
    expect(manager.getOfficialImAvailability().feishu.serverSupportsOutbound).toBe(true);
    expect(manager.getOfficialImAvailability().feishu.serverSupportsOutboundV2).toBe(false);

    const v2TooOld = await manager.callOfficialImTool('feishu', IM_OUTBOUND_TOOL_EDIT_MESSAGE, {
      bindingId: 'fs-b1',
      chatId: 'oc_1',
      messageId: 'om_1',
      text: 'updated',
    });
    expect(v2TooOld.ok).toBe(false);
    expect(!v2TooOld.ok && v2TooOld.error.code).toBe('SERVER_TOO_OLD');
    expect(fsLane.frames.filter((f) => f.type === 'tool.request')).toHaveLength(0);

    const pending = manager.callOfficialImTool('feishu', IM_OUTBOUND_TOOL_LIST_TARGETS, { query: '产品' });
    const reqFrame = fsLane.frames.find((f) => f.type === 'tool.request');
    expect(reqFrame && reqFrame.type === 'tool.request' ? reqFrame.payload.tool : null).toBe(IM_OUTBOUND_TOOL_LIST_TARGETS);
    if (reqFrame && reqFrame.type === 'tool.request') {
      fsLane.opts.onMessage(
        makeToolResponse({
          replyTo: reqFrame.payload.requestId,
          ok: true,
          result: { targets: [{ chatId: 'oc_1', kind: 'group', name: '产品群' }] },
        }),
        () => true,
      );
    }
    const okRes = await pending;
    expect(okRes).toEqual({
      ok: true,
      result: { targets: [{ chatId: 'oc_1', kind: 'group', name: '产品群' }] },
    });

    dc.opts.onWelcome?.({
      serverName: 'discord-new',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_DISCORD,
        HOOK_FEATURE_IM_OUTBOUND,
        HOOK_FEATURE_IM_OUTBOUND_V2,
      ],
    });
    dc.opts.onStatus('connected', null);
    dc.opts.onMessage(
      makeProviderBindState({
        provider: 'discord',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'dc-b1',
        principalId: '100001',
        principalName: 'Dash',
        scopeId: '999',
        scopeName: null,
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    expect(manager.getOfficialImAvailability().discord.serverSupportsAttachmentUpload).toBe(false);
    expect(manager.getOfficialImAvailability().discord.serverSupportsOutboundV2).toBe(true);
    const readP = manager.callOfficialImTool('discord', IM_OUTBOUND_TOOL_READ_MESSAGES, {
      bindingId: 'dc-b1',
      chatId: '100001',
      kind: 'dm',
      limit: 10,
    });
    const writeP = manager.callOfficialImTool('discord', IM_OUTBOUND_TOOL_SEND_MESSAGE, {
      chatId: '100001',
      kind: 'dm',
      text: 'hi',
    });
    const pollP = manager.callOfficialImTool('discord', IM_OUTBOUND_TOOL_SEND_POLL, {
      bindingId: 'dc-b1',
      chatId: '100001',
      kind: 'dm',
      question: 'Q?',
      options: ['A', 'B'],
    });
    dc.opts.onStatus('connecting', 'socket closed');

    const [readRes, writeRes, pollRes] = await Promise.all([readP, writeP, pollP]);
    expect(!readRes.ok && readRes.error.code).toBe('HOOK_NOT_CONNECTED');
    expect(!writeRes.ok && writeRes.error.code).toBe('DELIVERY_UNKNOWN');
    expect(!pollRes.ok && pollRes.error.code).toBe('DELIVERY_UNKNOWN');
  });

  it('never claims proactive outbound for the official WeCom lane, even if the server advertises it', async () => {
    const { manager, byUrl } = setup({ wecomEnabled: true });
    const wc = byUrl.get('wss://wecom.test')!;
    expect(wc.opts.buildHello().features).toEqual([
      HOOK_FEATURE_PROVIDER_BIND,
      HOOK_FEATURE_PROVIDER_PREFS,
      HOOK_FEATURE_PROVIDER_WECOM,
      'attachment-upload-v1',
    ]);
    wc.opts.onWelcome?.({
      serverName: 'feishu-hook-wecom',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_WECOM,
        'attachment-upload-v1',
        HOOK_FEATURE_IM_OUTBOUND,
        HOOK_FEATURE_IM_OUTBOUND_V2,
      ],
    });
    wc.opts.onStatus('connected', null);
    wc.opts.onMessage(
      makeProviderBindState({
        provider: 'wecom',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'wc-b1',
        principalId: 'member-1',
        principalName: 'Member One',
        scopeId: 'aib-bot-1',
        scopeName: 'Org Bot',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    expect(manager.getOfficialImAvailability().wecom).toMatchObject({
      provider: 'wecom',
      serverSupportsAttachmentUpload: true,
      attachmentMaxBytes: 50 * 1024 ** 2,
      enabled: true,
      connected: true,
      bound: true,
      serverSupportsOutbound: false,
      serverSupportsOutboundV2: false,
    });
    const res = await manager.callOfficialImTool('wecom', IM_OUTBOUND_TOOL_SEND_MESSAGE, {
      chatId: 'member-1',
      kind: 'dm',
      text: 'hi',
    });
    expect(!res.ok && res.error.code).toBe('UNSUPPORTED');
    expect(wc.frames.filter((f) => f.type === 'tool.request')).toHaveLength(0);
  });

  it('never claims proactive outbound for the official DingTalk lane, even if the server advertises it', async () => {
    const { manager, byUrl } = setup({ dingtalkEnabled: true });
    const dt = byUrl.get('wss://dingtalk.test')!;
    expect(dt.opts.buildHello().features).toEqual([
      HOOK_FEATURE_PROVIDER_BIND,
      HOOK_FEATURE_PROVIDER_PREFS,
      HOOK_FEATURE_PROVIDER_DINGTALK,
      'attachment-upload-v1',
    ]);
    dt.opts.onWelcome?.({
      serverName: 'feishu-hook-dingtalk',
      features: [
        HOOK_FEATURE_PROVIDER_BIND,
        HOOK_FEATURE_PROVIDER_PREFS,
        HOOK_FEATURE_PROVIDER_DINGTALK,
        'attachment-upload-v1',
        HOOK_FEATURE_IM_OUTBOUND,
        HOOK_FEATURE_IM_OUTBOUND_V2,
      ],
    });
    dt.opts.onStatus('connected', null);
    dt.opts.onMessage(
      makeProviderBindState({
        provider: 'dingtalk',
        replyTo: null,
        state: 'confirmed',
        attemptId: null,
        bindingId: 'dt-b1',
        principalId: 'staff-1',
        principalName: 'Staff One',
        scopeId: 'dingrobot1',
        scopeName: 'Org Robot',
        connectUrl: null,
        expiresAt: null,
        reason: null,
        remediationUrl: null,
        actions: ['revoke'],
      }),
      () => true,
    );
    expect(manager.getOfficialImAvailability().dingtalk).toMatchObject({
      provider: 'dingtalk',
      serverSupportsAttachmentUpload: true,
      attachmentMaxBytes: 20 * 1024 ** 2,
      enabled: true,
      connected: true,
      bound: true,
      serverSupportsOutbound: false,
      serverSupportsOutboundV2: false,
    });
    const res = await manager.callOfficialImTool('dingtalk', IM_OUTBOUND_TOOL_SEND_MESSAGE, {
      chatId: 'staff-1',
      kind: 'dm',
      text: 'hi',
    });
    expect(!res.ok && res.error.code).toBe('UNSUPPORTED');
    expect(dt.frames.filter((f) => f.type === 'tool.request')).toHaveLength(0);
  });
});
