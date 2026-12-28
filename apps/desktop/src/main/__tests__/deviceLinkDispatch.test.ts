vi.mock('../cindy-media/toolProcessMedia.js', () => ({ materializeToolProcessMedia: vi.fn(async value => value) }));
vi.mock('../device-link/providerShareAvailability.js', () => ({ prepareShareAvailability: vi.fn() }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clearControllerPlatforms, setControllerPlatform } from '../device-link/controllerPlatform.js';

vi.mock('../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => false }));
let remoteControlEnabled = true;
let revokedControllers: string[] = [];
vi.mock('../device-link/settings-store.desktop', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled, revokedControllers }),
}));
const diagnosticLog = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../logger', () => ({ createLogger: () => diagnosticLog }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  app: { getVersion: () => '1.0.0', getPath: () => '/tmp/cindy-dispatch-test' },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../device-link/providerShareDelegatedAccess.js', () => ({
  delegatedProviderShareGuestAccess: () => null,
  locallyProvenProviderShareDelegation: () => false,
  delegatedProviderShareLeases: () => [], invalidateProviderShareDelegation: vi.fn(),
}));
vi.mock('../task-migration/service', () => ({ requestTaskMigration: vi.fn() }));
vi.mock('../remote-desktop/iceConfig', () => ({
  loadDesktopIceServers: vi.fn(async () => []),
  loadDesktopVideoIceConfig: vi.fn(async () => ({ kind: 'stun' })),
}));
const fetchLocalMediaToOssMock = vi.hoisted(() => vi.fn());
vi.mock('../device-link/mediaFetch.desktop', () => ({ fetchLocalMediaToOss: fetchLocalMediaToOssMock }));
const transcribeRemoteVoiceInputMock = vi.hoisted(() => vi.fn());
vi.mock('../device-link/voiceTranscribe', () => ({ transcribeRemoteVoiceInput: transcribeRemoteVoiceInputMock }));
const adviseAndRecordVoiceInputDictionaryLearningMock = vi.hoisted(() => vi.fn());
vi.mock('../voice-input/index.js', () => ({
  adviseAndRecordVoiceInputDictionaryLearning: adviseAndRecordVoiceInputDictionaryLearningMock,
}));
const filePeerOverride = vi.hoisted(() => ({ request: null as null | ((...args: unknown[]) => Promise<unknown>) }));
vi.mock('../device-link/filePeer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../device-link/filePeer')>();
  return { ...actual, requestFilePeer: (...args: Parameters<typeof actual.requestFilePeer>) =>
    (filePeerOverride.request ? filePeerOverride.request(...args) : actual.requestFilePeer(...args)) as ReturnType<typeof actual.requestFilePeer> };
});

import {
  markRemoteSettingPersistedInsideHandler,
  runInvoke,
  setRemoteReviewInputGuard,
  setRemoteClaudeSubscriptionUsageReader,
  setRemoteXaiSubscriptionUsageReader,
  setRemoteWorkingDirGuard,
  setRemoteSettingsPersist,
  handleControllerOffline,
  __testing as dispatchTesting,
  type ActiveController,
} from '../device-link/dispatch.desktop';
import { __testing as registry, dispatchLocalInvoke } from '../device-link/invoke-registry';
import {
  deviceLinkInvokeControllerSupports,
  getDeviceLinkInvokeContext,
  isDeviceLinkInvoke,
} from '../device-link/invoke-context';
import * as subscriptions from '../device-link/subscriptions';
import { createDesktopOnlyConfirmationRequestId } from '../cindy-brain/desktopOnlyConfirmationProjection';
import { PLUGIN_OAUTH_CHANNEL } from '@cindy/device-link';
import { initializePluginOauthHost, invalidatePluginOauth, publishedPluginOauthIdentity } from '../plugin-oauth/runtime';
import { OauthBox } from '../plugin-oauth/box';
import { testOauthSigningKey } from '../plugin-oauth/__tests__/fixtures';
import { authenticateOauthController } from '../plugin-oauth/authentication';

beforeEach(() => {
  remoteControlEnabled = true;
  revokedControllers = [];
  registry.reset();
  dispatchTesting.reset();
  setRemoteWorkingDirGuard(null);
  setRemoteReviewInputGuard(null);
  setRemoteSettingsPersist(null);
  fetchLocalMediaToOssMock.mockReset();
  transcribeRemoteVoiceInputMock.mockReset();
  adviseAndRecordVoiceInputDictionaryLearningMock.mockReset();
});

describe('runInvoke 双层校验', () => {
  it('routes OAuth with the authenticated src and applies revocation before its private handler', async () => {
    initializePluginOauthHost({
      owner: () => 'member:g1', available: () => true,
      bind: async () => ({ ghostId: 'p', current: () => true }), run: () => true,
    }, () => ({deviceId:'cloud',membershipId:'member',realm:'global'}), testOauthSigningKey);
    try {
      const now=Date.now(), action={requestId:'card',actionId:'oauth_connect:x',expectedRevision:1};
      let last: unknown;
      const exchange=await authenticateOauthController({
        target:{...(await publishedPluginOauthIdentity())!,realm:'global',deviceId:'cloud',membershipId:'member',observedAtMs:now,expiresAtMs:now+60000},
        peer:'ctrl-a',action,ghostId:'p',assertCurrent:()=>{},trustIdentity:async()=>{},
        invoke:async raw=>{last=raw;const reply=await runInvoke('ctrl-a',{channel:PLUGIN_OAUTH_CHANNEL,args:[raw]});
          if(!reply.ok)throw Error('rejected');return reply.result;},
      });
      const started=await exchange({op:'start',...action,publicKey:new OauthBox().publicKey}) as {id:string};
      const id=started.id;expect(id).toBeTruthy();
      expect((await runInvoke('ctrl-b',{channel:PLUGIN_OAUTH_CHANNEL,args:[last]})).ok).toBe(false);
      expect((await runInvoke('ctrl-a',{channel:'device-link:plugin-oauth:v1',args:[{op:'capabilities'}]}))).toMatchObject({ok:false,error:{code:'CHANNEL_NOT_ALLOWED'}});
      revokedControllers = ['ctrl-a'];
      await expect(runInvoke('ctrl-a', { channel: PLUGIN_OAUTH_CHANNEL, args: [{ op: 'status', id }] })).resolves.toMatchObject({
        ok: false, error: { code: 'ACCESS_REVOKED' },
      });
      expect((await runInvoke('ctrl-b', { channel: PLUGIN_OAUTH_CHANNEL, args: [{ op: 'capabilities', src: 'ctrl-a' }] })).ok).toBe(false);
    } finally { invalidatePluginOauth(); }
  });
  it('开关关闭 → REMOTE_DISABLED', async () => {
    remoteControlEnabled = false;
    const r = await runInvoke('ctrl', { channel: 'maker:list-active', args: [] });
    expect(r).toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
  });

  it('非 allowlist channel → CHANNEL_NOT_ALLOWED', async () => {
    const r = await runInvoke('ctrl', { channel: 'shell:open-path', args: [] });
    expect(r).toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
  });

  it('已撤销访问权限的控制端 → ACCESS_REVOKED(早于 allowlist 判定)', async () => {
    revokedControllers = ['ctrl'];
    registry.register('maker:list-active', () => ['s']);
    const r = await runInvoke('ctrl', { channel: 'maker:list-active', args: [] });
    expect(r).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
  });

  it('黑名单只挡命中的控制端,其它控制端不受影响', async () => {
    revokedControllers = ['other-ctrl'];
    registry.register('maker:list-active', () => ['s']);
    const r = await runInvoke('ctrl', { channel: 'maker:list-active', args: [] });
    expect(r).toEqual({ ok: true, result: ['s'] });
  });

  it('allowlist channel:dispatch 到本机 handler 并回传 result', async () => {
    registry.register('maker:list-active', () => ['session-x']);
    const r = await runInvoke('ctrl', { channel: 'maker:list-active', args: [] });
    expect(r).toEqual({ ok: true, result: ['session-x'] });
  });

  it('Review 外部输入在 device-link handler 前整族拒绝', async () => {
    const handler = vi.fn(() => ({ accepted: true }));
    const channels = [
      'maker:send',
      'maker:steer',
      'maker:input:enqueue',
      'maker:input:steer',
      'maker:input:resume',
      'maker:input:update-content',
      'maker:input:clear-session',
    ];
    for (const channel of channels) registry.register(channel, handler);
    setRemoteReviewInputGuard((sessionId) => {
      if (sessionId === 'review-1') {
        throw new Error(
          '[UNSUPPORTED_CAPABILITY] Review tasks only accept the host-owned initial review prompt',
        );
      }
    });

    for (const channel of channels) {
      await expect(runInvoke('ctrl', { channel, args: ['review-1'] })).resolves.toMatchObject({
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: expect.stringContaining('[UNSUPPORTED_CAPABILITY]'),
        },
      });
    }
    expect(handler).not.toHaveBeenCalled();

    await expect(
      runInvoke('ctrl', { channel: 'maker:send', args: ['desktop-1', 'hello'] }),
    ).resolves.toEqual({ ok: true, result: { accepted: true } });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('远程 invoke 期间给本机 handler 暴露 device-link 上下文,结束后不泄漏', async () => {
    registry.register('maker:list-active', () => ({
      active: isDeviceLinkInvoke(),
      context: getDeviceLinkInvokeContext(),
    }));

    const r = await runInvoke('ctrl-a', { channel: 'maker:list-active', args: [] });

    expect(r).toEqual({
      ok: true,
      result: {
        active: true,
        context: { controllerDeviceId: 'ctrl-a', channel: 'maker:list-active' },
      },
    });
    expect(isDeviceLinkInvoke()).toBe(false);
  });

  it('能力查询只信任当前 device-link controller context,未知控制端 fail closed', async () => {
    subscriptions.subscribe(
      'ctrl-cap',
      ['sessions'],
      'Desktop',
      [CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1],
    );
    subscriptions.subscribe('ctrl-legacy', ['sessions'], 'Legacy');
    registry.register('maker:list-active', () => ({
      explicitProviderNull: deviceLinkInvokeControllerSupports(
        CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
      ),
    }));

    await expect(runInvoke('ctrl-cap', { channel: 'maker:list-active', args: [] })).resolves.toEqual({
      ok: true,
      result: { explicitProviderNull: true },
    });
    await expect(runInvoke('ctrl-legacy', { channel: 'maker:list-active', args: [] })).resolves.toEqual({
      ok: true,
      result: { explicitProviderNull: false },
    });
  });

  it('本机 handler 抛 throwIpcError → IPC_ERROR 透传 [CODE] message', async () => {
    registry.register('maker:send', () => {
      const e = new Error('[SESSION_RUNNING] busy');
      throw e;
    });
    const r = await runInvoke('ctrl', { channel: 'maker:send', args: [] });
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[SESSION_RUNNING] busy' },
    });
  });

  it('DB worker 队列打满时远程 listing 回 BACKPRESSURE', async () => {
    registry.register('local-db:sessions:list', () => {
      throw new Error('db worker RPC queue overloaded: op="rawAll" inFlight=128 queued=512');
    });
    const r = await runInvoke('ctrl', { channel: 'local-db:sessions:list', args: [1, 'all'] });
    expect(r).toMatchObject({
      ok: false,
      error: {
        code: 'BACKPRESSURE',
        message: expect.stringContaining('db worker RPC queue overloaded'),
      },
    });
  });

  it('handler 不存在(未注册)→ IPC_ERROR NOT_FOUND', async () => {
    const r = await runInvoke('ctrl', { channel: 'maker:create-session', args: [] });
    expect(r).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
    expect((r as { error: { message: string } }).error.message).toMatch(/NOT_FOUND/);
  });

  it('malformed payload → INTERNAL', async () => {
    const r = await runInvoke('ctrl', undefined);
    expect(r).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
  });

  it('create-session 的 workingDir 不在被控端已知集合 → CHANNEL_NOT_ALLOWED,不落到 handler', async () => {
    const handler = vi.fn(() => ({ session: { id: 's1' } }));
    registry.register('maker:create-session', handler as never);
    setRemoteWorkingDirGuard((dir) => dir === '/allowed/proj');

    const denied = await runInvoke('ctrl', {
      channel: 'maker:create-session',
      args: [{ workingDir: '/etc' }],
    });
    expect(denied).toMatchObject({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED' } });
    expect(handler).not.toHaveBeenCalled();

    const allowed = await runInvoke('ctrl', {
      channel: 'maker:create-session',
      args: [{ workingDir: '/allowed/proj' }],
    });
    expect(allowed).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('create-session 的网络目录探测超时 → 明确 IPC 错误,不落到 handler', async () => {
    const handler = vi.fn(() => ({ session: { id: 's-timeout' } }));
    registry.register('maker:create-session', handler as never);
    setRemoteWorkingDirGuard(async () => ({ allowed: false, reason: 'timeout' }));

    const result = await runInvoke('ctrl', {
      channel: 'maker:create-session',
      args: [{ workingDir: 'Z:\\offline-project' }],
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'IPC_ERROR',
        message: expect.stringContaining('[REMOTE_WORKDIR_UNAVAILABLE]'),
      },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('未注入 workingDir guard 时不阻断 create-session(生产未就绪态放行)', async () => {
    registry.register('maker:create-session', () => ({ session: { id: 's2' } }));
    const r = await runInvoke('ctrl', {
      channel: 'maker:create-session',
      args: [{ workingDir: '/whatever' }],
    });
    expect(r).toMatchObject({ ok: true });
  });

  it('open 远端队友时把守卫回退选中的目录传给 handler（线上 f1a33c3dc66c 会返回 not-found）', async () => {
    const handler = vi.fn(() => ({ ok: true }));
    registry.register(ORCA_REMOTE_WORKER_OPEN_CHANNEL, handler as never);
    const stat = vi.fn(async (dir: string) => {
      if (dir === '/work/Interview') return { isDirectory: () => true };
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    setRemoteWorkingDirGuard(createRemoteWorkingDirGuard({
      findSshHosts: vi.fn(async () => []),
      probeSshWorkingDirectory: vi.fn(),
    }, { stat, homeDir: '/Users/alice', pathApi: { sep: '/', resolve: (base: string, rest?: string) => rest ? `${base}/${rest}` : base } as never }));
    const result = await runInvoke('ctrl', {
      channel: ORCA_REMOTE_WORKER_OPEN_CHANNEL,
      args: [{ workingDir: '/work/Interview ' }],
    });
    expect(result).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workingDir: '/work/Interview' }));
  });
});

describe('runInvoke media:fetch 拦截(入方向媒体)', () => {
  it('device-link:media:fetch → 调 fetchLocalMediaToOss 并回 { ok, result },不落 ipcMain', async () => {
    fetchLocalMediaToOssMock.mockResolvedValue({ ossKey: 'k', mimeType: 'image/png', size: 10 });
    const r = await runInvoke('ctrl', {
      channel: 'device-link:media:fetch',
      args: [{ url: 'xdt-image://s/x.png' }],
    });
    expect(fetchLocalMediaToOssMock).toHaveBeenCalledWith({ url: 'xdt-image://s/x.png' });
    expect(r).toEqual({ ok: true, result: { ossKey: 'k', mimeType: 'image/png', size: 10 } });
  });

  it('解析/上传失败 → MEDIA_FETCH_FAILED', async () => {
    fetchLocalMediaToOssMock.mockRejectedValue(new Error('boom'));
    const r = await runInvoke('ctrl', { channel: 'device-link:media:fetch', args: [{ url: 'bad' }] });
    expect(r).toMatchObject({ ok: false, error: { code: 'MEDIA_FETCH_FAILED', message: 'boom' } });
  });

  it('已撤销控制端 media:fetch → ACCESS_REVOKED,不触发解析', async () => {
    revokedControllers = ['ctrl'];
    const r = await runInvoke('ctrl', { channel: 'device-link:media:fetch', args: [{ url: 'x' }] });
    expect(r).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(fetchLocalMediaToOssMock).not.toHaveBeenCalled();
  });

  it('开关关闭 → REMOTE_DISABLED,不触发解析', async () => {
    remoteControlEnabled = false;
    const r = await runInvoke('ctrl', { channel: 'device-link:media:fetch', args: [{ url: 'x' }] });
    expect(r).toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(fetchLocalMediaToOssMock).not.toHaveBeenCalled();
  });
});

describe('runInvoke voice:transcribe 拦截(手机语音输入)', () => {
  it('device-link:voice:transcribe → 调 transcribeRemoteVoiceInput 并回文本,不落 ipcMain', async () => {
    transcribeRemoteVoiceInputMock.mockResolvedValue({
      text: '移动端语音文本',
      provider: 'litellm-batch',
      model: 'elevenlabs/scribe_v2',
      audioBytes: 1024,
    });
    const req = { ossKey: 'cindy/device-link/u/voice.m4a', mimeType: 'audio/mp4' };
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:transcribe',
      args: [req],
    });
    expect(transcribeRemoteVoiceInputMock).toHaveBeenCalledWith(req);
    expect(r).toEqual({
      ok: true,
      result: {
        text: '移动端语音文本',
        provider: 'litellm-batch',
        model: 'elevenlabs/scribe_v2',
        audioBytes: 1024,
      },
    });
  });

  it('转写失败 → VOICE_TRANSCRIBE_FAILED', async () => {
    transcribeRemoteVoiceInputMock.mockRejectedValue(new Error('asr down'));
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:transcribe',
      args: [{ ossKey: 'k' }],
    });
    expect(r).toMatchObject({ ok: false, error: { code: 'VOICE_TRANSCRIBE_FAILED', message: 'asr down' } });
  });

  it('已撤销控制端 voice:transcribe → ACCESS_REVOKED,不触发转写', async () => {
    revokedControllers = ['ctrl'];
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:transcribe',
      args: [{ ossKey: 'k' }],
    });
    expect(r).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(transcribeRemoteVoiceInputMock).not.toHaveBeenCalled();
  });
});

describe('runInvoke voice:credential-sync 拦截(能力已下线,保留可读拒绝)', () => {
  it('device-link:voice:credential-sync → VOICE_CREDENTIAL_SYNC_REMOVED(不再穿透桌面 key)', async () => {
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:credential-sync',
      args: [],
    });
    expect(r).toMatchObject({
      ok: false,
      error: {
        code: 'VOICE_CREDENTIAL_SYNC_REMOVED',
        message: '手机语音输入已改用 Cindy 官方语音服务,请升级手机版。',
      },
    });
  });

  it('已撤销控制端 voice:credential-sync → ACCESS_REVOKED(早于能力下线拒绝)', async () => {
    revokedControllers = ['ctrl'];
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:credential-sync',
      args: [],
    });
    expect(r).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
  });
});

describe('runInvoke voice:dictionary-learning 拦截(手机语音词典学习回写)', () => {
  it('device-link:voice:dictionary-learning → 调桌面词典学习 advisor 并回写桌面词典', async () => {
    adviseAndRecordVoiceInputDictionaryLearningMock.mockResolvedValue({
      ok: true,
      actions: [{
        action: 'add_entry',
        term: 'XDMaker',
        aliases: ['xd maker'],
        type: 'product_name',
        confidence: 'high',
      }],
      elapsedMs: 42,
    });
    const req = {
      source: 'mobile',
      rawTranscriptText: 'xd maker',
      beforeText: 'XDMaker',
      afterText: 'XDMaker',
      context: {
        uiLanguage: 'zh-CN',
        sourceLanguage: 'zh-CN',
        selectionBefore: '配置',
        selectionAfter: '远程控制',
      },
    };

    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:dictionary-learning',
      args: [req],
    });

    expect(adviseAndRecordVoiceInputDictionaryLearningMock).toHaveBeenCalledWith(
      {
        source: 'in_app',
        rawTranscriptText: 'xd maker',
        beforeText: 'XDMaker',
        afterText: 'XDMaker',
        context: req.context,
      },
      {
        senderId: 'ctrl',
        sourceLabel: 'mobile',
      },
    );
    expect(r).toEqual({
      ok: true,
      result: {
        ok: true,
        actions: [{
          action: 'add_entry',
          term: 'XDMaker',
          aliases: ['xd maker'],
          type: 'product_name',
          confidence: 'high',
        }],
        elapsedMs: 42,
      },
    });
  });

  it('词典学习失败 → VOICE_DICTIONARY_LEARNING_FAILED', async () => {
    adviseAndRecordVoiceInputDictionaryLearningMock.mockRejectedValue(new Error('advisor down'));
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:dictionary-learning',
      args: [{ source: 'mobile', beforeText: 'a', afterText: 'b' }],
    });
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'VOICE_DICTIONARY_LEARNING_FAILED', message: 'advisor down' },
    });
  });

  it('已撤销控制端 voice:dictionary-learning → ACCESS_REVOKED,不触发词典学习', async () => {
    revokedControllers = ['ctrl'];
    const r = await runInvoke('ctrl', {
      channel: 'device-link:voice:dictionary-learning',
      args: [{ source: 'mobile', beforeText: 'a', afterText: 'b' }],
    });
    expect(r).toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(adviseAndRecordVoiceInputDictionaryLearningMock).not.toHaveBeenCalled();
  });
});

describe('dispatchLocalInvoke', () => {
  it('转发 args 给 handler 并 await 异步结果', async () => {
    const handler = vi.fn(async (_e: unknown, a: number, b: number) => a + b);
    registry.register('maker:set-model', handler as never);
    const result = await dispatchLocalInvoke('maker:set-model', [2, 3]);
    expect(result).toBe(5);
    expect(handler).toHaveBeenCalledWith(expect.anything(), 2, 3);
  });

  it('未注册 channel 抛 [NOT_FOUND]', async () => {
    await expect(dispatchLocalInvoke('nope:channel', [])).rejects.toThrowError(/\[NOT_FOUND\]/);
  });
});

import {
  wireInboundDispatch,
  setControllersChangedListener,
  setOrdinaryPeerLinkAcceptedListener,
  setRemoteInvokeBusyChangedListener,
  setSessionsSubscribedListener,
  setControllerDisplayName,
  setControllerFallbackDisplayName,
  purgeRevokedController,
  getActiveControllers,
  getUpdateRelaunchControllers,
  hasInFlightRemoteInvokes,
  dropAllControllers,
  disconnectController,
  setRemoteAgentHandler,
  setProviderGroupRemoteHandler,
  publishHostTaskActivity,
  pushSessionActivityToController,
  remoteInvokeEpoch,
} from '../device-link/dispatch.desktop';
import {
  applyControllerDisplayNameDirectorySnapshot,
  applyControllerDisplayNamePresence,
  createControllerDisplayNameFreshnessTracker,
} from '../device-link/controllerDisplayNameFreshness';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN, DB_RPC_CANCELLED } from '../localDb/client/DbTransport';
import { setRemoteBotSessionLookup } from '../device-link/remoteBotSessionBoundary';
import { hasBroadcastTapListener, tapWindowBroadcast } from '../device-link/broadcast-tap';
import {
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT,
  DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
  DeviceLinkClient,
  DeviceLinkError,
  PROTOCOL_VERSION,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  TASK_ACTIVITY_CAPABILITY, TASK_ACTIVITY_SNAPSHOT,
  SESSION_ACTIVITY_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_CHANNEL,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  parseTransportPayload,
  type Envelope,
} from '@cindy/device-link';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';
import { MAKER_PUSH } from '../maker-ipc/channels';
import { SESSION_INVOKE_REPLAY } from '@cindy/agent-net';
import { createGroupContinuityExecutor } from '../provider-group/continuityExecutor';
import { createRemoteWorkingDirGuard } from '../device-link/remote-workdir-guard';
import { deviceAccessGeneration, isControllerAccessAllowed, remoteControlAccessGeneration,
  syncRemoteControlAccessGeneration } from '../device-link/remoteControlAccess';

function makeFakeClient(initialStatus: 'stopped' | 'connecting' | 'online' = 'online') {
  let frameHandler: ((env: Envelope) => unknown | Promise<unknown>) | null = null;
  let status = initialStatus;
  let reliableSendQueueDepth = 0;
  let nextPushError: Error | null = null;
  const calls = {
    linkAccept: [] as Array<{ dst: string; requestId: string }>,
    closed: [] as Array<{ dst: string; reason: string }>,
    push: [] as Array<{ dst: string; channel: string; payload: unknown }>,
    invokeResult: [] as Array<{ dst: string; requestId: string; payload: unknown }>,
  };
  const client = {
    getStatus: () => status,
    onFrame: (cb: (env: Envelope) => unknown | Promise<unknown>) => {
      frameHandler = cb;
      return () => {};
    },
    onInboundPeerReleased: () => () => {},
    sendLinkAccept: (dst: string, requestId: string) => calls.linkAccept.push({ dst, requestId }),
    closeLink: (dst: string, reason: string) => calls.closed.push({ dst, reason }),
    sendPush: (dst: string, channel: string, payload: unknown) => {
      if (nextPushError) {
        const err = nextPushError;
        nextPushError = null;
        throw err;
      }
      calls.push.push({ dst, channel, payload });
    },
    sendInvokeResult: (dst: string, requestId: string, payload: unknown) =>
      calls.invokeResult.push({ dst, requestId, payload }),
    getReliableSendQueueDepth: () => reliableSendQueueDepth,
  };
  return {
    client: client as never,
    calls,
    setStatus: (nextStatus: 'stopped' | 'connecting' | 'online') => {
      status = nextStatus;
    },
    setReliableSendQueueDepth: (depth: number) => {
      reliableSendQueueDepth = depth;
    },
    failNextPush: (err: Error) => {
      nextPushError = err;
    },
    feed: (env: Envelope) => frameHandler?.(env),
  };
}

describe('被控端控制链路生命周期', () => {
  it.each(['user', 'toggle-off', 'shutdown'] as const)('passes the teardown intent to the Agent host: %s', reason => {
    const { client } = makeFakeClient();
    const abortAll = vi.fn();
    setRemoteAgentHandler({ handle: vi.fn(), abortAll });
    try {
      dropAllControllers(client, reason);
      expect(abortAll).toHaveBeenCalledExactlyOnceWith(reason === 'shutdown' ? 'app-quit' : 'navigation');
    } finally { setRemoteAgentHandler(null); }
  });

  beforeEach(() => {
    setControllersChangedListener(null);
  });

  it('link-open(开关开)→ 回 link-accept + 记录控制端名 + 激活 broadcast-tap', () => {
    remoteControlEnabled = true;
    const changes: number[] = [];
    setControllersChangedListener((cs) => changes.push(cs.length));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    const onAccepted = vi.fn(() => expect(calls.linkAccept).toHaveLength(1));
    setOrdinaryPeerLinkAcceptedListener(onAccepted);

    feed({ v: 1, kind: 'link-open', id: 'r1', src: 'ctrl-a', payload: { controllerName: 'MacBook', protocolVersion: 1, appVersion: '1.0.0' } });

    expect(calls.linkAccept).toHaveLength(1);
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith('ctrl-a');
    const ctrls = getActiveControllers();
    expect(ctrls).toEqual([{ deviceId: 'ctrl-a', name: 'MacBook' }]);
    expect(hasBroadcastTapListener()).toBe(true);
    expect(changes.at(-1)).toBe(1);

    dropAllControllers(client, 'user');
    expect(calls.closed).toEqual([{ dst: 'ctrl-a', reason: 'user' }]);
    expect(getActiveControllers()).toHaveLength(0);
    expect(hasBroadcastTapListener()).toBe(false);
  });

  it('worktree 项目复查在原目录消失、去空格目录存在时拒绝（r2 会用去空格目录通过复查）', async () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed({ v: 1, kind: 'link-open', id: 'open-owned', src: 'ctrl-owned', payload: { controllerName: 'Controller', protocolVersion: 1, appVersion: '1.0.0' } });
    const stat = vi.fn(async (dir: string) => {
      if (dir === '/valid/project' || dir === '/work/Interview') return { isDirectory: () => true };
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    setRemoteWorkingDirGuard(createRemoteWorkingDirGuard({
      findSshHosts: vi.fn(async () => []),
      probeSshWorkingDirectory: vi.fn(),
    }, { stat, homeDir: '/Users/alice', pathApi: { sep: '/', resolve: (base: string, rest?: string) => rest ? `${base}/${rest}` : base } as never }));
    const projectCheckPassed = vi.fn();
    registry.register(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, async () => {
      await getDeviceLinkInvokeContext()?.assertOwnedWorkerProject?.('/work/Interview ');
      projectCheckPassed();
      return { ok: true };
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'owned-worker-project',
      src: 'ctrl-owned',
      payload: { channel: ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, args: [{ action: 'open', workingDir: '/valid/project' }] },
    });
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(1));
    expect(calls.invokeResult[0]).toMatchObject({
      requestId: 'owned-worker-project',
      payload: {
        ok: false,
        error: { code: 'IPC_ERROR', message: expect.stringContaining('Worker project must be an allowed local directory') },
      },
    });
    expect(projectCheckPassed).not.toHaveBeenCalled();
  });

  it('只断开一台控制端时，其他控制端保持连接', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    for (const [src, controllerName] of [['ctrl-a', 'MacBook'], ['ctrl-b', 'iPad']] as const) {
      feed({ v: 1, kind: 'link-open', id: `open-${src}`, src, payload: { controllerName, protocolVersion: 1, appVersion: '1.0.0' } });
      feed(subFrame(src, SUB, ['session:s1'], controllerName));
    }
    expect(getActiveControllers().map(({ deviceId }) => deviceId)).toEqual(['ctrl-a', 'ctrl-b']);

    disconnectController(client, 'ctrl-a');

    expect(calls.closed).toEqual([{ dst: 'ctrl-a', reason: 'user' }]);
    expect(getActiveControllers()).toEqual([{ deviceId: 'ctrl-b', name: 'iPad' }]);
    expect(hasBroadcastTapListener()).toBe(true);
    dropAllControllers(client, 'user');
  });

  it('目录刷新在无 active link 时预存数据库名，并让活跃提示立即响应改名与清空', () => {
    remoteControlEnabled = true;
    const changes: ActiveController[][] = [];
    setControllersChangedListener((controllers) => changes.push(controllers));
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const freshness = createControllerDisplayNameFreshnessTracker();
    const applyDirectoryName = (name: string): void => {
      applyControllerDisplayNameDirectorySnapshot({
        devices: [{ deviceId: 'ctrl-a', name }],
        cachedNames: {},
        freshness,
        requestEpoch: freshness.epoch,
        normalizeName: (value) => value.trim() || null,
        setDisplayName: setControllerDisplayName,
        rememberName: vi.fn(),
        forgetName: vi.fn(),
      });
    };

    applyDirectoryName('MacBook-Pro-2');
    feed(subFrame('ctrl-a', SUB, ['session:s1'], 'Chriss-MacBook-Pro-2.local'));
    expect(getActiveControllers()).toEqual([
      { deviceId: 'ctrl-a', name: 'MacBook-Pro-2' },
    ]);

    applyDirectoryName('工作电脑');
    expect(getActiveControllers()).toEqual([{ deviceId: 'ctrl-a', name: '工作电脑' }]);
    expect(changes.at(-1)).toEqual([{ deviceId: 'ctrl-a', name: '工作电脑' }]);

    applyDirectoryName('');
    expect(getActiveControllers()).toEqual([
      { deviceId: 'ctrl-a', name: 'Chriss-MacBook-Pro-2.local' },
    ]);
    expect(changes.at(-1)).toEqual([
      { deviceId: 'ctrl-a', name: 'Chriss-MacBook-Pro-2.local' },
    ]);
  });

  it('数据库展示名为空或被清空时回退到控制端自报名，再缺失时回退到设备 ID 短码', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);

    setControllerDisplayName('ctrl-reported', '数据库名称');
    feed(subFrame('ctrl-reported', SUB, ['session:s1'], 'Host.local'));
    expect(getActiveControllers()).toContainEqual({
      deviceId: 'ctrl-reported',
      name: '数据库名称',
    });

    setControllerDisplayName('ctrl-reported', '   ');
    expect(getActiveControllers()).toContainEqual({
      deviceId: 'ctrl-reported',
      name: 'Host.local',
    });

    setControllerDisplayName('1234567890abcdef', '');
    feed(subFrame('1234567890abcdef', SUB, ['session:s2']));
    expect(getActiveControllers()).toContainEqual({
      deviceId: '1234567890abcdef',
      name: '12345678',
    });
  });

  it('没有历史 presence 时先显示自报名，设备目录补齐后立即切换到数据库展示名', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame('ctrl-late-directory', SUB, ['session:s1'], 'Host.local'));
    expect(getActiveControllers()).toEqual([
      { deviceId: 'ctrl-late-directory', name: 'Host.local' },
    ]);

    setControllerDisplayName('ctrl-late-directory', '数据库展示名');
    expect(getActiveControllers()).toEqual([
      { deviceId: 'ctrl-late-directory', name: '数据库展示名' },
    ]);
  });

  it('旧协议 presence 临时名不遮蔽同一链路后到的控制端自报名', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const deviceId = '1234567890abcdef';
    const freshness = createControllerDisplayNameFreshnessTracker();
    const rememberName = vi.fn();
    const forgetName = vi.fn();

    feed(subFrame(deviceId, SUB, ['session:s1']));
    expect(getActiveControllers()).toEqual([{ deviceId, name: '12345678' }]);

    applyControllerDisplayNamePresence({
      deviceId,
      name: 'Old-Host.local',
      freshness,
      normalizeName: (name) => name.trim() || null,
      setDisplayName: setControllerDisplayName,
      setFallbackDisplayName: setControllerFallbackDisplayName,
      rememberName,
      forgetName,
    });
    expect(getActiveControllers()).toEqual([{ deviceId, name: 'Old-Host.local' }]);
    expect(freshness.epoch).toBe(0);
    expect(rememberName).not.toHaveBeenCalled();
    expect(forgetName).not.toHaveBeenCalled();

    setControllerDisplayName(deviceId, '');
    expect(getActiveControllers()).toEqual([{ deviceId, name: '12345678' }]);

    feed(subFrame(deviceId, SUB, ['session:s2'], 'New-Host.local'));
    expect(getActiveControllers()).toEqual([{ deviceId, name: 'New-Host.local' }]);

    applyControllerDisplayNamePresence({
      deviceId,
      name: 'Older-Host.local',
      freshness,
      normalizeName: (name) => name.trim() || null,
      setDisplayName: setControllerDisplayName,
      setFallbackDisplayName: setControllerFallbackDisplayName,
      rememberName,
      forgetName,
    });
    expect(getActiveControllers()).toEqual([{ deviceId, name: 'New-Host.local' }]);

    setControllerDisplayName(deviceId, '');
    expect(getActiveControllers()).toEqual([{ deviceId, name: 'New-Host.local' }]);
  });

  it.each([
    ['显式断链', (feed: (env: Envelope) => unknown, deviceId: string) => feed({
      v: 1,
      kind: 'link-close',
      src: deviceId,
      payload: { reason: 'user' },
    })],
    ['presence 离线', (_feed: (env: Envelope) => unknown, deviceId: string) => {
      handleControllerOffline(deviceId);
    }],
    ['撤销访问', (_feed: (env: Envelope) => unknown, deviceId: string) => {
      purgeRevokedController(deviceId);
    }],
  ] as const)('%s 会清掉旧链路自报名，新链路缺名时回退设备 ID 短码', (_label, close) => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const deviceId = '1234567890abcdef';

    setControllerDisplayName(deviceId, '数据库展示名');
    feed(subFrame(deviceId, SUB, ['session:s1'], 'Old-Host.local'));
    setControllerDisplayName(deviceId, '');
    expect(getActiveControllers()).toEqual([{ deviceId, name: 'Old-Host.local' }]);

    close(feed, deviceId);
    feed(subFrame(deviceId, SUB, ['session:s2']));
    expect(getActiveControllers()).toEqual([{ deviceId, name: '12345678' }]);
  });

  it.each([
    ['topics 为空', []],
    ['topics 全被过滤', ['*', 'invalid-topic']],
  ] as const)('%s 的 subscribe 自报名也会在整体断开时清理', (_label, topics) => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const deviceId = '1234567890abcdef';

    feed(subFrame(deviceId, SUB, [...topics], 'Old-Host.local'));
    expect(getActiveControllers()).toEqual([]);

    dropAllControllers(client, 'user');
    expect(calls.closed).toContainEqual({ dst: deviceId, reason: 'user' });

    feed(subFrame(deviceId, SUB, ['session:s1']));
    expect(getActiveControllers()).toEqual([{ deviceId, name: '12345678' }]);
  });

  it.each(['disabled', 'revoked'] as const)('link-open(%s)→ 不 accept、不触发订阅恢复', (reason) => {
    remoteControlEnabled = reason !== 'disabled';
    if (reason === 'revoked') revokedControllers = ['ctrl-b'];
    const onAccepted = vi.fn();
    setOrdinaryPeerLinkAcceptedListener(onAccepted);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed({ v: 1, kind: 'link-open', id: 'r2', src: 'ctrl-b', payload: { controllerName: 'X', protocolVersion: 1, appVersion: '1' } });
    expect(calls.linkAccept).toHaveLength(0);
    expect(getActiveControllers()).toHaveLength(0);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('link-accept 发送失败时不提交幽灵控制端订阅', async () => {
    remoteControlEnabled = true;
    const onAccepted = vi.fn();
    setOrdinaryPeerLinkAcceptedListener(onAccepted);
    const { client, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendLinkAccept: (dst: string, requestId: string) => void;
    };
    mutableClient.sendLinkAccept = () => {
      throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
    };
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'link-open',
      id: 'r-accept-backpressure',
      src: 'ctrl-accept-backpressure',
      payload: {
        controllerName: 'Blocked',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(getActiveControllers()).toEqual([]);
    expect(hasBroadcastTapListener()).toBe(false);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('弱网下 link-close 写 socket 失败也会完成本地 dropAll 清理', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      closeLink: (dst: string, reason: string) => void;
    };
    wireInboundDispatch(client);
    feed({
      v: 1,
      kind: 'link-open',
      id: 'r-drop-backpressure',
      src: 'ctrl-drop',
      payload: {
        controllerName: 'Drop',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    mutableClient.closeLink = () => {
      throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
    };

    expect(() => dropAllControllers(client, 'user')).not.toThrow();
    expect(getActiveControllers()).toEqual([]);
    expect(hasBroadcastTapListener()).toBe(false);
  });

  it('显式 dropAll 清理断线期间已排队的 push', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-drop-queue', SUB, ['session:s1']));
    handleControllerOffline('ctrl-drop-queue');
    tapWindowBroadcast('local-db:messages:created', {
      sessionId: 's1',
      id: 'm-stale',
    });
    expect(dispatchTesting.queuedPushesFor('ctrl-drop-queue')).toHaveLength(1);

    dropAllControllers(client, 'toggle-off');

    expect(dispatchTesting.queuedPushesFor('ctrl-drop-queue')).toEqual([]);
    expect(hasBroadcastTapListener()).toBe(false);
  });

  it('gives every own computer the provider switches as they are, with merged connections behind their pool', async () => {
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    registry.register('maker:provider:list', () => ({
      providers: [
        { id: 'anthropic', name: 'Anthropic', agents: [], models: {}, remoteInvocationEnabled: false },
        { id: 'openai', name: 'OpenAI', agents: [], models: {}, remoteInvocationEnabled: false },
        { id: 'old-openai', name: 'Old OpenAI', agents: [], models: {}, remoteInvocationEnabled: true, subscriptionPoolAlias: true },
      ],
    }));
    for (const src of ['ctrl-own-a', 'ctrl-own-b']) {
      feed({ v: 1, kind: 'link-open', id: `open-${src}`, src, payload: { controllerName: src, protocolVersion: 1, appVersion: '2.0.0' } });
      const listed = await runInvoke(src, { channel: 'maker:provider:list', args: [] }) as { result: { providers: Record<string, unknown>[] } };
      expect(listed.result.providers).toEqual([
        expect.objectContaining({ id: 'anthropic', remoteInvocationEnabled: false }),
        expect.objectContaining({ id: 'openai', remoteInvocationEnabled: false }),
        expect.objectContaining({ id: 'old-openai', subscriptionPoolAlias: true }),
      ]);
    }
  });

  it('link-open capability controls whether provider projection includes new logo kinds', async () => {
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    registry.register('maker:provider:list', () => ({
      providers: [{
        id: 'renamed-vercel',
        name: 'Team gateway',
        routing: { codex: { upstream: 'https://ai-gateway.vercel.sh/v1' } },
      }],
    }));

    feed({
      v: 1,
      kind: 'link-open',
      id: 'r-cap',
      src: 'ctrl-cap',
      payload: {
        controllerName: 'Current mobile',
        protocolVersion: 1,
        appVersion: '2.0.0',
        capabilities: ['provider-logo-kinds-v2'],
      },
    });
    feed({
      v: 1,
      kind: 'link-open',
      id: 'r-legacy',
      src: 'ctrl-legacy',
      payload: {
        controllerName: 'Legacy mobile',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });

    const current = await runInvoke('ctrl-cap', { channel: 'maker:provider:list', args: [] });
    const legacy = await runInvoke('ctrl-legacy', { channel: 'maker:provider:list', args: [] });
    expect(current).toMatchObject({
      ok: true,
      result: { providers: [{ logoKind: 'vercel', routing: { codex: {} } }] },
    });
    expect(legacy).toMatchObject({
      ok: true,
      result: { providers: [{ routing: { codex: {} } }] },
    });
    expect((legacy as { result: { providers: Record<string, unknown>[] } }).result.providers[0])
      .not.toHaveProperty('logoKind');
  });

  it.each(['xd', 'cindy'] as const)('preserves the host Cindy AI identity: %s', async (logoKind) => {
    registry.register('maker:provider:list', () => ({ providers: [{ id: 'xd', name: 'Cindy AI', logoKind, routing: {} }] }));
    const result = await runInvoke('ctrl-list-only', { channel: 'maker:provider:list', args: [{ capabilities: ['provider-logo-kinds-v2'] }] });
    expect(result).toMatchObject({ ok: true, result: { providers: [{ id: 'xd', logoKind }] } });
  });

  it('listing-only invoke can negotiate new logo kinds without link-open', async () => {
    registry.register('maker:provider:list', () => ({
      providers: [{
        id: 'renamed-vercel',
        name: 'Team gateway',
        routing: { codex: { upstream: 'https://ai-gateway.vercel.sh/v1' } },
      }],
    }));

    const current = await runInvoke('ctrl-list-only', {
      channel: 'maker:provider:list',
      args: [{ capabilities: ['provider-logo-kinds-v2'] }],
    });
    expect(current).toMatchObject({
      ok: true,
      result: { providers: [{ logoKind: 'vercel', routing: { codex: {} } }] },
    });
  });

  it('malformed link-open capabilities fail closed without blocking link acceptance', async () => {
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed({
      v: 1,
      kind: 'link-open',
      id: 'r-malformed-cap',
      src: 'ctrl-malformed-cap',
      payload: {
        controllerName: 'Mixed client',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: { invalid: true } as never,
      },
    });

    expect(calls.linkAccept).toContainEqual({
      dst: 'ctrl-malformed-cap',
      requestId: 'r-malformed-cap',
    });
    expect(dispatchTesting.controllerSupports(
      'ctrl-malformed-cap',
      'provider-logo-kinds-v2',
    )).toBe(false);
  });

  it('keeps the invoke memory marker across a disconnect and changes it once the memory is cleared', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-epoch', SUB, ['session:s1'], 'E'));
    const before = remoteInvokeEpoch('ctrl-epoch');
    handleControllerOffline('ctrl-epoch');
    expect(remoteInvokeEpoch('ctrl-epoch')).toBe(before);
    feed({ v: 1, kind: 'link-close', src: 'ctrl-epoch', payload: { reason: 'user' } });
    const afterClose = remoteInvokeEpoch('ctrl-epoch');
    expect(afterClose).not.toBe(before);
    dropAllControllers(client, 'toggle-off');
    expect(remoteInvokeEpoch('ctrl-epoch')).not.toBe(afterClose);
  });

  it('responds to a replay after cache eviction without running the accepted write again', async () => {
    remoteControlEnabled = true;
    const handler = vi.fn(() => ({ accepted: true }));
    registry.register('maker:send', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const observedClient = client as { sendInvokeResult: (...args: [string, string, unknown]) => void };
    const send = observedClient.sendInvokeResult;
    let onResult: () => void;
    observedClient.sendInvokeResult = (...args) => { send(...args); onResult(); };
    const request = (frame: Envelope) => new Promise<void>((resolve) => { onResult = resolve; feed(frame); });
    const payload = { channel: 'maker:send', args: ['s1', 'hello'] };
    const original: Envelope = { v: 1, kind: 'invoke', id: 'original', src: 'ctrl-a', payload };
    await request(original);
    const resume = { ...original, payload: { ...payload, [SESSION_INVOKE_REPLAY]: true } };
    await request(resume);
    expect(handler).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 128; index++) {
      await request({ ...original, src: 'ctrl-b', id: 'other-' + index });
    }
    await request(resume);
    expect(calls.invokeResult.at(-1)).toMatchObject({
      requestId: 'original', payload: { ok: false, error: { code: 'INVOKE_TIMEOUT' } },
    });
    expect(handler).toHaveBeenCalledTimes(129);
  });

  it('link-close clears remembered routing and queued pushes', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-c', SUB, ['session:s1'], 'C'));
    handleControllerOffline('ctrl-c');
    tapWindowBroadcast('local-db:messages:created', {
      sessionId: 's1',
      id: 'm-before-close',
    });
    expect(dispatchTesting.queuedPushesFor('ctrl-c')).toHaveLength(1);

    feed({ v: 1, kind: 'link-close', src: 'ctrl-c', payload: { reason: 'user' } });
    tapWindowBroadcast('local-db:messages:created', {
      sessionId: 's1',
      id: 'm-after-close',
    });

    expect(getActiveControllers()).toHaveLength(0);
    expect(dispatchTesting.queuedPushesFor('ctrl-c')).toEqual([]);
    expect(hasBroadcastTapListener()).toBe(false);
  });

  it('非订阅 remote invoke 在结果发送前持有更新 busy lease', async () => {
    remoteControlEnabled = true;
    let resolveInvoke: ((value: string[]) => void) | undefined;
    registry.register(
      'maker:list-active',
      () =>
        new Promise<string[]>((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    const busyChanges: boolean[] = [];
    setRemoteInvokeBusyChangedListener((busy) => busyChanges.push(busy));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-1',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    });

    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(true));
    expect(busyChanges).toEqual([true]);
    resolveInvoke?.(['s1']);
    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(false));
    expect(busyChanges).toEqual([true, false]);
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-1',
      payload: { ok: true, result: ['s1'] },
    });
  });

  it('同一控制端重复 invoke 复用在途/已完成结果，不重复执行副作用', async () => {
    remoteControlEnabled = true;
    let resolveInvoke: ((value: string[]) => void) | undefined;
    const handler = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const duplicate: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-duplicate',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    };

    feed(duplicate);
    feed(duplicate);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    resolveInvoke?.(['s1']);
    await vi.waitFor(() => expect(
      calls.invokeResult.filter((call) => call.requestId === 'invoke-duplicate'),
    ).toHaveLength(2));

    feed(duplicate);
    await vi.waitFor(() => expect(
      calls.invokeResult.filter((call) => call.requestId === 'invoke-duplicate'),
    ).toHaveLength(3));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(calls.invokeResult.filter((call) => call.requestId === 'invoke-duplicate')).toEqual([
      { dst: 'ctrl-a', requestId: 'invoke-duplicate', payload: { ok: true, result: ['s1'] } },
      { dst: 'ctrl-a', requestId: 'invoke-duplicate', payload: { ok: true, result: ['s1'] } },
      { dst: 'ctrl-a', requestId: 'invoke-duplicate', payload: { ok: true, result: ['s1'] } },
    ]);
  });

  it('invoke-result 本地发送背压时进入有界 outbox，恢复后原结果补发且不重复执行', async () => {
    remoteControlEnabled = true;
    const handler = vi.fn(() => ['s1']);
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendInvokeResult: (dst: string, requestId: string, payload: unknown) => void;
    };
    const sendInvokeResult = mutableClient.sendInvokeResult;
    let blocked = true;
    mutableClient.sendInvokeResult = (dst, requestId, payload) => {
      if (blocked) throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      sendInvokeResult(dst, requestId, payload);
    };
    wireInboundDispatch(client);
    const invoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-outbox',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    };

    feed(invoke);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(calls.invokeResult).toEqual([]);
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(1);

    feed({
      ...invoke,
      payload: { channel: 'maker:list-active', args: ['reused-with-different-payload'] },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(1);

    handleControllerOffline('ctrl-a');
    blocked = false;
    dispatchTesting.flushRemoteInvokeResultOutbox();

    expect(calls.invokeResult).toEqual([
      { dst: 'ctrl-a', requestId: 'invoke-outbox', payload: { ok: true, result: ['s1'] } },
    ]);
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(0);

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(2));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('outbox 补发降级裁剪时保留原始锚点参数', async () => {
    remoteControlEnabled = true;
    const largeField = 'x'.repeat(1024 * 1024);
    registry.register('local-db:messages:around-client-id', () => [
      { id: 'm-anchor', clientId: 'anchor', role: 'user', content: 'anchor', largeField },
      { id: 'm-middle', clientId: 'middle', role: 'assistant', content: 'middle', largeField },
      { id: 'm-tail', clientId: 'tail', role: 'assistant', content: 'tail', largeField },
    ]);
    const { client, calls, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendInvokeResult: (dst: string, requestId: string, payload: unknown) => void;
    };
    const sendInvokeResult = mutableClient.sendInvokeResult;
    let firstAttempt = true;
    mutableClient.sendInvokeResult = (dst, requestId, payload) => {
      if (firstAttempt) {
        firstAttempt = false;
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      }
      if (JSON.stringify(payload).length > 2 * 1024 * 1024) {
        throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'legacy frame too large');
      }
      sendInvokeResult(dst, requestId, payload);
    };
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-anchor-outbox',
      src: 'ctrl-a',
      payload: {
        channel: 'local-db:messages:around-client-id',
        args: ['s1', 'anchor', { radius: 20 }],
      },
    });
    await vi.waitFor(() => expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(1));

    dispatchTesting.flushRemoteInvokeResultOutbox();

    expect(calls.invokeResult).toHaveLength(1);
    const payload = calls.invokeResult[0]?.payload as {
      ok: true;
      result: Array<{ clientId?: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.result.some((message) => message.clientId === 'anchor')).toBe(true);
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(0);
  });

  it('同一控制端相同 listing 并发只执行一次并把结果复用到各 requestId', async () => {
    remoteControlEnabled = true;
    let resolveList: ((value: unknown[]) => void) | undefined;
    const handler = vi.fn(() => new Promise<unknown[]>((resolve) => {
      resolveList = resolve;
    }));
    registry.register('local-db:sessions:list', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const payload = {
      channel: 'local-db:sessions:list',
      args: [20, 'all', { includePinned: true }],
    };
    feed({
      v: 1,
      kind: 'invoke',
      id: 'list-1',
      src: 'ctrl-a',
      payload,
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'list-2',
      src: 'ctrl-a',
      payload,
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    resolveList?.([{ id: 's1' }]);
    await vi.waitFor(() => {
      expect(calls.invokeResult.filter(
        (call) => call.requestId === 'list-1' || call.requestId === 'list-2',
      )).toHaveLength(2);
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(calls.invokeResult).toEqual(expect.arrayContaining([
      expect.objectContaining({
        requestId: 'list-1',
        payload: { ok: true, result: [{ id: 's1' }] },
      }),
      expect.objectContaining({
        requestId: 'list-2',
        payload: { ok: true, result: [{ id: 's1' }] },
      }),
    ]));
  });

  it('listing 合并 waiter 仍计入 per-controller 准入上限', async () => {
    remoteControlEnabled = true;
    let resolveList: ((value: unknown[]) => void) | undefined;
    const handler = vi.fn(() => new Promise<unknown[]>((resolve) => {
      resolveList = resolve;
    }));
    registry.register('local-db:sessions:list', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const payload = { channel: 'local-db:sessions:list', args: [20, 'all'] };
    const limit = dispatchTesting.remoteInvokeInFlightPerControllerLimit;
    for (let index = 0; index < limit + 1; index += 1) {
      feed({
        v: 1,
        kind: 'invoke',
        id: `list-admit-${index}`,
        src: 'ctrl-a',
        payload,
      });
    }
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: `list-admit-${limit}`,
      payload: {
        ok: false,
        error: {
          code: 'BACKPRESSURE',
          message: 'remote invoke execution queue is full',
        },
      },
    }));
    expect(diagnosticLog.debug).toHaveBeenCalledWith('remote invoke admission busy', expect.objectContaining({
      executing: limit, pendingResults: 0, controllerAtLimit: true, globalAtLimit: false,
      channels: { 'local-db:sessions:list': limit },
    }));
    resolveList?.([{ id: 's1' }]);
    await vi.waitFor(() => {
      expect(calls.invokeResult.filter((call) => call.payload && (call.payload as { ok?: boolean }).ok === true))
        .toHaveLength(limit);
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('满执行队列下（per-controller 16 与 global 64），加入已有 listing 单飞不再误拒 BACKPRESSURE 且严格按 src 隔离', async () => {
    remoteControlEnabled = true;
    const activeReleases: Array<() => void> = [];
    const capReleases: Array<() => void> = [];
    const listActive = vi.fn(() => new Promise<string[]>((resolve) => {
      activeReleases.push(() => resolve([]));
    }));
    const getCaps = vi.fn((_event: unknown, agent: unknown) => new Promise<{ agent: string }>((resolve) => {
      capReleases.push(() => resolve({ agent: String(agent) }));
    }));
    registry.register('maker:list-active', listActive);
    registry.register('maker:get-capabilities', getCaps);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    const perCtrl = dispatchTesting.remoteInvokeInFlightPerControllerLimit;
    const globalLimit = dispatchTesting.remoteInvokeInFlightLimit;
    const controllersToFill = Math.floor(globalLimit / perCtrl);

    feed({
      v: 1, kind: 'invoke', id: 'ctrl0-cap-leader', src: 'ctrl-0',
      payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
    });
    for (let i = 1; i < perCtrl; i += 1) {
      feed({
        v: 1, kind: 'invoke', id: `ctrl0-active-${i}`, src: 'ctrl-0',
        payload: { channel: 'maker:list-active', args: [] },
      });
    }
    for (let c = 1; c < controllersToFill; c += 1) {
      for (let i = 0; i < perCtrl; i += 1) {
        feed({
          v: 1, kind: 'invoke', id: `ctrl${c}-active-${i}`, src: `ctrl-${c}`,
          payload: { channel: 'maker:list-active', args: [] },
        });
      }
    }
    await vi.waitFor(() => {
      expect(getCaps).toHaveBeenCalledTimes(1);
      expect(listActive).toHaveBeenCalledTimes(globalLimit - 1);
    });

    feed({
      v: 1, kind: 'invoke', id: 'ctrl0-cap-join-1', src: 'ctrl-0',
      payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
    });
    feed({
      v: 1, kind: 'invoke', id: 'ctrl0-cap-other-arg', src: 'ctrl-0',
      payload: { channel: 'maker:get-capabilities', args: ['codex'] },
    });
    feed({
      v: 1, kind: 'invoke', id: 'ctrl-other-cap', src: 'ctrl-other',
      payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
    });

    const busy = { ok: false, error: { code: 'BACKPRESSURE', message: 'remote invoke execution queue is full' } };
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-0', requestId: 'ctrl0-cap-other-arg', payload: busy });
      expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-other', requestId: 'ctrl-other-cap', payload: busy });
    });
    expect(calls.invokeResult.find((call) => call.requestId === 'ctrl0-cap-join-1')).toBeUndefined();
    expect(getCaps).toHaveBeenCalledTimes(1);

    capReleases.forEach((release) => release());
    activeReleases.forEach((release) => release());
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({
        dst: 'ctrl-0',
        requestId: 'ctrl0-cap-leader',
        payload: { ok: true, result: expect.objectContaining({ agent: 'claude-code' }) },
      });
      expect(calls.invokeResult).toContainEqual({
        dst: 'ctrl-0',
        requestId: 'ctrl0-cap-join-1',
        payload: { ok: true, result: expect.objectContaining({ agent: 'claude-code' }) },
      });
    });
    expect(getCaps).toHaveBeenCalledTimes(1);
  });

  it('合并 waiter 受 per-controller 与 global 防 DoS 上限约束，且不挤占其它控制端的执行槽位', async () => {
    remoteControlEnabled = true;
    const capReleases: Array<() => void> = [];
    const providerReleases: Array<() => void> = [];
    registry.register('maker:get-capabilities', vi.fn(() => new Promise((resolve) => {
      capReleases.push(() => resolve({ ok: true }));
    })));
    registry.register('maker:provider:list', vi.fn(() => new Promise((resolve) => {
      providerReleases.push(() => resolve({ providers: [] }));
    })));
    const listActive = vi.fn(() => Promise.resolve(['s-live']));
    registry.register('maker:list-active', listActive);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    const perCtrlWaiterLimit = dispatchTesting.remoteInvokeCoalescedWaitersPerControllerLimit;
    const globalWaiterLimit = dispatchTesting.remoteInvokeCoalescedWaitersGlobalLimit;
    const busy = { ok: false, error: { code: 'BACKPRESSURE', message: 'remote invoke execution queue is full' } };

    feed({ v: 1, kind: 'invoke', id: 'c0-cap-leader', src: 'ctrl-0', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    feed({ v: 1, kind: 'invoke', id: 'c0-prov-leader', src: 'ctrl-0', payload: { channel: 'maker:provider:list', args: [] } });
    const firstSplit = 10;
    const secondSplit = perCtrlWaiterLimit - firstSplit;
    for (let i = 0; i < firstSplit; i += 1) {
      feed({ v: 1, kind: 'invoke', id: `c0-cap-w-${i}`, src: 'ctrl-0', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    }
    for (let i = 0; i < secondSplit; i += 1) {
      feed({ v: 1, kind: 'invoke', id: `c0-prov-w-${i}`, src: 'ctrl-0', payload: { channel: 'maker:provider:list', args: [] } });
    }
    feed({ v: 1, kind: 'invoke', id: 'c0-prov-w-over', src: 'ctrl-0', payload: { channel: 'maker:provider:list', args: [] } });
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-0', requestId: 'c0-prov-w-over', payload: busy });
    });

    const extraControllers = Math.floor(globalWaiterLimit / perCtrlWaiterLimit) - 1;
    for (let c = 1; c <= extraControllers; c += 1) {
      const src = `ctrl-${c}`;
      feed({ v: 1, kind: 'invoke', id: `c${c}-cap-leader`, src, payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
      feed({ v: 1, kind: 'invoke', id: `c${c}-prov-leader`, src, payload: { channel: 'maker:provider:list', args: [] } });
      for (let i = 0; i < firstSplit; i += 1) {
        feed({ v: 1, kind: 'invoke', id: `c${c}-cap-w-${i}`, src, payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
      }
      for (let i = 0; i < secondSplit; i += 1) {
        feed({ v: 1, kind: 'invoke', id: `c${c}-prov-w-${i}`, src, payload: { channel: 'maker:provider:list', args: [] } });
      }
    }
    feed({ v: 1, kind: 'invoke', id: 'c-over-leader', src: 'ctrl-over', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    feed({ v: 1, kind: 'invoke', id: 'c-over-w-global', src: 'ctrl-over', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-over', requestId: 'c-over-w-global', payload: busy });
    });

    feed({ v: 1, kind: 'invoke', id: 'c-fresh-exec', src: 'ctrl-fresh', payload: { channel: 'maker:list-active', args: [] } });
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({
        dst: 'ctrl-fresh', requestId: 'c-fresh-exec', payload: { ok: true, result: ['s-live'] },
      });
    });
    expect(listActive).toHaveBeenCalledTimes(1);

    capReleases.forEach((release) => release());
    providerReleases.forEach((release) => release());
    await vi.waitFor(() => {
      expect(calls.invokeResult.filter((call) => (call.payload as { ok?: boolean }).ok === true).length)
        .toBeGreaterThanOrEqual(globalWaiterLimit + 2);
    });

    let resolveRevoked!: (value: unknown) => void;
    registry.register('maker:get-capabilities', vi.fn(() => new Promise((resolve) => { resolveRevoked = resolve; })));
    feed({ v: 1, kind: 'invoke', id: 'rev-leader', src: 'ctrl-rev', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    feed({ v: 1, kind: 'invoke', id: 'rev-waiter', src: 'ctrl-rev', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    await vi.waitFor(() => expect(resolveRevoked).toBeTypeOf('function'));
    revokedControllers = ['ctrl-rev'];
    dispatchTesting.purgeRevokedController('ctrl-rev');
    resolveRevoked({ availableModels: [{ id: 'secret' }] });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.invokeResult.filter((call) => call.dst === 'ctrl-rev')).toEqual([]);
  });

  it('发送背压期间，已准入的合并等待者回包拥有对称 outbox 槽位，恢复后完整补发且不挤占普通执行配额', async () => {
    remoteControlEnabled = true;
    const activeReleases: Array<() => void> = [];
    const capReleases: Array<() => void> = [];
    registry.register('maker:list-active', vi.fn(() => new Promise<string[]>((resolve) => {
      activeReleases.push(() => resolve(['s-ok']));
    })));
    registry.register('maker:get-capabilities', vi.fn((_event: unknown, agent: unknown) => new Promise<{ agent: string }>((resolve) => {
      capReleases.push(() => resolve({ agent: String(agent) }));
    })));

    const { client, calls, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendInvokeResult: (dst: string, requestId: string, payload: unknown) => void;
    };
    const sendInvokeResult = mutableClient.sendInvokeResult;
    let blockedForCtrlA = true;
    mutableClient.sendInvokeResult = (dst, requestId, payload) => {
      if (dst === 'ctrl-a' && blockedForCtrlA) {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      }
      sendInvokeResult(dst, requestId, payload);
    };
    wireInboundDispatch(client);

    const perCtrlExecLimit = dispatchTesting.remoteInvokeInFlightPerControllerLimit;
    const perFlightWaiterLimit = dispatchTesting.remoteInvokeCoalescedWaitersPerFlightLimit;
    const perCtrlWaiterLimit = dispatchTesting.remoteInvokeCoalescedWaitersPerControllerLimit;

    feed({ v: 1, kind: 'invoke', id: 'cap-leader', src: 'ctrl-a', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    for (let i = 1; i < perCtrlExecLimit; i += 1) {
      feed({ v: 1, kind: 'invoke', id: `exec-${i}`, src: 'ctrl-a', payload: { channel: 'maker:list-active', args: [] } });
    }
    for (let i = 0; i < perFlightWaiterLimit; i += 1) {
      feed({ v: 1, kind: 'invoke', id: `waiter-${i}`, src: 'ctrl-a', payload: { channel: 'maker:get-capabilities', args: ['claude-code'] } });
    }
    await vi.waitFor(() => {
      expect(capReleases).toHaveLength(1);
      expect(activeReleases).toHaveLength(perCtrlExecLimit - 1);
    });

    activeReleases.forEach((release) => release());
    capReleases.forEach((release) => release());
    const expectedQueued = perCtrlExecLimit + perFlightWaiterLimit;
    await vi.waitFor(() => {
      expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(expectedQueued);
    });
    expect(calls.invokeResult.filter((call) => call.dst === 'ctrl-a')).toEqual([]);

    expect(dispatchTesting.sendInvokeResultSafe(
      client, 'ctrl-a', 'exec-overflow', { ok: true, result: [] }, 'maker:list-active',
    )).toBe(false);
    const remainingWaiterSlots = perCtrlWaiterLimit - perFlightWaiterLimit;
    for (let i = 0; i < remainingWaiterSlots; i += 1) {
      expect(dispatchTesting.sendInvokeResultSafe(
        client, 'ctrl-a', `extra-waiter-${i}`, { ok: true, result: { agent: 'claude-code' } },
        'maker:get-capabilities', ['claude-code'], undefined, true,
      )).toBe(true);
    }
    expect(dispatchTesting.sendInvokeResultSafe(
      client, 'ctrl-a', 'waiter-overflow', { ok: true, result: { agent: 'claude-code' } },
      'maker:get-capabilities', ['claude-code'], undefined, true,
    )).toBe(false);

    feed({ v: 1, kind: 'invoke', id: 'ctrl-b-exec', src: 'ctrl-b', payload: { channel: 'maker:list-active', args: [] } });
    await vi.waitFor(() => expect(activeReleases).toHaveLength(perCtrlExecLimit));
    activeReleases[perCtrlExecLimit - 1]!();
    await vi.waitFor(() => {
      expect(calls.invokeResult).toContainEqual({
        dst: 'ctrl-b', requestId: 'ctrl-b-exec', payload: { ok: true, result: ['s-ok'] },
      });
    });

    blockedForCtrlA = false;
    dispatchTesting.flushRemoteInvokeResultOutbox();
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(0);
    const ctrlAReplies = calls.invokeResult.filter((call) => call.dst === 'ctrl-a');
    expect(ctrlAReplies).toHaveLength(perCtrlExecLimit + perCtrlWaiterLimit);
    expect(ctrlAReplies).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'cap-leader',
      payload: { ok: true, result: expect.objectContaining({ agent: 'claude-code' }) },
    });
    for (let i = 0; i < perFlightWaiterLimit; i += 1) {
      expect(ctrlAReplies).toContainEqual({
        dst: 'ctrl-a',
        requestId: `waiter-${i}`,
        payload: { ok: true, result: expect.objectContaining({ agent: 'claude-code' }) },
      });
    }
  });

  it.each([false, true])('交互类 invoke 在 per-controller 名额用满后仍被执行,读取照旧 BACKPRESSURE (remoteAgent=%s)', async remoteAgent => {
    remoteControlEnabled = true;
    const releaseLists: Array<() => void> = [];
    registry.register('local-db:sessions:list', vi.fn(() => new Promise<unknown[]>((resolve) => {
      releaseLists.push(() => resolve([]));
    })));
    const releaseControls: Array<() => void> = [];
    const enqueue = vi.fn(() => new Promise(resolve => {
      releaseControls.push(() => resolve({ accepted: true }));
    }));
    if (remoteAgent) setRemoteAgentHandler({ handle: enqueue, abortAll: vi.fn() });
    else registry.register('maker:input:enqueue', enqueue);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const limit = dispatchTesting.remoteInvokeInFlightPerControllerLimit;
    const extra = dispatchTesting.remoteInvokeInteractiveExtraPerController;
    for (let index = 0; index < limit; index += 1) {
      feed({ v: 1, kind: 'invoke', id: `list-${index}`, src: 'ctrl-a', payload: {
        channel: 'local-db:sessions:list', args: [20, 'all', { fresh: true, index }],
      } });
    }
    for (let index = 0; index < extra + 1; index += 1) {
      feed({ v: 1, kind: 'invoke', id: `send-${index}`, src: 'ctrl-a', payload: {
        ...(remoteAgent ? { channel: 'maker:remote-agent:v1', args: [{ op: 'call', runId: 'run',
          callId: `stop-${index}`, method: 'abort', payload: { json: [] } }] }
          : { channel: 'maker:input:enqueue', args: ['s1', { text: `hello ${index}` }] }),
      } });
    }
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(extra));
    const busy = { ok: false, error: { code: 'BACKPRESSURE', message: 'remote invoke execution queue is full' } };
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-a', requestId: `send-${extra}`, payload: busy }));
    feed({ v: 1, kind: 'invoke', id: 'list-late', src: 'ctrl-a', payload: {
      channel: 'local-db:sessions:list', args: [20, 'all', { fresh: true, index: 'late' }],
    } });
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({ dst: 'ctrl-a', requestId: 'list-late', payload: busy }));
    releaseLists.forEach(release => release());
    releaseControls.forEach(release => release());
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(limit + extra + 2));
    if (remoteAgent) setRemoteAgentHandler(null);
  });

  it('会话上的文件块整窗在途时都被执行，不因每个控制端的字节上限被打回', async () => {
    remoteControlEnabled = true;
    const held: Array<() => void> = [];
    filePeerOverride.request = () => new Promise((resolve) => { held.push(() => resolve('{"ok":true,"result":{}}')); });
    try {
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      const body = 'A'.repeat(Math.ceil((1024 * 1024) / 3) * 4);
      for (let index = 0; index < 3; index += 1) {
        feed({ v: 1, kind: 'invoke', id: `block-${index}`, src: 'ctrl-a', payload: { channel: 'device-link:file-peer',
          args: [{ action: 'stream-rpc', connection: '00000000-0000-4000-8000-000000000000', payload: `{"offset":${index}}`, body }] } });
      }
      await vi.waitFor(() => expect(held).toHaveLength(3));
      expect(calls.invokeResult.filter((call) => (call.payload as { ok?: boolean }).ok === false)).toEqual([]);
      for (const release of held) release();
      await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(3));
    } finally {
      filePeerOverride.request = null;
    }
  });

  it('sessions:list fresh 请求不并入已有 listing 单飞', async () => {
    remoteControlEnabled = true;
    const resolvers: Array<(value: unknown[]) => void> = [];
    const handler = vi.fn(() => new Promise<unknown[]>((resolve) => {
      resolvers.push(resolve);
    }));
    registry.register('local-db:sessions:list', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const payload = {
      channel: 'local-db:sessions:list',
      args: [20, 'all', { includePinned: true, fresh: true }],
    };
    feed({ v: 1, kind: 'invoke', id: 'fresh-1', src: 'ctrl-a', payload });
    feed({ v: 1, kind: 'invoke', id: 'fresh-2', src: 'ctrl-a', payload });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    resolvers[0]?.([{ id: 'old' }]);
    resolvers[1]?.([{ id: 'new' }]);
    await vi.waitFor(() => {
      expect(calls.invokeResult.filter(
        (call) => call.requestId === 'fresh-1' || call.requestId === 'fresh-2',
      )).toHaveLength(2);
    });
    expect(calls.invokeResult).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: 'fresh-1', payload: { ok: true, result: [{ id: 'old' }] } }),
      expect.objectContaining({ requestId: 'fresh-2', payload: { ok: true, result: [{ id: 'new' }] } }),
    ]));
  });

  it('sessions:list 等价默认参数与 tagCatalog 共享被控端单飞，不同过滤参数保持隔离', async () => {
    remoteControlEnabled = true;
    const resolvers: Array<(value: unknown[]) => void> = [];
    const handler = vi.fn(() => new Promise<unknown[]>((resolve) => {
      resolvers.push(resolve);
    }));
    registry.register('local-db:sessions:list', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed({
      v: 1,
      kind: 'invoke',
      id: 'eq-1',
      src: 'ctrl-a',
      payload: { channel: 'local-db:sessions:list', args: [null, null, { tagCatalog: 1 }] },
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'eq-2',
      src: 'ctrl-a',
      payload: { channel: 'local-db:sessions:list', args: [20, 'all', { includePinned: false }] },
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'distinct-pinned',
      src: 'ctrl-a',
      payload: { channel: 'local-db:sessions:list', args: [20, 'all', { includePinned: true }] },
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    resolvers[0]?.([{ id: 'unpinned' }]);
    resolvers[1]?.([{ id: 'pinned' }]);
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(3));
    expect(calls.invokeResult).toEqual(expect.arrayContaining([
      expect.objectContaining({
        requestId: 'eq-1',
        payload: { ok: true, result: { format: 'session-tag-catalog-v1', sessions: [{ id: 'unpinned' }], tags: [] } },
      }),
      expect.objectContaining({ requestId: 'eq-2', payload: { ok: true, result: [{ id: 'unpinned' }] } }),
      expect.objectContaining({ requestId: 'distinct-pinned', payload: { ok: true, result: [{ id: 'pinned' }] } }),
    ]));
  });

  it('sessions:get 写后回读不并入已有查询', async () => {
    remoteControlEnabled = true;
    const resolvers: Array<(value: unknown) => void> = [];
    const handler = vi.fn(() => new Promise<unknown>((resolve) => {
      resolvers.push(resolve);
    }));
    registry.register('local-db:sessions:get', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const payload = { channel: 'local-db:sessions:get', args: ['sess-1'] };
    feed({ v: 1, kind: 'invoke', id: 'get-stale', src: 'ctrl-a', payload });
    feed({ v: 1, kind: 'invoke', id: 'get-after-write', src: 'ctrl-a', payload });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    resolvers[0]?.({ id: 'sess-1', model: 'old' });
    resolvers[1]?.({ id: 'sess-1', model: 'new' });
    await vi.waitFor(() => {
      expect(calls.invokeResult.filter(
        (call) => call.requestId === 'get-stale' || call.requestId === 'get-after-write',
      )).toHaveLength(2);
    });
    expect(calls.invokeResult).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: 'get-stale', payload: { ok: true, result: { id: 'sess-1', model: 'old' } } }),
      expect.objectContaining({ requestId: 'get-after-write', payload: { ok: true, result: { id: 'sess-1', model: 'new' } } }),
    ]));
  });

  it('显式 link-close 后丢弃旧世代晚到 IPC 结果，快速重开也不串进新链路', async () => {
    remoteControlEnabled = true;
    let resolveInvoke: ((value: string[]) => void) | undefined;
    registry.register('maker:list-active', () => new Promise<string[]>((resolve) => {
      resolveInvoke = resolve;
    }));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-old-link',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    });
    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(true));

    feed({ v: 1, kind: 'link-close', src: 'ctrl-a', payload: { reason: 'user' } });
    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-new-link',
      src: 'ctrl-a',
      payload: {
        controllerName: 'reopened',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-old-link',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    });
    resolveInvoke?.(['stale']);
    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(false));

    expect(calls.invokeResult.some((call) => call.requestId === 'invoke-old-link')).toBe(false);
    expect(calls.linkAccept).toContainEqual({ dst: 'ctrl-a', requestId: 'open-new-link' });
  });

  it('已完成缓存淘汰仍不绕过 outbox 的 requestId 去重', async () => {
    remoteControlEnabled = true;
    const handler = vi.fn((_event: unknown, value: unknown) => value);
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendInvokeResult: (dst: string, requestId: string, payload: unknown) => void;
    };
    const sendInvokeResult = mutableClient.sendInvokeResult;
    mutableClient.sendInvokeResult = (dst, requestId, payload) => {
      if (requestId === 'invoke-outbox-evicted') {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      }
      sendInvokeResult(dst, requestId, payload);
    };
    wireInboundDispatch(client);
    const queuedInvoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-outbox-evicted',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: ['original'] },
    };
    feed(queuedInvoke);
    await vi.waitFor(() => expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(1));

    let sent = 0;
    for (const batchSize of [50, 50, 30]) {
      for (let offset = 0; offset < batchSize; offset++) {
        const index = sent + offset;
        feed({
          v: 1,
          kind: 'invoke',
          id: `invoke-cache-pressure-${index}`,
          src: `ctrl-cache-pressure-${index}`,
          payload: { channel: 'maker:list-active', args: [`value-${index}`] },
        });
      }
      sent += batchSize;
      await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(sent));
    }
    expect(handler).toHaveBeenCalledTimes(131);

    feed(queuedInvoke);
    await Promise.resolve();
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(131);
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(1);
  });

  it('单个控制端达到 invoke-result outbox 上限后拒绝继续积压并停止执行新副作用', async () => {
    const client = {
      sendInvokeResult: () => {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      },
    } as never;
    for (
      let index = 0;
      index < dispatchTesting.remoteInvokeResultOutboxPerControllerLimit;
      index++
    ) {
      expect(dispatchTesting.sendInvokeResultSafe(
        client,
        'ctrl-a',
        `invoke-outbox-${index}`,
        { ok: true, result: index },
        'maker:list-active',
      )).toBe(true);
    }

    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(
      dispatchTesting.remoteInvokeResultOutboxPerControllerLimit,
    );
    expect(dispatchTesting.sendInvokeResultSafe(
      client,
      'ctrl-a',
      'invoke-outbox-over-limit',
      { ok: true, result: 'overflow' },
      'maker:list-active',
    )).toBe(false);

    const handler = vi.fn(() => ['must-not-run']);
    registry.register('maker:list-active', handler);
    const h = makeFakeClient();
    wireInboundDispatch(h.client);
    h.feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-after-outbox-full',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    });
    await vi.waitFor(() => expect(h.calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-after-outbox-full',
      payload: {
        ok: false,
        error: {
          code: 'BACKPRESSURE',
          message: 'remote invoke execution queue is full',
        },
      },
    }));
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['maker:input:enqueue', undefined],
    ['maker:remote-agent:v1', [{ op: 'reply', runId: 'run', requestId: 'answer', payload: { json: { type: 'interaction', result: {} } } }]],
  ] as const)('交互类 %s 的结果在 per-controller outbox 用满后仍有预留位置,读取结果照旧被拒', (channel, args) => {
    const client = {
      sendInvokeResult: () => {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      },
    } as never;
    const limit = dispatchTesting.remoteInvokeResultOutboxPerControllerLimit;
    const extra = dispatchTesting.remoteInvokeInteractiveExtraPerController;
    for (let index = 0; index < limit; index++) {
      expect(dispatchTesting.sendInvokeResultSafe(
        client, 'ctrl-a', `invoke-reserve-read-${index}`, { ok: true, result: index }, 'maker:list-active',
      )).toBe(true);
    }
    expect(dispatchTesting.sendInvokeResultSafe(
      client, 'ctrl-a', 'invoke-reserve-read-over', { ok: true, result: 'x' }, 'maker:list-active',
    )).toBe(false);
    for (let index = 0; index < extra; index++) {
      expect(dispatchTesting.sendInvokeResultSafe(
        client, 'ctrl-a', `invoke-reserve-send-${index}`, { ok: true, result: index }, channel, args ? [...args] : undefined,
      )).toBe(true);
    }
    expect(dispatchTesting.sendInvokeResultSafe(
      client, 'ctrl-a', 'invoke-reserve-send-over', { ok: true, result: 'x' }, channel, args ? [...args] : undefined,
    )).toBe(false);
  });

  it('多个控制端的 invoke-result outbox 仍受全局消息上限保护', () => {
    const client = {
      sendInvokeResult: () => {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      },
    } as never;
    const controllerCount = Math.ceil(
      dispatchTesting.remoteInvokeResultOutboxLimit
        / dispatchTesting.remoteInvokeResultOutboxPerControllerLimit,
    );
    let queued = 0;
    for (let controller = 0; controller < controllerCount; controller++) {
      for (
        let index = 0;
        index < dispatchTesting.remoteInvokeResultOutboxPerControllerLimit
          && queued < dispatchTesting.remoteInvokeResultOutboxLimit;
        index++
      ) {
        expect(dispatchTesting.sendInvokeResultSafe(
          client,
          `ctrl-${controller}`,
          `invoke-global-outbox-${queued}`,
          { ok: true, result: queued },
          'maker:list-active',
        )).toBe(true);
        queued++;
      }
    }
    expect(dispatchTesting.remoteInvokeResultOutboxSize()).toBe(
      dispatchTesting.remoteInvokeResultOutboxLimit,
    );
    expect(dispatchTesting.sendInvokeResultSafe(
      client,
      'ctrl-over',
      'invoke-global-outbox-over-limit',
      { ok: true, result: 'overflow' },
      'maker:list-active',
    )).toBe(false);
  });

  it('invoke-result outbox 字节预算包含 request fingerprint', () => {
    const client = {
      sendInvokeResult: () => {
        throw new DeviceLinkError('BACKPRESSURE', 'socket buffer full');
      },
    } as never;
    const fingerprint = 'x'.repeat(1_500_000);

    for (let index = 0; index < 2; index++) {
      expect(dispatchTesting.sendInvokeResultSafe(
        client,
        'ctrl-a',
        `invoke-large-fingerprint-${index}`,
        { ok: true, result: index },
        'maker:list-active',
        [],
        `${fingerprint}${index}`,
      )).toBe(true);
    }
    expect(dispatchTesting.sendInvokeResultSafe(
      client,
      'ctrl-a',
      'invoke-large-fingerprint-overflow',
      { ok: true, result: 'overflow' },
      'maker:list-active',
      [],
      `${fingerprint}overflow`,
    )).toBe(false);
  });

  it('不可 JSON 序列化的 IPC 结果转为明确错误并缓存，不留下已 ACK 黑洞', async () => {
    remoteControlEnabled = true;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const handler = vi.fn(() => circular);
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const invoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-circular-result',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    };

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-circular-result',
      payload: {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[SERIALIZATION_ERROR] remote invoke result is not JSON serializable',
        },
      },
    }));

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(2));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('超缓存上限的大结果以 compact wire 结果去重，不因原对象自淘汰而重复执行', async () => {
    remoteControlEnabled = true;
    const oversizedContent = 'x'.repeat(17 * 1024 * 1024);
    const handler = vi.fn(() => [{
      id: 'm-large',
      role: 'assistant',
      content: oversizedContent,
    }]);
    registry.register('local-db:messages:list', handler);
    const { client, calls, feed } = makeFakeClient();
    const mutableClient = client as unknown as {
      sendInvokeResult: (dst: string, requestId: string, payload: unknown) => void;
    };
    const sendInvokeResult = mutableClient.sendInvokeResult;
    mutableClient.sendInvokeResult = (dst, requestId, payload) => {
      if (JSON.stringify(payload).length > 1024 * 1024) {
        throw new DeviceLinkError('PAYLOAD_TOO_LARGE', 'frame too large');
      }
      sendInvokeResult(dst, requestId, payload);
    };
    wireInboundDispatch(client);
    const invoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-large-result-cache',
      src: 'ctrl-a',
      payload: { channel: 'local-db:messages:list', args: ['s1'] },
    };

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(1));
    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(2));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(calls.invokeResult[0].payload).length).toBeLessThan(1024 * 1024);
    expect(calls.invokeResult[1].payload).toEqual(calls.invokeResult[0].payload);
  });

  it('永久挂起 IPC 到孤儿期限后释放执行槽和 busy lease，同 requestId 不重复执行', async () => {
    vi.useFakeTimers();
    try {
      remoteControlEnabled = true;
      const handler = vi.fn(() => new Promise<never>(() => {}));
      registry.register('maker:list-active', handler);
      const busyChanges: boolean[] = [];
      setRemoteInvokeBusyChangedListener((busy) => busyChanges.push(busy));
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      const invoke: Envelope = {
        v: 1,
        kind: 'invoke',
        id: 'invoke-orphan',
        src: 'ctrl-a',
        payload: { channel: 'maker:list-active', args: [] },
      };

      feed(invoke);
      await Promise.resolve();
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(hasInFlightRemoteInvokes()).toBe(true);
      expect(busyChanges).toEqual([true]);

      await vi.advanceTimersByTimeAsync(
        dispatchTesting.remoteInvokeOrphanTimeoutForChannelMs('maker:list-active'),
      );

      expect(calls.invokeResult).toContainEqual({
        dst: 'ctrl-a',
        requestId: 'invoke-orphan',
        payload: {
          ok: false,
          error: {
            code: 'IPC_ERROR',
            message: expect.stringContaining('[TIMEOUT]'),
          },
        },
      });
      expect(hasInFlightRemoteInvokes()).toBe(false);
      expect(busyChanges).toEqual([true, false]);

      feed(invoke);
      await Promise.resolve();
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(calls.invokeResult).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一 requestId 换 payload 不复用在途或已完成结果', async () => {
    remoteControlEnabled = true;
    let resolveInvoke: ((value: string[]) => void) | undefined;
    const handler = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const original: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-reused-id',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    };
    const changed: Envelope = {
      ...original,
      payload: { channel: 'maker:list-active', args: ['different'] },
    };

    feed(original);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    feed(changed);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-reused-id',
      payload: {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'request id reused with different payload',
        },
      },
    }));

    resolveInvoke?.(['s1']);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-reused-id',
      payload: { ok: true, result: ['s1'] },
    }));
    feed(changed);
    await vi.waitFor(() => expect(
      calls.invokeResult.filter((call) => (
        call.requestId === 'invoke-reused-id'
        && (call.payload as { error?: { message?: string } }).error?.message
          === 'request id reused with different payload'
      )),
    ).toHaveLength(2));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('撤权检查优先于 requestId 结果缓存', async () => {
    remoteControlEnabled = true;
    const handler = vi.fn(() => ['s1']);
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const invoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-before-revoke',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    };

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-before-revoke',
      payload: { ok: true, result: ['s1'] },
    }));
    revokedControllers = ['ctrl-a'];
    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-before-revoke',
      payload: {
        ok: false,
        error: {
          code: 'ACCESS_REVOKED',
          message: 'access revoked by target device',
        },
      },
    }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('执行边界外的异常也会返回并缓存 IPC_ERROR，不让已 ACK 请求只剩超时', async () => {
    remoteControlEnabled = true;
    const handler = vi.fn(() => ({ session: { id: 'must-not-run' } }));
    registry.register('maker:create-session', handler as never);
    setRemoteWorkingDirGuard(async () => {
      throw new Error('guard crashed');
    });
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    const invoke: Envelope = {
      v: 1,
      kind: 'invoke',
      id: 'invoke-guard-crash',
      src: 'ctrl-a',
      payload: {
        channel: 'maker:create-session',
        args: [{ workingDir: '/project' }],
      },
    };

    feed(invoke);
    await vi.waitFor(() => expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-guard-crash',
      payload: {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: 'guard crashed',
        },
      },
    }));
    expect(handler).not.toHaveBeenCalled();
    expect(hasInFlightRemoteInvokes()).toBe(false);

    feed(invoke);
    await vi.waitFor(() => expect(
      calls.invokeResult.filter((call) => call.requestId === 'invoke-guard-crash'),
    ).toHaveLength(2));
    expect(handler).not.toHaveBeenCalled();
  });

  it('耗时 invoke 执行队列有界，超限立即返回 BACKPRESSURE', async () => {
    remoteControlEnabled = true;
    const releases: Array<() => void> = [];
    const handler = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          releases.push(() => resolve([]));
        }),
    );
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    for (let index = 0; index < dispatchTesting.remoteInvokeInFlightLimit; index++) {
      feed({
        v: 1,
        kind: 'invoke',
        id: `invoke-bounded-${index}`,
        src: `ctrl-${Math.floor(index / dispatchTesting.remoteInvokeInFlightPerControllerLimit)}`,
        payload: { channel: 'maker:list-active', args: [] },
      });
    }
    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-over-limit',
      src: 'ctrl-over',
      payload: { channel: 'maker:list-active', args: [] },
    });

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(
      dispatchTesting.remoteInvokeInFlightLimit,
    ));
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-over',
      requestId: 'invoke-over-limit',
      payload: {
        ok: false,
        error: {
          code: 'BACKPRESSURE',
          message: 'remote invoke execution queue is full',
        },
      },
    });

    for (const release of releases) release();
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(
      dispatchTesting.remoteInvokeInFlightLimit + 1,
    ));
  });

  it('单个控制端达到配额时，不阻塞其他控制端的 invoke', async () => {
    remoteControlEnabled = true;
    const releases: Array<() => void> = [];
    const handler = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          releases.push(() => resolve([]));
        }),
    );
    registry.register('maker:list-active', handler);
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    for (let index = 0; index < dispatchTesting.remoteInvokeInFlightPerControllerLimit; index++) {
      feed({
        v: 1,
        kind: 'invoke',
        id: `invoke-controller-a-${index}`,
        src: 'ctrl-a',
        payload: { channel: 'maker:list-active', args: [] },
      });
    }
    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-controller-a-over-limit',
      src: 'ctrl-a',
      payload: { channel: 'maker:list-active', args: [] },
    });
    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-controller-b-admitted',
      src: 'ctrl-b',
      payload: { channel: 'maker:list-active', args: [] },
    });

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(
      dispatchTesting.remoteInvokeInFlightPerControllerLimit + 1,
    ));
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-controller-a-over-limit',
      payload: {
        ok: false,
        error: {
          code: 'BACKPRESSURE',
          message: 'remote invoke execution queue is full',
        },
      },
    });
    expect(calls.invokeResult).not.toContainEqual(expect.objectContaining({
      dst: 'ctrl-b',
      requestId: 'invoke-controller-b-admitted',
      payload: expect.objectContaining({
        error: expect.objectContaining({ code: 'BACKPRESSURE' }),
      }),
    }));

    for (const release of releases) release();
    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(
      dispatchTesting.remoteInvokeInFlightPerControllerLimit + 2,
    ));
  });

  it.each([
    { channel: 'local-db:sessions:list', args: [] },
    {
      channel: 'local-db:sessions:get',
      args: ['s1', DEVICE_LINK_RECONCILIATION_PROBE_MARKER],
    },
  ])(
    '后台 $channel reconciliation 不持有更新 busy lease',
    async ({ channel, args }) => {
      remoteControlEnabled = true;
      registry.register(channel, () => []);
      const busyChanges: boolean[] = [];
      setRemoteInvokeBusyChangedListener((busy) => busyChanges.push(busy));
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);

      feed({
        v: 1,
        kind: 'invoke',
        id: `invoke-${channel}`,
        src: 'ctrl-a',
        payload: { channel, args },
      });

      await vi.waitFor(() =>
        expect(calls.invokeResult).toContainEqual({
          dst: 'ctrl-a',
          requestId: `invoke-${channel}`,
          payload: { ok: true, result: [] },
        }),
      );
      expect(hasInFlightRemoteInvokes()).toBe(false);
      expect(busyChanges).toEqual([]);
    },
  );

  it('普通 sessions:get 交互读取仍持有更新 busy lease', async () => {
    remoteControlEnabled = true;
    let resolveInvoke: ((value: { id: string }) => void) | undefined;
    registry.register(
      'local-db:sessions:get',
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    const busyChanges: boolean[] = [];
    setRemoteInvokeBusyChangedListener((busy) => busyChanges.push(busy));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'invoke',
      id: 'invoke-interactive-get',
      src: 'ctrl-a',
      payload: { channel: 'local-db:sessions:get', args: ['s1'] },
    });

    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(true));
    expect(busyChanges).toEqual([true]);
    resolveInvoke?.({ id: 's1' });
    await vi.waitFor(() => expect(hasInFlightRemoteInvokes()).toBe(false));
    expect(busyChanges).toEqual([true, false]);
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'invoke-interactive-get',
      payload: { ok: true, result: { id: 's1' } },
    });
  });

  it.each([
    {
      name: 'remote control disabled',
      configure: () => {
        remoteControlEnabled = false;
      },
      payload: { channel: 'maker:list-active', args: [] },
    },
    {
      name: 'revoked controller',
      configure: () => {
        revokedControllers = ['ctrl-a'];
      },
      payload: { channel: 'maker:list-active', args: [] },
    },
    {
      name: 'non-allowlisted channel',
      configure: () => undefined,
      payload: { channel: 'shell:open-path', args: [] },
    },
    {
      name: 'malformed payload',
      configure: () => undefined,
      payload: undefined,
    },
  ])('被拒绝的 $name 不持有更新 busy lease', async ({ configure, payload }) => {
    configure();
    const busyChanges: boolean[] = [];
    setRemoteInvokeBusyChangedListener((busy) => busyChanges.push(busy));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'invoke',
      id: `invoke-rejected-${calls.invokeResult.length}`,
      src: 'ctrl-a',
      payload,
    });

    await vi.waitFor(() => expect(calls.invokeResult).toHaveLength(1));
    expect(hasInFlightRemoteInvokes()).toBe(false);
    expect(busyChanges).toEqual([]);
  });
});

const SUB = 'device-link:subscribe';
const UNSUB = 'device-link:unsubscribe';

function subFrame(
  src: string,
  channel: string,
  topics: string[],
  controllerName?: string,
  capabilities?: unknown,
): Envelope {
  return {
    v: 1,
    kind: 'invoke',
    id: `q-${src}-${topics.join(',')}${channel === UNSUB ? '-unsubscribe' : ''}`,
    src,
    payload: {
      channel,
      args: [{
        topics,
        ...(controllerName ? { controllerName } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
      }],
    },
  };
}

describe('被控端订阅 registry + topic 转发', () => {
  it('subscribe frame negotiates bounded capabilities and rejects malformed shapes', () => {
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame(
      'ctrl-current',
      SUB,
      ['sessions'],
      'Current',
      ['provider-logo-kinds-v2'],
    ));
    expect(dispatchTesting.controllerSupports(
      'ctrl-current',
      'provider-logo-kinds-v2',
    )).toBe(true);

    feed(subFrame('ctrl-malformed', SUB, ['sessions'], 'Malformed', { invalid: true }));
    expect(dispatchTesting.controllerSupports(
      'ctrl-malformed',
      'provider-logo-kinds-v2',
    )).toBe(false);
  });

  it('link-close(transport-timeout) 保留被控端反向控制状态;永久关闭 reason 维持清理语义', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame('ctrl-desktop', SUB, ['sessions'], 'OtherMac'));
    calls.push.length = 0;

    feed({
      v: 1,
      kind: 'link-close',
      src: 'ctrl-desktop',
      payload: { reason: 'transport-timeout' },
    });
    tapWindowBroadcast('local-db:sessions:created', { sessionId: 's1' });
    expect(calls.push).toEqual([
      { dst: 'ctrl-desktop', channel: 'local-db:sessions:created', payload: { sessionId: 's1' } },
    ]);

    calls.push.length = 0;
    feed({ v: 1, kind: 'link-close', src: 'ctrl-desktop', payload: { reason: 'user' } });
    tapWindowBroadcast('local-db:sessions:created', { sessionId: 's2' });
    expect(calls.push).toEqual([]);
  });

  it('subscribe 帧 → 回 invoke-result;sessions topic 只发列表订阅者,不发未订阅的 heavy 事件', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'q-ctrl-a-sessions',
      payload: { ok: true, result: { ok: true } },
    });

    tapWindowBroadcast('local-db:sessions:created', { sessionId: 's1' });
    expect(calls.push).toEqual([
      { dst: 'ctrl-a', channel: 'local-db:sessions:created', payload: { sessionId: 's1' } },
    ]);

    calls.push.length = 0;
    tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, {
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'Editing README',
    });
    expect(calls.push).toEqual([
      {
        dst: 'ctrl-a',
        channel: SESSION_ACTIVITY_CHANNEL,
        payload: { sessionId: 's1', phase: 'running', compactDetail: 'Editing README' },
      },
    ]);

    calls.push.length = 0;
    tapWindowBroadcast('maker:event', { sessionId: 's1', event: {} });
    expect(calls.push).toEqual([]);
  });

  it('sessions subscribe triggers a current activity replay for late list subscribers', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    setSessionsSubscribedListener(() => {
      tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, {
        sessionId: 's1',
        phase: 'running',
        compactDetail: 'Running tests',
      });
    });

    feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));

    expect(calls.push).toEqual([
      {
        dst: 'ctrl-a',
        channel: SESSION_ACTIVITY_CHANNEL,
        payload: {
          sessionId: 's1',
          phase: 'running',
          compactDetail: 'Running tests',
        },
      },
    ]);
  });

  describe('会话活动出站整流(latest-wins 暂存)', () => {
    it('窗口占满时更新进度不让任务退到队尾，窗口空出后只发最新值', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed, setReliableSendQueueDepth } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;

        setReliableSendQueueDepth(dispatchTesting.sessionActivityWindowSoftCap);
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running', compactDetail: 'step 1' });
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's2', phase: 'running', compactDetail: 'other' });
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running', compactDetail: 'step 2' });
        expect(calls.push).toEqual([]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(2);

        setReliableSendQueueDepth(0);
        await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);
        expect(calls.push).toEqual([
          {
            dst: 'ctrl-a',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's1', phase: 'running', compactDetail: 'step 2' },
          },
          {
            dst: 'ctrl-a',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's2', phase: 'running', compactDetail: 'other' },
          },
        ]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('BACKPRESSURE 保留暂存退避重试;其它错误沿 best-effort 丢弃不堵队', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed, failNextPush } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;

        failNextPush(new DeviceLinkError('BACKPRESSURE', 'buffer full'));
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running', compactDetail: 'busy' });
        expect(calls.push).toEqual([]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(1);

        await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);
        expect(calls.push).toEqual([
          {
            dst: 'ctrl-a',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's1', phase: 'running', compactDetail: 'busy' },
          },
        ]);

        calls.push.length = 0;
        failNextPush(new DeviceLinkError('PAYLOAD_TOO_LARGE', 'too large'));
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's3', phase: 'running', compactDetail: 'x' });
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's4', phase: 'running', compactDetail: 'y' });
        expect(calls.push).toEqual([
          {
            dst: 'ctrl-a',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's4', phase: 'running', compactDetail: 'y' },
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rechecks activity visibility after a stalled DB read, retaining only the latest authorized state', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;
        const attempts = new Map<string, number>();
        setRemoteBotSessionLookup(async id => {
          const attempt = (attempts.get(id) ?? 0) + 1;
          attempts.set(id, attempt);
          if (attempt === 1) throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'worker timeout');
          return id === 'hidden' ? 'hidden' : 'ordinary';
        });
        for (const sessionId of ['busy', 'finished', 'hidden']) {
          tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
          await vi.advanceTimersByTimeAsync(0);
          expect(calls.push).toEqual([]);
          if (sessionId === 'finished') tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'completed' });
          await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);
          expect(calls.push.map(item => item.payload)).toEqual(sessionId === 'hidden' ? [] : [
            { sessionId, phase: sessionId === 'finished' ? 'completed' : 'running' },
          ]);
          expect(attempts.get(sessionId)).toBe(2);
          calls.push.length = 0;
        }
      } finally {
        setRemoteBotSessionLookup(null);
        vi.useRealTimers();
      }
    });

    it('bounds failed DB retries and lets the next task through', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;
        let failures = 0;
        setRemoteBotSessionLookup(async id => {
          if (id === 'blocked') {
            failures++;
            throw createDbTransportError(DB_RPC_CANCELLED, 'cancelled');
          }
          return 'ordinary';
        });
        for (const sessionId of ['blocked', 'healthy']) tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId, phase: 'running' });
        await vi.advanceTimersByTimeAsync(5000);
        expect(failures).toBe(3);
        expect(calls.push.map(item => item.payload)).toEqual([{ sessionId: 'healthy', phase: 'running' }]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);
      } finally {
        setRemoteBotSessionLookup(null);
        vi.useRealTimers();
      }
    });

    it('delivers authorized task summaries only to capable subscribers', async () => {
      vi.useFakeTimers();
      remoteControlEnabled = true;
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      let hidden = false;
      setRemoteBotSessionLookup(async () => hidden ? 'hidden' : 'ordinary');
      try {
        feed(subFrame('phone', SUB, ['sessions'], 'iPhone', [TASK_ACTIVITY_CAPABILITY]));
        feed(subFrame('legacy', SUB, ['sessions'], 'Mac'));
        const summary = { schemaVersion: 1, revision: 1, waitingCount: 1, runningCount: 0, unreadCount: 0,
          selected: { sessionId: 'task', title: 'Task', status: 'attention' } } as const;
        publishHostTaskActivity(() => summary);
        await vi.advanceTimersByTimeAsync(500);
        expect(calls.push.filter(item => item.channel === TASK_ACTIVITY_SNAPSHOT)).toEqual([
          { dst: 'phone', channel: TASK_ACTIVITY_SNAPSHOT, payload: summary },
        ]);
        hidden = true;
        publishHostTaskActivity(() => summary, 'phone');
        await vi.advanceTimersByTimeAsync(500);
        expect(calls.push.at(-1)).toEqual({ dst: 'phone', channel: TASK_ACTIVITY_SNAPSHOT, payload: { unavailable: true } });
      } finally {
        setRemoteBotSessionLookup(null);
        vi.useRealTimers();
      }
    });

    it('定向 replay 只投给目标控制端,不扇出给其它订阅者;未订阅目标为 no-op', () => {
      remoteControlEnabled = true;
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
      feed(subFrame('ctrl-b', SUB, ['sessions'], 'MacB'));
      calls.push.length = 0;

      pushSessionActivityToController('ctrl-b', { sessionId: 's1', phase: 'running', compactDetail: 'replay' });
      expect(calls.push).toEqual([
        {
          dst: 'ctrl-b',
          channel: SESSION_ACTIVITY_CHANNEL,
          payload: { sessionId: 's1', phase: 'running', compactDetail: 'replay' },
        },
      ]);

      calls.push.length = 0;
      pushSessionActivityToController('ctrl-unknown', { sessionId: 's1', phase: 'running', compactDetail: 'replay' });
      expect(calls.push).toEqual([]);
      expect(dispatchTesting.sessionActivityStageSize('ctrl-unknown')).toBe(0);
    });

    it('relay 离线期间保持退避重试,恢复在线后无需新事件即自动投递暂存值', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed, setStatus, setReliableSendQueueDepth } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;

        setReliableSendQueueDepth(dispatchTesting.sessionActivityWindowSoftCap);
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'completed', compactDetail: '', attention: false });
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(1);
        setStatus('connecting');
        setReliableSendQueueDepth(0);

        await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs * 3);
        expect(calls.push).toEqual([]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(1);

        setStatus('online');
        await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);
        expect(calls.push).toEqual([
          {
            dst: 'ctrl-a',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's1', phase: 'completed', compactDetail: '', attention: false },
          },
        ]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('退订 sessions 清空该控制端暂存(含排期中的重试)', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed, setReliableSendQueueDepth } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        calls.push.length = 0;

        setReliableSendQueueDepth(dispatchTesting.sessionActivityWindowSoftCap);
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running', compactDetail: 'staged' });
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(1);

        feed(subFrame('ctrl-a', UNSUB, ['sessions']));
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);

        setReliableSendQueueDepth(0);
        await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs * 2);
        expect(calls.push).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['LINK_NOT_OPEN', 'NOT_CONNECTED'] as const)(
      '%s 瞬态断链不丢弃队列也不刷 WARN，中止当轮排空并在链路恢复后送达最新态',
      async (errorCode) => {
        vi.useFakeTimers();
        diagnosticLog.warn.mockClear();
        try {
          remoteControlEnabled = true;
          let failClosed = false;
          let pushReadable = true;
          const progressListeners = new Set<(peer: string) => void>();
          const pushed: Array<{ dst: string; channel: string; payload: unknown }> = [];
          let frameHandler: ((env: Envelope) => unknown | Promise<unknown>) | null = null;
          const client = {
            getStatus: () => 'online' as const,
            onFrame: (cb: (env: Envelope) => unknown | Promise<unknown>) => {
              frameHandler = cb;
              return () => {};
            },
            onInboundPeerReleased: () => () => {},
            onPeerSendProgress: (cb: (peer: string) => void) => {
              progressListeners.add(cb);
              return () => progressListeners.delete(cb);
            },
            sendLinkAccept: vi.fn(),
            closeLink: vi.fn(),
            canSendPush: (dst: string) => dst !== 'ctrl-closed' || pushReadable,
            hasReliableSendProgress: () => true,
            getReliableSendQueueDepth: () => 0,
            sendPush: (dst: string, channel: string, payload: unknown) => {
              if (dst === 'ctrl-closed' && failClosed) {
                throw new DeviceLinkError(errorCode, 'control link is closed');
              }
              pushed.push({ dst, channel, payload });
            },
            sendInvokeResult: vi.fn(),
          };
          let releaseAuth!: () => void;
          const authGate = new Promise<void>((resolve) => { releaseAuth = resolve; });
          let gateActive = true;
          setRemoteBotSessionLookup(async () => {
            if (gateActive) await authGate;
            return 'ordinary';
          });
          wireInboundDispatch(client as never);
          const feed = (env: Envelope) => frameHandler?.(env);
          feed(subFrame('ctrl-closed', SUB, ['sessions'], 'MacClosed'));
          feed(subFrame('ctrl-healthy', SUB, ['sessions'], 'MacHealthy'));
          pushed.length = 0;

          for (let i = 0; i < 60; i++) {
            tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: `s-${i}`, phase: 'running', compactDetail: `v1-${i}` });
          }
          failClosed = true;
          gateActive = false;
          releaseAuth();
          await vi.advanceTimersByTimeAsync(0);

          expect(pushed.filter((item) => item.dst === 'ctrl-healthy')).toHaveLength(60);
          expect(pushed.filter((item) => item.dst === 'ctrl-closed')).toHaveLength(0);
          expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(60);
          expect(diagnosticLog.warn).not.toHaveBeenCalled();

          pushReadable = false;
          tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-0', phase: 'completed', compactDetail: 'final-0' });
          await vi.advanceTimersByTimeAsync(15_000);
          expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(60);
          expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-closed')).toBe(false);
          expect(diagnosticLog.warn).not.toHaveBeenCalled();

          failClosed = false;
          pushReadable = true;
          for (const cb of progressListeners) cb('ctrl-closed');
          await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);

          const deliveredClosed = pushed.filter((item) => item.dst === 'ctrl-closed');
          expect(deliveredClosed).toHaveLength(60);
          expect(deliveredClosed).toContainEqual({
            dst: 'ctrl-closed',
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's-0', phase: 'completed', compactDetail: 'final-0' },
          });
          expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(0);
          expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-closed')).toBe(false);
          expect(diagnosticLog.warn).not.toHaveBeenCalled();
        } finally {
          setRemoteBotSessionLookup(null);
          vi.useRealTimers();
        }
      },
    );

    it('真实 DeviceLinkClient 显式关闭控制链路时，300 条活动态 0 丢弃 0 WARN 且停滞驻停无空转定时器，重开链路后全量送达最新态并隔离健康端', async () => {
      vi.useFakeTimers();
      diagnosticLog.warn.mockClear();
      const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      const sent: Envelope[] = [];
      const socket = {
        bufferedAmount: 0,
        on(event: string, cb: (...args: unknown[]) => void) {
          handlers.set(event, [...(handlers.get(event) ?? []), cb]);
        },
        send(text: string) {
          sent.push(JSON.parse(text) as Envelope);
        },
        close() {
          for (const cb of handlers.get('close') ?? []) cb(1000);
        },
        emit(event: string, ...args: unknown[]) {
          for (const cb of handlers.get(event) ?? []) cb(...args);
        },
        push(frame: Envelope) {
          socket.emit('message', { toString: () => JSON.stringify(frame) });
        },
        ackLatest(dst: string) {
          const tail = sent.filter((frame) => frame.dst === dst && parseTransportPayload(frame.payload)).at(-1);
          if (!tail) return;
          const { meta } = parseTransportPayload(tail.payload)!;
          socket.push({
            v: PROTOCOL_VERSION,
            kind: 'push',
            src: dst,
            payload: {
              channel: DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
              payload: { streamId: meta.streamId, ackSeq: meta.seq },
            },
          });
        },
      };
      const client = new DeviceLinkClient({
        getWsUrl: () => 'ws://fixture',
        getToken: async () => 'fixture',
        getHello: () => ({
          deviceName: 'host',
          platform: 'darwin',
          appVersion: '1.0.0',
          remoteControlEnabled: true,
          busy: false,
        }),
        createWebSocket: () => socket as never,
        timing: { pingIntervalMs: 600_000 },
      });
      const unbind = wireInboundDispatch(client);
      try {
        remoteControlEnabled = true;
        client.start();
        await vi.advanceTimersByTimeAsync(1);
        socket.emit('open');
        socket.push({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: 1, deviceId: 'host', userId: 'u1' },
        });
        for (const peer of ['ctrl-closed', 'ctrl-healthy']) {
          socket.push({
            v: PROTOCOL_VERSION,
            kind: 'link-open',
            id: `open-${peer}-1`,
            src: peer,
            payload: {
              controllerName: peer,
              protocolVersion: 1,
              appVersion: '1.0.0',
              capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
              transportStreamId: `${peer}-stream-1`,
              transportBaseSeq: 1,
            },
          });
          subscriptions.subscribe(peer, ['sessions'], peer);
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(client.canSendPush('ctrl-closed')).toBe(true);
        expect(client.canSendPush('ctrl-healthy')).toBe(true);

        client.closeLink('ctrl-closed', 'user');
        expect(client.canSendPush('ctrl-closed')).toBe(false);
        expect(client.canSendPush('ctrl-healthy')).toBe(true);
        sent.length = 0;

        for (let i = 0; i < 300; i++) {
          tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: `sess-${i}`, phase: 'running', compactDetail: `v1-${i}` });
        }
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 'sess-0', phase: 'completed', compactDetail: 'final-0' });
        tapWindowBroadcast('local-db:sessions:patched', { sessionId: 'sess-0', patch: { title: 'renamed-while-closed' } });

        const reliablePayloadsFor = (dst: string) => {
          const bySeq = new Map<number, { channel?: string; payload?: unknown }>();
          for (const frame of sent) {
            if (frame.dst !== dst) continue;
            const parsed = parseTransportPayload(frame.payload);
            if (!parsed) continue;
            bySeq.set(parsed.meta.seq, JSON.parse(parsed.data) as { channel?: string; payload?: unknown });
          }
          return [...bySeq.values()];
        };

        expect(reliablePayloadsFor('ctrl-closed')).toHaveLength(0);
        expect(reliablePayloadsFor('ctrl-healthy').filter((p) => p.channel === SESSION_ACTIVITY_CHANNEL).length).toBeGreaterThan(0);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(300);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-closed')).toBe(1);
        expect(diagnosticLog.warn).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(15_000);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(300);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-closed')).toBe(false);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-closed')).toBe(1);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-closed')).toBe(false);
        expect(reliablePayloadsFor('ctrl-closed')).toHaveLength(0);
        expect(diagnosticLog.warn).not.toHaveBeenCalled();

        socket.push({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: 'open-ctrl-closed-2',
          src: 'ctrl-closed',
          payload: {
            controllerName: 'ctrl-closed',
            protocolVersion: 1,
            appVersion: '1.0.0',
            capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
            transportStreamId: 'ctrl-closed-stream-2',
            transportBaseSeq: 1,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(client.canSendPush('ctrl-closed')).toBe(true);

        for (let step = 0; step < 50 && (dispatchTesting.sessionActivityStageSize('ctrl-closed') > 0
          || dispatchTesting.sessionPatchStageSize('ctrl-closed') > 0); step++) {
          await vi.advanceTimersByTimeAsync(dispatchTesting.sessionActivityDrainRetryMs);
          socket.ackLatest('ctrl-closed');
        }
        const closedPayloads = reliablePayloadsFor('ctrl-closed');
        const closedActivities = closedPayloads
          .filter((p) => p.channel === SESSION_ACTIVITY_CHANNEL)
          .map((p) => p.payload as { sessionId: string; phase: string; compactDetail: string });
        const closedPatches = closedPayloads
          .filter((p) => p.channel === 'local-db:sessions:patched')
          .map((p) => p.payload);
        expect(closedActivities).toHaveLength(300);
        expect(closedActivities).toContainEqual({ sessionId: 'sess-0', phase: 'completed', compactDetail: 'final-0' });
        expect(closedPatches).toEqual([{ sessionId: 'sess-0', patch: { title: 'renamed-while-closed' } }]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-closed')).toBe(0);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-closed')).toBe(false);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-closed')).toBe(0);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-closed')).toBe(false);
        expect(diagnosticLog.warn).not.toHaveBeenCalled();
      } finally {
        unbind();
        client.stop();
        vi.useRealTimers();
      }
    });

    it('清理路径完整回收活跃定时器，无孤儿 timer 残留', async () => {
      vi.useFakeTimers();
      try {
        remoteControlEnabled = true;
        const { client, calls, feed, setReliableSendQueueDepth } = makeFakeClient();
        wireInboundDispatch(client);
        feed(subFrame('ctrl-a', SUB, ['sessions'], 'MacA'));
        feed(subFrame('ctrl-b', SUB, ['sessions'], 'MacB'));
        calls.push.length = 0;

        setReliableSendQueueDepth(dispatchTesting.sessionActivityWindowSoftCap);
        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's1', phase: 'running', compactDetail: 'a' });
        tapWindowBroadcast('local-db:sessions:patched', { sessionId: 's1', patch: { title: 't1' } });
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-a')).toBe(true);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-a')).toBe(true);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-b')).toBe(true);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-b')).toBe(true);

        handleControllerOffline('ctrl-a');
        expect(dispatchTesting.sessionActivityStageSize('ctrl-a')).toBe(0);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-a')).toBe(false);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-a')).toBe(0);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-a')).toBe(false);

        dispatchTesting.reset();
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-b')).toBe(false);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-b')).toBe(false);

        setReliableSendQueueDepth(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls.push).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['legacy', 'reliable-socket-backpressure'] as const)(
      '真实 DeviceLinkClient 在无对端 ACK 唤醒条件（%s）下持续背压超过驻停阈值时不永久驻停，背压解除后无需重连或新事件即可自动送达',
      async (mode) => {
        vi.useFakeTimers();
        diagnosticLog.warn.mockClear();
        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const sent: Envelope[] = [];
        const socket = {
          bufferedAmount: 0,
          on(event: string, cb: (...args: unknown[]) => void) {
            handlers.set(event, [...(handlers.get(event) ?? []), cb]);
          },
          send(text: string) {
            sent.push(JSON.parse(text) as Envelope);
          },
          close() {
            for (const cb of handlers.get('close') ?? []) cb(1000);
          },
          emit(event: string, ...args: unknown[]) {
            for (const cb of handlers.get(event) ?? []) cb(...args);
          },
          push(frame: Envelope) {
            socket.emit('message', { toString: () => JSON.stringify(frame) });
          },
        };
        const client = new DeviceLinkClient({
          getWsUrl: () => 'ws://fixture',
          getToken: async () => 'fixture',
          getHello: () => ({
            deviceName: 'host',
            platform: 'darwin',
            appVersion: '1.0.0',
            remoteControlEnabled: true,
            busy: false,
          }),
          createWebSocket: () => socket as never,
          timing: { pingIntervalMs: 600_000 },
        });
        const unbind = wireInboundDispatch(client);
        try {
          remoteControlEnabled = true;
          client.start();
          await vi.advanceTimersByTimeAsync(1);
          socket.emit('open');
          socket.push({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: { serverProtocolVersion: 1, deviceId: 'host', userId: 'u1' },
          });
          socket.push({
            v: PROTOCOL_VERSION,
            kind: 'link-open',
            id: 'open-bp-1',
            src: 'ctrl-bp',
            payload: {
              controllerName: 'BackpressurePeer',
              protocolVersion: 1,
              appVersion: '1.0.0',
              capabilities: mode === 'legacy' ? [] : [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT],
              ...(mode === 'legacy' ? {} : { transportStreamId: 'bp-stream-1', transportBaseSeq: 1 }),
            },
          });
          subscriptions.subscribe('ctrl-bp', ['sessions'], 'BackpressurePeer');
          await vi.advanceTimersByTimeAsync(0);
          expect(client.hasReliableSendProgress('ctrl-bp')).toBe(mode !== 'legacy');

          sent.length = 0;
          socket.bufferedAmount = 16 * 1024 * 1024;
          tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-bp', phase: 'completed', compactDetail: 'done' });
          tapWindowBroadcast('local-db:sessions:patched', { sessionId: 's-bp', patch: { title: 'bp-title' } });

          await vi.advanceTimersByTimeAsync(15_000);
          expect(sent).toEqual([]);
          expect(dispatchTesting.sessionActivityStageSize('ctrl-bp')).toBe(1);
          expect(dispatchTesting.sessionPatchStageSize('ctrl-bp')).toBe(1);
          expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-bp')).toBe(true);
          expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-bp')).toBe(true);

          socket.bufferedAmount = 0;
          await vi.advanceTimersByTimeAsync(5_500);

          const decoded = sent
            .filter((frame) => frame.dst === 'ctrl-bp' && frame.kind === 'push')
            .map((frame) => {
              const reliable = parseTransportPayload(frame.payload);
              return (reliable ? JSON.parse(reliable.data) : frame.payload) as { channel?: string; payload?: unknown };
            });
          expect(decoded).toContainEqual({
            channel: SESSION_ACTIVITY_CHANNEL,
            payload: { sessionId: 's-bp', phase: 'completed', compactDetail: 'done' },
          });
          expect(decoded).toContainEqual({
            channel: 'local-db:sessions:patched',
            payload: { sessionId: 's-bp', patch: { title: 'bp-title' } },
          });
          expect(dispatchTesting.sessionActivityStageSize('ctrl-bp')).toBe(0);
          expect(dispatchTesting.sessionPatchStageSize('ctrl-bp')).toBe(0);
          expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-bp')).toBe(false);
          expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-bp')).toBe(false);
          expect(diagnosticLog.warn).not.toHaveBeenCalled();
        } finally {
          unbind();
          client.stop();
          vi.useRealTimers();
        }
      },
    );

    it('驻停队列在 link-open 切到无进度回调传输且发送窗暂满时恢复有界轮询，窗口静默排空后自动送达', async () => {
      vi.useFakeTimers();
      diagnosticLog.warn.mockClear();
      let hasProgress = true;
      let queueDepth = 32;
      const pushed: Array<{ dst: string; channel: string; payload: unknown }> = [];
      let frameHandler: ((env: Envelope) => unknown | Promise<unknown>) | null = null;
      const client = {
        getStatus: () => 'online' as const,
        onFrame: (cb: (env: Envelope) => unknown | Promise<unknown>) => {
          frameHandler = cb;
          return () => {};
        },
        onInboundPeerReleased: () => () => {},
        onPeerSendProgress: () => () => {},
        sendLinkAccept: vi.fn(),
        closeLink: vi.fn(),
        canSendPush: () => true,
        hasReliableSendProgress: () => hasProgress,
        getReliableSendQueueDepth: () => queueDepth,
        sendPush: (dst: string, channel: string, payload: unknown) => {
          pushed.push({ dst, channel, payload });
        },
        sendInvokeResult: vi.fn(),
      };
      const unbind = wireInboundDispatch(client as never);
      const feed = (env: Envelope) => frameHandler?.(env);
      try {
        remoteControlEnabled = true;
        feed(subFrame('ctrl-handoff', SUB, ['sessions'], 'HandoffPeer'));
        pushed.length = 0;

        tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, { sessionId: 's-ho', phase: 'completed', compactDetail: 'done' });
        tapWindowBroadcast('local-db:sessions:patched', { sessionId: 's-ho', patch: { title: 'handoff-title' } });

        await vi.advanceTimersByTimeAsync(15_000);
        expect(pushed).toEqual([]);
        expect(dispatchTesting.sessionActivityStageSize('ctrl-handoff')).toBe(1);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-handoff')).toBe(1);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-handoff')).toBe(false);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-handoff')).toBe(false);

        hasProgress = false;
        feed({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: 'open-agent-net-handoff',
          src: 'ctrl-handoff',
          payload: { controllerName: 'HandoffPeer', protocolVersion: PROTOCOL_VERSION, appVersion: '1.0.0' },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(pushed).toEqual([]);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-handoff')).toBe(true);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-handoff')).toBe(true);

        queueDepth = 0;
        await vi.advanceTimersByTimeAsync(5_500);
        expect(pushed).toContainEqual({
          dst: 'ctrl-handoff',
          channel: SESSION_ACTIVITY_CHANNEL,
          payload: { sessionId: 's-ho', phase: 'completed', compactDetail: 'done' },
        });
        expect(pushed).toContainEqual({
          dst: 'ctrl-handoff',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 's-ho', patch: { title: 'handoff-title' } },
        });
        expect(dispatchTesting.sessionActivityStageSize('ctrl-handoff')).toBe(0);
        expect(dispatchTesting.sessionPatchStageSize('ctrl-handoff')).toBe(0);
        expect(dispatchTesting.sessionActivityStageHasActiveTimer('ctrl-handoff')).toBe(false);
        expect(dispatchTesting.sessionPatchStageHasActiveTimer('ctrl-handoff')).toBe(false);
        expect(diagnosticLog.warn).not.toHaveBeenCalled();
      } finally {
        unbind();
        vi.useRealTimers();
      }
    });
  });

  it('订阅 session:<id> → heavy 事件转发 + 横幅亮;纯 sessions 不亮横幅', () => {
    remoteControlEnabled = true;
    const changes: ActiveController[][] = [];
    setControllersChangedListener((cs) => changes.push(cs));
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame('ctrl-a', SUB, ['sessions']));
    expect(changes.at(-1)).toEqual([]);

    feed(subFrame('ctrl-a', SUB, ['session:s1'], 'MacA'));
    expect(changes.at(-1)).toEqual([{ deviceId: 'ctrl-a', name: 'MacA' }]);

    tapWindowBroadcast('maker:event', { sessionId: 's1', event: { t: 1 } });
    expect(calls.push).toContainEqual({
      dst: 'ctrl-a',
      channel: 'maker:event',
      payload: { sessionId: 's1', event: { t: 1 } },
    });
  });

  it('空 subscribe 保留 legacy wildcard，现代有效 subscribe 替换它且重复 open 不恢复', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-modern',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: ['provider-logo-kinds-v2'],
      },
    });
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'ctrl-modern', name: 'Modern' },
    ]);

    feed(subFrame('ctrl-modern', SUB, ['*', 'garbage', 'session:', 'fs-watch:']));
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'ctrl-modern', name: 'Modern' },
    ]);

    feed(subFrame('ctrl-modern', SUB, ['sessions'], 'Modern'));

    expect(dispatchTesting.getActiveControllers()).toEqual([]);
    expect(dispatchTesting.getUpdateRelaunchControllers()).toEqual([]);
    expect(dispatchTesting.controllerSupports(
      'ctrl-modern',
      'provider-logo-kinds-v2',
    )).toBe(true);

    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-modern-again',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern renamed',
        protocolVersion: 1,
        appVersion: '1.0.0',
        capabilities: ['provider-logo-kinds-v2'],
      },
    });
    expect(dispatchTesting.getActiveControllers()).toEqual([]);
    expect(dispatchTesting.getUpdateRelaunchControllers()).toEqual([]);
    expect(dispatchTesting.controllerSupports(
      'ctrl-modern',
      'provider-logo-kinds-v2',
    )).toBe(true);

    tapWindowBroadcast('local-db:sessions:created', { sessionId: 's1' });
    tapWindowBroadcast('maker:event', { sessionId: 's1', event: {} });
    expect(calls.push).toEqual([
      {
        dst: 'ctrl-modern',
        channel: 'local-db:sessions:created',
        payload: { sessionId: 's1' },
      },
    ]);

    feed({
      v: 1,
      kind: 'link-close',
      src: 'ctrl-modern',
      payload: { reason: 'user' },
    });
    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-after-disconnect',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern reconnect',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    expect(getUpdateRelaunchControllers()).toEqual([]);
    feed(subFrame('ctrl-modern', SUB, ['session:s1'], 'Modern reconnect'));
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'ctrl-modern', name: 'Modern reconnect' },
    ]);
  });

  it('modern reconnect after releasing every topic waits for a fresh subscribe', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-modern',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    feed(subFrame('ctrl-modern', SUB, ['sessions'], 'Modern'));
    feed(subFrame('ctrl-modern', UNSUB, ['sessions']));
    handleControllerOffline('ctrl-modern');

    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-modern-again',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern reconnect',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });

    tapWindowBroadcast('local-db:sessions:created', { sessionId: 's1' });
    tapWindowBroadcast('maker:event', { sessionId: 's1', event: {} });

    expect(calls.push).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
  });

  it('dropAll closes an accepted modern reconnect before explicit subscribe', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-modern', SUB, ['sessions'], 'Modern'));
    handleControllerOffline('ctrl-modern');

    feed({
      v: 1,
      kind: 'link-open',
      id: 'open-modern-again',
      src: 'ctrl-modern',
      payload: {
        controllerName: 'Modern reconnect',
        protocolVersion: 1,
        appVersion: '1.0.0',
      },
    });
    dropAllControllers(client, 'shutdown');

    expect(calls.closed).toContainEqual({
      dst: 'ctrl-modern',
      reason: 'shutdown',
    });
  });

  it('无人值守更新忽略纯 sessions viewer，但保护文件浏览和实际会话控制', () => {
    remoteControlEnabled = true;
    const changes: Array<{
      controlled: ActiveController[];
      updateBusy: ActiveController[];
    }> = [];
    setControllersChangedListener((controlled, updateBusy) =>
      changes.push({ controlled, updateBusy }),
    );
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);

    feed(subFrame('ctrl-empty', SUB, []));
    feed(subFrame('ctrl-invalid', SUB, ['*', 'garbage', 'session:', 'fs-watch:']));
    expect(getActiveControllers()).toEqual([]);

    feed(subFrame('ctrl-viewer', SUB, ['sessions'], 'Viewer'));

    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
    expect(changes.at(-1)).toEqual({ controlled: [], updateBusy: [] });

    feed(subFrame('ctrl-viewer', SUB, ['fs-watch:/repo'], 'Viewer'));
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'ctrl-viewer', name: 'Viewer' },
    ]);
    expect(changes.at(-1)).toEqual({
      controlled: [],
      updateBusy: [{ deviceId: 'ctrl-viewer', name: 'Viewer' }],
    });

    feed(subFrame('ctrl-viewer', UNSUB, ['fs-watch:/repo']));
    expect(getActiveControllers()).toEqual([]);
    expect(getUpdateRelaunchControllers()).toEqual([]);
    expect(changes.at(-1)).toEqual({ controlled: [], updateBusy: [] });

    feed(subFrame('ctrl-viewer', SUB, ['session:s1'], 'Viewer'));
    expect(getActiveControllers()).toEqual([
      { deviceId: 'ctrl-viewer', name: 'Viewer' },
    ]);
    expect(getUpdateRelaunchControllers()).toEqual([
      { deviceId: 'ctrl-viewer', name: 'Viewer' },
    ]);
    expect(changes.at(-1)).toEqual({
      controlled: [{ deviceId: 'ctrl-viewer', name: 'Viewer' }],
      updateBusy: [{ deviceId: 'ctrl-viewer', name: 'Viewer' }],
    });
  });

  it('多控制端:各只收自己订阅 session 的 push', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));
    feed(subFrame('ctrl-b', SUB, ['session:s2']));
    tapWindowBroadcast('maker:event', { sessionId: 's1', event: {} });
    expect(calls.push).toEqual([
      { dst: 'ctrl-a', channel: 'maker:event', payload: { sessionId: 's1', event: {} } },
    ]);
  });

  it('device-link strips Desktop-only plugin setup helpers without mutating local push', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));
    const payload = {
      sessionId: 's1',
      request: {
        kind: 'plugin_setup',
        requestId: 'setup-1',
        revision: 1,
        ghost: { id: 'generic-plugin', name: 'Generic plugin' },
        steps: [
          {
            id: 'api-key',
            groupId: 'credentials',
            groupMode: 'any_of',
            title: 'API key',
            description: 'Configure a key',
            phase: 'pending',
            action: {
              id: 'inline_form:opaque',
              kind: 'inline_form',
              form: {
                fields: [
                  {
                    id: 'value',
                    type: 'secret',
                    label: 'API key',
                    externalLink: { url: 'https://desktop-only.example/keys' },
                    required: true,
                    maxLength: 4096,
                  },
                ],
              },
            },
          },
        ],
      },
    };

    tapWindowBroadcast(MAKER_PUSH.INTERACTION_REQUEST, payload);

    expect(calls.push).toHaveLength(1);
    expect(calls.push[0]).toMatchObject({
      dst: 'ctrl-a',
      channel: MAKER_PUSH.INTERACTION_REQUEST,
      payload: {
        sessionId: 's1',
        request: {
          kind: 'plugin_setup',
          ghost: { id: 'generic-plugin' },
          steps: [
            {
              action: {
                kind: 'inline_form',
                form: {
                  fields: [
                    {
                      id: 'value',
                      label: 'API key',
                      required: true,
                      maxLength: 4096,
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    });
    expect(JSON.stringify(calls.push[0].payload)).not.toContain('desktop-only.example');
    expect(payload.request.steps[0].action.form.fields[0].externalLink).toEqual({
      url: 'https://desktop-only.example/keys',
    });
  });

  it.each([
    'issue_confirm',
    'rename_sessions_confirm',
    'ghost_grant_confirm',
  ])('device-link forwards a redacted Desktop-only %s live status', (kind) => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));

    tapWindowBroadcast(MAKER_PUSH.INTERACTION_REQUEST, {
      sessionId: 's1',
      request: {
        kind,
        requestId: `${kind}-1`,
        absPath: '/Users/me/private.png',
        previewDataUrl: 'data:image/png;base64,private',
      },
    });

    expect(calls.push).toHaveLength(1);
    expect(calls.push[0]).toMatchObject({
      dst: 'ctrl-a',
      channel: MAKER_PUSH.INTERACTION_REQUEST,
      payload: {
        sessionId: 's1',
        request: { kind, requestId: expect.stringMatching(/^desktop-confirm-/) },
      },
    });
    expect(JSON.stringify(calls.push[0].payload)).not.toContain('private');
    expect(JSON.stringify(calls.push[0].payload)).not.toContain(`${kind}-1`);
  });

  it('device-link keeps uniform ghost_grant_confirm IDs and omits inline previews for mobile and unknown controllers', () => {
    remoteControlEnabled = true;
    clearControllerPlatforms();
    setControllerPlatform('ctrl-desktop', 'darwin');
    setControllerPlatform('ctrl-web', 'web');
    setControllerPlatform('ctrl-mobile', 'ios');
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-desktop', SUB, ['session:s1']));
    feed(subFrame('ctrl-web', SUB, ['session:s1']));
    feed(subFrame('ctrl-mobile', SUB, ['session:s1']));
    feed(subFrame('ctrl-unknown', SUB, ['session:s1']));

    const previewDataUrl = 'data:image/png;base64,AAAA';
    const request = {
      kind: 'ghost_grant_confirm',
      remoteConfirmSupported: true,
      requestId: 'ghost-grant-1',
      ghostId: 'cindy-github',
      ghostName: 'GitHub',
      lane: 'attachments',
      items: [{ name: 'a.png', absPath: '/Users/me/a.png', size: 2048, mimeType: 'image/png', previewDataUrl }],
    };
    const withoutPreviews = {
      ...request,
      items: [{ name: 'a.png', absPath: '/Users/me/a.png', size: 2048, mimeType: 'image/png' }],
    };
    tapWindowBroadcast(MAKER_PUSH.INTERACTION_REQUEST, { sessionId: 's1', request });

    const byDst = new Map(calls.push.map((entry) => [entry.dst, entry.payload]));
    expect(byDst.get('ctrl-desktop')).toEqual({ sessionId: 's1', request });
    expect(byDst.get('ctrl-web')).toEqual({ sessionId: 's1', request });
    expect(byDst.get('ctrl-mobile')).toEqual({ sessionId: 's1', request: withoutPreviews });
    expect(byDst.get('ctrl-unknown')).toEqual({ sessionId: 's1', request: withoutPreviews });

    calls.push.length = 0;
    tapWindowBroadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: 's1',
      requestId: 'ghost-grant-1',
      reason: 'resolved',
      resolvedAs: 'allow',
    });
    const dismissedByDst = new Map(calls.push.map((entry) => [entry.dst, entry.payload]));
    for (const peer of ['ctrl-desktop', 'ctrl-web', 'ctrl-mobile', 'ctrl-unknown']) {
      expect(dismissedByDst.get(peer)).toMatchObject({ requestId: 'ghost-grant-1' });
    }
    clearControllerPlatforms();
  });

  it('device-link dismisses a Desktop-only status with its opaque request id', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));

    const sourceRequestId = createDesktopOnlyConfirmationRequestId();
    tapWindowBroadcast(MAKER_PUSH.INTERACTION_REQUEST, {
      sessionId: 's1',
      request: { kind: 'issue_confirm', requestId: sourceRequestId, draft: { title: 'private' } },
    });
    const remoteRequestId = (calls.push[0].payload as {
      request: { requestId: string };
    }).request.requestId;

    tapWindowBroadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: 's1',
      requestId: sourceRequestId,
      reason: 'resolved',
    });

    expect(calls.push[1]).toMatchObject({
      dst: 'ctrl-a',
      channel: MAKER_PUSH.INTERACTION_DISMISSED,
      payload: { sessionId: 's1', requestId: remoteRequestId, reason: 'resolved' },
    });
    expect(JSON.stringify(calls.push[1].payload)).not.toContain(sourceRequestId);
  });

  it('explicit unsubscribe removes the final remembered topic and stops the tap', () => {
    remoteControlEnabled = true;
    const { client, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['sessions']));
    expect(hasBroadcastTapListener()).toBe(true);
    feed(subFrame('ctrl-a', UNSUB, ['sessions']));
    expect(hasBroadcastTapListener()).toBe(false);
  });

  it('relay-offline queues broadcasts for active topic subscribers', () => {
    remoteControlEnabled = true;
    const { client, calls, feed, setStatus } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));
    setStatus('connecting');

    tapWindowBroadcast('local-db:messages:created', {
      sessionId: 's1',
      id: 'm1',
    });

    expect(calls.push).toEqual([]);
    expect(dispatchTesting.queuedPushesFor('ctrl-a')).toEqual([
      {
        channel: 'local-db:messages:created',
        payload: { sessionId: 's1', id: 'm1' },
        topic: 'session:s1',
      },
    ]);
  });

  it('presence-offline keeps the tap alive and queues broadcasts for remembered topics', () => {
    remoteControlEnabled = true;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['session:s1']));
    handleControllerOffline('ctrl-a');

    expect(hasBroadcastTapListener()).toBe(true);
    tapWindowBroadcast('local-db:messages:created', {
      sessionId: 's1',
      id: 'm1',
    });

    expect(calls.push).toEqual([]);
    expect(dispatchTesting.queuedPushesFor('ctrl-a')).toEqual([
      {
        channel: 'local-db:messages:created',
        payload: { sessionId: 's1', id: 'm1' },
        topic: 'session:s1',
      },
    ]);
  });

  it('开关关闭 → subscribe 帧回 REMOTE_DISABLED,不记录', () => {
    remoteControlEnabled = false;
    const { client, calls, feed } = makeFakeClient();
    wireInboundDispatch(client);
    feed(subFrame('ctrl-a', SUB, ['sessions']));
    expect(calls.invokeResult).toContainEqual({
      dst: 'ctrl-a',
      requestId: 'q-ctrl-a-sessions',
      payload: { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } },
    });
    expect(hasBroadcastTapListener()).toBe(false);
  });
});

describe('远程 set-* 持久化回流', () => {
  it('set-model 成功后注入的 persist 被以 {model} 调用', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-model', () => undefined);
    const r = await runInvoke('ctrl-a', { channel: 'maker:set-model', args: ['sess-1', 'claude-x'] });
    expect(r).toMatchObject({ ok: true });
    expect(persist).toHaveBeenCalledWith('sess-1', { model: 'claude-x' });
  });

  it('set-model 最终窗口待确认时不提前持久化 model/provider', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    const confirmation = {
      deferred: false,
      superseded: false,
      contextWindowConfirmationRequired: 272_000,
      contextTokensForConfirmation: 244_800,
    };
    registry.register('maker:set-model', () => confirmation);

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'small-pi-model', 'pi-provider'],
    });

    expect(r).toEqual({ ok: true, result: confirmation });
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([
    [{ contextTokensForConfirmation: 244_800 }],
    [{ contextWindowConfirmationRequired: '272000' }],
  ])('set-model 最终窗口确认字段不完整时也不得提前持久化 %#', async (confirmation) => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-model', () => confirmation);

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'small-pi-model', 'pi-provider'],
    });

    expect(r).toEqual({ ok: true, result: confirmation });
    expect(persist).not.toHaveBeenCalled();
  });

  it('set-model 持久化 trim 后的 providerId', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-model', () => undefined);

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'claude-x', '  anthropic  '],
    });

    expect(r).toMatchObject({ ok: true });
    expect(persist).toHaveBeenCalledWith('sess-1', {
      model: 'claude-x',
      providerId: 'anthropic',
    });
  });

  it('set-model handler 返回 superseded 时不持久化过期 model/provider', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-model', () => ({ deferred: false, superseded: true }));

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'stale-model', 'stale-provider', 7],
    });

    expect(r).toEqual({ ok: true, result: { deferred: false, superseded: true } });
    expect(persist).not.toHaveBeenCalled();
  });

  it('set-model handler 已在 session 锁内持久化时 dispatch 不重复回流', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    const response = { deferred: false, superseded: false };
    markRemoteSettingPersistedInsideHandler(response);
    const handlerResult = Object.assign(response, {
      generation: 2,
      effectiveProviderId: 'anthropic',
    });
    registry.register('maker:set-model', () => handlerResult);

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'claude-x', 'anthropic'],
    });

    expect(r).toEqual({ ok: true, result: handlerResult });
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not write back a deferred credential route after Device Link dispatch', async () => {
    type SelectionPorts = import('../maker-ipc/sessionRuntimeSelectionApply.js').SessionRuntimeSelectionPorts;
    const { createHandleSetModel } = await import('../maker-ipc/sessionRuntimeSelectionApply.js');
    const { registerSessionSetModelHandler } = await import('../maker-ipc/sessionSetModelHandler.js');
    const { createSharedTaskSettingGuard } = await import('../maker-ipc/sharedTaskSetting.js');
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../localDb/client/current.js');
    const { setSessionProvider, clearSessionProvider, getSessionProvider } =
      await import('../maker-host/session-provider-store.js');
    const { PendingCredentialSwitchService } = await import('../maker-ipc/pendingCredentialSwitch.js');
    const id = 'sess-1';
    const row = { status: 'active', agentKind: 'codex', model: 'old', providerId: 'old-source',
      effort: 'low', fastMode: false, sdkSessionId: null, contextTokens: 0, contextWindow: 0 };
    const db = { drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) } };
    setCurrentDbClient(db as never, 'fixture-owner');
    setSessionProvider(id, row.providerId);
    const runtime = { id, model: row.model, agentKind: 'codex' as const, isTurnRunning: () => true };
    const maker = { getSession: () => runtime, listActiveSessions: () => [runtime], closeSession: vi.fn(),
      getSessionMeta: async () => ({ agentKind: 'codex' }) };
    const pending = new PendingCredentialSwitchService({ maker });
    const persistSessionFields = vi.fn();
    const broadcastSessionPatched = vi.fn();
    const writeBack = vi.fn();
    const selector = createHandleSetModel(() => ({
      maker, pendingCredentialSwitchHolder: pending, agentSwitchPending: new Map(), agentSwitchDeps: {},
      assertReviewSettingsUnlocked: async () => {}, assertModelRouteUsable: async () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      getSessionDbAgentKind: () => 'codex', isSessionInTurn: () => true,
      readStoredSessionContextWindowBudget: async () => null, resolveConfiguredContextWindow: () => undefined,
      getCodexProxyAuthInjectionState: () => null, getPendingCredentialSwitchTarget: () => pending.get(id),
      getDesktopProviderService: () => ({ listProviders: async () => [] }),
      registerPendingCredentialSwitchForSession: async (_sessionId: string, target: import('../maker-ipc/pendingCredentialSwitch.js').PendingCredentialSwitchTarget) =>
        pending.register(id, { ...target, agentKind: 'codex' }),
      broadcastSessionPatched, broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      persistSessionFields, markRemoteSettingPersistedInsideHandler, log: diagnosticLog,
    } as unknown as SelectionPorts));
    setRemoteSettingsPersist(writeBack);
    const assertTrustedSender = vi.fn();
    registerSessionSetModelHandler({ handle: registry.register }, {
      isDeviceLinkInvoke, assertTrustedSender,
      apply: (...args) => selector(...args, { source: 'user', applyingUserSelectionOnSend: true }),
    });
    try {
      const result = await runInvoke('ctrl-a', { channel: 'maker:set-model', args: [id, 'next', 'next-source'] });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      expect(result.result).toMatchObject({ deferred: true });
      expect(pending.get(id)).toMatchObject({ model: 'next', providerId: 'next-source' });
      expect(assertTrustedSender).not.toHaveBeenCalled();
      expect(writeBack).not.toHaveBeenCalled();
      expect(persistSessionFields).not.toHaveBeenCalled();
      expect(getSessionProvider(id)).toBe('old-source');
      expect(broadcastSessionPatched).toHaveBeenCalledExactlyOnceWith(id, {
        agentSwitchIntent: { targetAgentKind: 'codex', model: 'next', providerId: 'next-source', effort: 'low', fastMode: false },
      });
    } finally {
      pending.clear(id); clearSessionProvider(id); clearCurrentDbClient();
    }
  });

  it('lists all missing Pi window checks and stops the remote send before changing the model', async () => {
    const { createHandleSetModel } = await import('../maker-ipc/sessionRuntimeSelectionApply.js');
    const { createSelectSameAgentModel } = await import('../maker-ipc/sessionRuntimeSelectionLanding.js');
    const { applyPendingAgentSwitchIfIdle } = await import('../maker-ipc/sessionAgentSwitchHandler.js');
    const { registerSessionSetModelHandler } = await import('../maker-ipc/sessionSetModelHandler.js');
    const { createSharedTaskSettingGuard } = await import('../maker-ipc/sharedTaskSetting.js');
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../localDb/client/current.js');
    const { setSessionProvider, clearSessionProvider, getSessionProvider } =
      await import('../maker-host/session-provider-store.js');
    type SelectionPorts = import('../maker-ipc/sessionRuntimeSelectionApply.js').SessionRuntimeSelectionPorts;
    type SwitchDeps = import('../maker-ipc/sessionAgentSwitchHandler.js').MakerSessionAgentSwitchHandlerDeps;
    const id = 'pi-window-task';
    const row = { status: 'active', agentKind: 'pi', model: 'old', providerId: 'old-source',
      effort: null, fastMode: false, sdkSessionId: 'pi-history', contextTokens: null };
    const db = { drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) } };
    const runtime = { id, model: row.model, agentKind: 'pi' as const, isTurnRunning: () => false,
      previewModelSwitch: async () => ({ action: 'hot' }), getUsageSnapshot: () => ({}), setModel: vi.fn() };
    const maker = { getSession: () => runtime, closeSession: vi.fn(), getSessionMeta: async () => row };
    const pending = new Map();
    const persistSessionFields = vi.fn();
    const deliver = vi.fn();
    const writeBack = vi.fn();
    const selector = createHandleSetModel(() => ({
      maker, agentSwitchPending: pending, agentSwitchDeps: {},
      assertReviewSettingsUnlocked: async () => {}, assertModelRouteUsable: async () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      getSessionDbAgentKind: () => 'pi', isSessionInTurn: () => false,
      readStoredSessionContextWindowBudget: async () => null, resolveConfiguredContextWindow: () => null,
      getDesktopProviderService: () => ({ listProviders: async () => [
        { id: 'next-source', connected: true, models: { pi: [{ id: 'next', efforts: [] }] } },
      ] }),
      clearPendingCredentialSwitchForSession: vi.fn(), wakeSessionInputAfterCredentialSwitch: vi.fn(),
      markRemoteSettingPersistedInsideHandler, persistSessionFields, log: diagnosticLog,
    } as unknown as SelectionPorts));
    const switchDeps = {
      getLiveSession: maker.getSession, pendingSwitches: pending, log: diagnosticLog,
      selectSameAgentModel: createSelectSameAgentModel({
        applySessionRuntimeSelection: (sessionId, model, providerId, selection, options) =>
          selector(sessionId, model, providerId, undefined, selection, options),
      }),
    } as unknown as SwitchDeps;
    setCurrentDbClient(db as never, 'fixture-owner');
    setSessionProvider(id, row.providerId);
    setRemoteSettingsPersist(writeBack);
    registerSessionSetModelHandler({ handle: registry.register }, {
      isDeviceLinkInvoke, assertTrustedSender: vi.fn(),
      apply: (...args) => selector(...args, { source: 'user' }),
    });
    registry.register('maker:send', async () => {
      await applyPendingAgentSwitchIfIdle(switchDeps, id);
      deliver();
    });
    try {
      const pick = await runInvoke('ctrl-a', { channel: 'maker:set-model', args: [id, 'next', 'next-source'] });
      expect(pick).toMatchObject({ ok: true, result: { pendingUntilSend: true } });
      expect(pending.get(id)).toMatchObject({ deviceLinkModelSelectionOrigin: 'owner', model: 'next' });
      const result = await runInvoke('ctrl-a', { channel: 'maker:send', args: [id, 'hello'] });
      if (result.ok) throw new Error('Remote send unexpectedly succeeded');
      expect(result.error).toMatchObject({ code: 'IPC_ERROR', message: expect.stringMatching(/^\[PRECONDITION_FAILED\]/) });
      expect(result.error.message).toContain('the task has no context usage reading');
      expect(result.error.message).toContain('the current context window could not be verified');
      expect(result.error.message).toContain('target model next-source/next has no verified context window');
      expect(result.error.message).toContain('Switch back to the previous model or switch models on the computer running this task.');
      expect(deliver).not.toHaveBeenCalled();
      expect(runtime.setModel).not.toHaveBeenCalled();
      expect(maker.closeSession).not.toHaveBeenCalled();
      expect(persistSessionFields).not.toHaveBeenCalled();
      expect(writeBack).not.toHaveBeenCalled();
      expect(getSessionProvider(id)).toBe(row.providerId);
    } finally {
      clearSessionProvider(id);
      clearCurrentDbClient();
    }
  });

  it('marks same-engine local intent with explicit targetAgentDeviceId=null under a remote scheduled baseline', async () => {
    const { createHandleSetModel } = await import('../maker-ipc/sessionRuntimeSelectionApply.js');
    const { createSelectSameAgentModel } = await import('../maker-ipc/sessionRuntimeSelectionLanding.js');
    const { createSharedTaskSettingGuard } = await import('../maker-ipc/sharedTaskSetting.js');
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../localDb/client/current.js');
    const { setSessionProvider, clearSessionProvider } = await import('../maker-host/session-provider-store.js');
    type SelectionPorts = import('../maker-ipc/sessionRuntimeSelectionApply.js').SessionRuntimeSelectionPorts;
    const id = 'codex-under-remote-sched';
    const remoteBaseline = JSON.stringify({
      scopeId: 'sched-same',
      agentKind: 'claude-code',
      agentDeviceId: 'remote-mac',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: false,
    });
    const row = {
      status: 'active',
      agentKind: 'codex',
      agentDeviceId: null,
      model: 'auto',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
      sdkSessionId: 'codex-1',
      contextTokens: null,
      scheduledModelBaseline: remoteBaseline,
    };
    const db = { drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) } };
    const maker = { getSession: () => null, closeSession: vi.fn(), getSessionMeta: async () => row };
    const pending = new Map<string, Record<string, unknown>>();
    const onPendingSwitchChanged = vi.fn();
    const selector = createHandleSetModel(() => ({
      maker,
      agentSwitchPending: pending,
      agentSwitchDeps: { onPendingSwitchChanged },
      assertReviewSettingsUnlocked: async () => {},
      assertModelRouteUsable: async () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      getSessionDbAgentKind: () => 'codex',
      isSessionInTurn: () => false,
      readStoredSessionContextWindowBudget: async () => null,
      resolveConfiguredContextWindow: () => null,
      getDesktopProviderService: () => ({
        listProviders: async () => [
          { id: 'openai', connected: true, models: { codex: [{ id: 'gpt-5.4', efforts: ['medium', 'high'] }] } },
        ],
      }),
      clearPendingCredentialSwitchForSession: vi.fn(),
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      markRemoteSettingPersistedInsideHandler,
      persistSessionFields: vi.fn(),
      log: diagnosticLog,
    } as unknown as SelectionPorts));
    const selectSameAgentModel = createSelectSameAgentModel({
      applySessionRuntimeSelection: (sessionId, model, providerId, selection, options) =>
        selector(sessionId, model, providerId, undefined, selection, options),
    });
    setCurrentDbClient(db as never, 'fixture-owner');
    setSessionProvider(id, row.providerId);
    try {
      const result = await selectSameAgentModel(id, {
        targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high', fastMode: false,
      }, false);
      expect(result).toMatchObject({ deferred: true, pendingUntilSend: true });
      expect(pending.get(id)).toMatchObject({
        sameAgentSelection: true,
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        targetAgentDeviceId: null,
      });
      expect(onPendingSwitchChanged).toHaveBeenCalledWith(id, expect.objectContaining({
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        agentDeviceId: null,
      }));
    } finally {
      clearSessionProvider(id);
      clearCurrentDbClient();
    }
  });

  it.each([['maker:set-permission-mode','ask'],['maker:set-plan-mode',true]])('%s commits inside the handler without a later duplicate write', async (channel,value) => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    const response = {};
    markRemoteSettingPersistedInsideHandler(response);
    registry.register(channel as string, () => response);
    const result = await runInvoke('ctrl-a', {
      channel: channel as string, args: ['sess-1', value],
    });
    expect(result).toEqual({ ok: true, result: response });
    expect(persist).not.toHaveBeenCalled();
  });

  it('set-fast-mode → {fastMode}', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-fast-mode', () => undefined);
    await runInvoke('ctrl-a', { channel: 'maker:set-fast-mode', args: ['sess-1', true] });
    expect(persist).toHaveBeenCalledWith('sess-1', { fastMode: true });
  });

  it('set-plan-mode → {planModeEnabled}', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-plan-mode', () => undefined);
    await runInvoke('ctrl-a', { channel: 'maker:set-plan-mode', args: ['sess-1', true] });
    expect(persist).toHaveBeenCalledWith('sess-1', { planModeEnabled: true });
  });

  it('set-model 等待注入 persist 完成后才返回 ok', async () => {
    let resolvePersist!: () => void;
    let resolved = false;
    const persist = vi.fn(() => new Promise<void>((resolve) => {
      resolvePersist = resolve;
    }));
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-model', () => 'runtime-ok');

    const pending = runInvoke('ctrl-a', {
      channel: 'maker:set-model',
      args: ['sess-1', 'claude-x'],
    }).then((result) => {
      resolved = true;
      return result;
    });

    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(persist).toHaveBeenCalledWith('sess-1', { model: 'claude-x' });
    expect(resolved).toBe(false);

    resolvePersist();
    await expect(pending).resolves.toEqual({ ok: true, result: 'runtime-ok' });
  });

  it('set-fast-mode persist 失败时返回 IPC_ERROR,不报告远程设置成功', async () => {
    const persist = vi.fn(async () => {
      throw new Error('db write failed');
    });
    setRemoteSettingsPersist(persist);
    registry.register('maker:set-fast-mode', () => undefined);

    const r = await runInvoke('ctrl-a', {
      channel: 'maker:set-fast-mode',
      args: ['sess-1', true],
    });

    expect(r).toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: 'db write failed' },
    });
  });

  it('非 set-* channel 不触发 persist', async () => {
    const persist = vi.fn();
    setRemoteSettingsPersist(persist);
    registry.register('maker:list-active', () => []);
    await runInvoke('ctrl-a', { channel: 'maker:list-active', args: [] });
    expect(persist).not.toHaveBeenCalled();
  });

  it('未注入 persist 时 set-model 仍正常(no-op 回流)', async () => {
    registry.register('maker:set-model', () => undefined);
    const r = await runInvoke('ctrl-a', { channel: 'maker:set-model', args: ['sess-1', 'm'] });
    expect(r).toMatchObject({ ok: true });
  });
});


describe('remote subscription data reads', () => {
  it.each([
    ['maker:usage:claude-subscription', setRemoteClaudeSubscriptionUsageReader],
    ['maker:usage:xai-subscription', setRemoteXaiSubscriptionUsageReader],
  ] as const)('%s uses the local reader with the selected account after authorization', async (channel, setReader) => {
    const reader = vi.fn(async () => ({ fiveHour: { utilization: 12 } }));
    const ipcHandler = vi.fn(() => { throw new Error('Untrusted synthetic sender'); });
    registry.register(channel, ipcHandler);
    setReader(reader);
    await expect(runInvoke('ctrl', { channel, args: ['account-2'] })).resolves.toEqual({
      ok: true, result: { providerId: 'account-2', fiveHour: { utilization: 12 } },
    });
    expect(reader).toHaveBeenCalledWith('account-2');
    await runInvoke('ctrl', { channel, args: ['account-2', true] });
    expect(reader).toHaveBeenLastCalledWith('account-2', { fresh: true });
    expect(ipcHandler).not.toHaveBeenCalled();
    reader.mockClear();
    await expect(runInvoke('ctrl', { channel, args: [42] })).resolves.toMatchObject({ ok: false, error: { code: 'IPC_ERROR', message: expect.stringContaining('[INVALID_PARAMS]') } });
    expect(reader).not.toHaveBeenCalled();
    remoteControlEnabled = false;
    await expect(runInvoke('ctrl', { channel, args: ['account-2'] })).resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });
    expect(reader).not.toHaveBeenCalled();
    remoteControlEnabled = true;
    revokedControllers = ['ctrl'];
    await expect(runInvoke('ctrl', { channel, args: ['account-2'] })).resolves.toMatchObject({ ok: false, error: { code: 'ACCESS_REVOKED' } });
    expect(reader).not.toHaveBeenCalled();
  });
});

type F23Grant = {
  id: string; group: string; controller: string; providerId: string;
  agentKind: 'codex'; model: string; fastPolicyRequired: boolean; remainingMs: number;
};

function f23Grant(id: string, controller: string): F23Grant {
  return { id, group: 'openai', controller, providerId: 'openai', agentKind: 'codex',
    model: 'model', fastPolicyRequired: false, remainingMs: 1_800_000 };
}

function f23Prepare(src: string, grant: F23Grant) {
  return runInvoke(src, { channel: PROVIDER_GROUP_REMOTE_CHANNEL,
    args: [{ action: 'continuity-prepare', grant }] });
}

function f23ContinuityRequest(
  action: 'continuity-inspect' | 'continuity-admit', id: string, owner: string, sessionId: string,
) {
  return { channel: PROVIDER_GROUP_REMOTE_CHANNEL,
    args: [{ action, id, ownerDeviceId: owner, sessionId }] };
}

function f23Executor() {
  return createGroupContinuityExecutor({
    capture: (origin, controller) => {
      const controlGeneration = remoteControlAccessGeneration();
      const originAccess = deviceAccessGeneration(origin);
      const controllerAccess = deviceAccessGeneration(controller);
      return () => controlGeneration === remoteControlAccessGeneration()
        && originAccess === deviceAccessGeneration(origin)
        && controllerAccess === deviceAccessGeneration(controller)
        && isControllerAccessAllowed(origin) && isControllerAccessAllowed(controller);
    },
    inspect: async () => ({ running: 0, fastPolicyRequired: false }),
    bindFast: async () => undefined,
    wall: Date.now,
    mono: () => performance.now(),
  });
}

function f23SetHandler(executor: ReturnType<typeof createGroupContinuityExecutor>) {
  setProviderGroupRemoteHandler({
    handle: (controller, raw) => executor.handle(controller, raw),
    decorateProviderList: (result) => result,
    sharedGroupSize: () => null,
  });
}

describe('F2-3 dispatch permission observation', () => {
  beforeEach(() => {
    remoteControlEnabled = true;
    revokedControllers = [];
    syncRemoteControlAccessGeneration();
  });

  it('fences a retained grant when the real invoke gate observes remote control off', async () => {
    const executor = f23Executor();
    f23SetHandler(executor);
    const owner = 'f23-owner-off', controller = 'f23-ctrl-off';
    const retainedId = 'f23-off-retained';
    try {
      await expect(f23Prepare(owner, f23Grant(retainedId, controller))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', retainedId, owner, 'before')))
        .resolves.toMatchObject({ ok: true, result: { id: retainedId } });

      remoteControlEnabled = false;
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', retainedId, owner, 'while-off')))
        .resolves.toMatchObject({ ok: false, error: { code: 'REMOTE_DISABLED' } });

      remoteControlEnabled = true;
      const replay = await runInvoke(controller,
        f23ContinuityRequest('continuity-admit', retainedId, owner, 'after-restore'));
      expect(replay.ok).toBe(false);
      expect(replay).toMatchObject({ error: { message: expect.stringContaining('ACCESS_REVOKED') } });

      const freshId = 'f23-off-fresh';
      await expect(f23Prepare(owner, f23Grant(freshId, controller))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', freshId, owner, 'fresh')))
        .resolves.toMatchObject({ ok: true, result: { id: freshId } });
      const neighborId = 'f23-off-neighbor';
      await expect(f23Prepare(owner, f23Grant(neighborId, 'f23-ctrl-off-neighbor'))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke('f23-ctrl-off-neighbor',
        f23ContinuityRequest('continuity-admit', neighborId, owner, 'neighbor')))
        .resolves.toMatchObject({ ok: true, result: { id: neighborId } });
    } finally {
      setProviderGroupRemoteHandler(null);
    }
  });

  it('fences only the revoked controller observed by the wire admission gate', async () => {
    const executor = f23Executor();
    f23SetHandler(executor);
    const owner = 'f23-owner-revoked', controller = 'f23-ctrl-revoked', neighbor = 'f23-ctrl-neighbor';
    const retainedId = 'f23-revoked-retained', neighborId = 'f23-revoked-neighbor';
    try {
      await expect(f23Prepare(owner, f23Grant(retainedId, controller))).resolves.toMatchObject({ ok: true });
      await expect(f23Prepare(owner, f23Grant(neighborId, neighbor))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', retainedId, owner, 'before')))
        .resolves.toMatchObject({ ok: true, result: { id: retainedId } });
      await expect(runInvoke(neighbor, f23ContinuityRequest('continuity-admit', neighborId, owner, 'before-neighbor')))
        .resolves.toMatchObject({ ok: true, result: { id: neighborId } });

      const generationBefore = deviceAccessGeneration(controller);
      revokedControllers = [controller];
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      feed({ v: 1, kind: 'invoke', id: 'f23-revoked-denied-1', src: controller,
        payload: f23ContinuityRequest('continuity-admit', retainedId, owner, 'while-revoked') });
      await vi.waitFor(() => expect(calls.invokeResult).toContainEqual(expect.objectContaining({
        dst: controller, requestId: 'f23-revoked-denied-1',
        payload: expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'ACCESS_REVOKED' }) }),
      })));

      feed({ v: 1, kind: 'invoke', id: 'f23-revoked-denied-2', src: controller,
        payload: f23ContinuityRequest('continuity-admit', retainedId, owner, 'repeat-revoked') });
      await vi.waitFor(() => expect(calls.invokeResult).toContainEqual(expect.objectContaining({
        dst: controller, requestId: 'f23-revoked-denied-2',
        payload: expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'ACCESS_REVOKED' }) }),
      })));

      revokedControllers = [];
      feed({ v: 1, kind: 'invoke', id: 'f23-revoked-replay', src: controller,
        payload: f23ContinuityRequest('continuity-admit', retainedId, owner, 'after-restore') });
      await vi.waitFor(() => expect(calls.invokeResult.some(row => row.requestId === 'f23-revoked-replay')).toBe(true));
      const replayResult = calls.invokeResult.find(row => row.requestId === 'f23-revoked-replay')!;
      expect(replayResult.payload).toMatchObject({ ok: false, error: {
        message: expect.stringContaining('ACCESS_REVOKED') } });
      expect(deviceAccessGeneration(controller)).toBe(generationBefore + 1);

      await expect(runInvoke(neighbor, f23ContinuityRequest('continuity-admit', neighborId, owner, 'neighbor-after')))
        .resolves.toMatchObject({ ok: true, result: { id: neighborId } });
      const freshId = 'f23-revoked-fresh';
      await expect(f23Prepare(owner, f23Grant(freshId, controller))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', freshId, owner, 'fresh')))
        .resolves.toMatchObject({ ok: true, result: { id: freshId } });
    } finally {
      setProviderGroupRemoteHandler(null);
    }
  });

  it('fences a retained grant when link-open observes remote control off before the poll', async () => {
    const executor = f23Executor();
    f23SetHandler(executor);
    const owner = 'f23-owner-link', controller = 'f23-ctrl-link';
    const retainedId = 'f23-link-retained';
    try {
      await expect(f23Prepare(owner, f23Grant(retainedId, controller))).resolves.toMatchObject({ ok: true });
      await expect(runInvoke(controller, f23ContinuityRequest('continuity-admit', retainedId, owner, 'before')))
        .resolves.toMatchObject({ ok: true, result: { id: retainedId } });
      remoteControlEnabled = false;
      const { client, calls, feed } = makeFakeClient();
      wireInboundDispatch(client);
      feed({ v: 1, kind: 'link-open', id: 'f23-link-open', src: controller,
        payload: { controllerName: 'controller', protocolVersion: 1, appVersion: '1.0.0' } });
      expect(calls.linkAccept).toHaveLength(0);
      remoteControlEnabled = true;
      const replay = await runInvoke(controller,
        f23ContinuityRequest('continuity-admit', retainedId, owner, 'after-link-open'));
      expect(replay.ok).toBe(false);
      expect(replay).toMatchObject({ error: { message: expect.stringContaining('ACCESS_REVOKED') } });
    } finally {
      setProviderGroupRemoteHandler(null);
    }
  });
});
