import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  appNotRunningTarget,
  DEVICE_LINK_MEDIA_FETCH_CHANNEL,
  DEVICE_LINK_VOICE_CREDENTIAL_SYNC_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL,
  DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL,
  MOBILE_REMOTE_INVOKE_CHANNELS,
  PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS,
  TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE,
  connectionIssueHint,
  connectionIssueTitle,
  describeAgentAuthError,
  describeRemoteError,
  formatRemoteError,
  humanizeRemoteError,
  isAccessRevokedRemoteError,
  isDeviceUnresponsiveRemoteError,
  isPreconditionFailedRemoteError,
  isTaskBusyArchiveBlockedError,
  isMobileRemoteInvokeChannel,
  isTransientRemoteError,
  relayStatusHint,
  relayStatusLabel,
  patchSessionWithDeleteTarget,
  withTransientRemoteRetry,
} from '../deviceLinkContract.js';

const noSleep = async () => {};

describe('device-link shared contract', () => {
  it.each([
    ['[INVALID_PARAMS] field not allowed in patch-meta: deleteTarget', true],
    ['[PRECONDITION_FAILED] This follow-up is now an independent task.', false],
    ['[INVOKE_TIMEOUT] result unknown', false],
  ] as const)('retries a follow-up close only after a definitive old-host rejection (%s)', async (message, retries) => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce({ status: 'deleted' });
    const closing = patchSessionWithDeleteTarget({ status: 'deleted' }, 'side-chat', invoke);
    if (retries) {
      await expect(closing).resolves.toEqual({ status: 'deleted' });
      expect(invoke.mock.calls).toEqual([[{ status: 'deleted', deleteTarget: 'side-chat' }], [{ status: 'deleted' }]]);
    } else {
      await expect(closing).rejects.toThrow(message);
      expect(invoke).toHaveBeenCalledExactlyOnceWith({ status: 'deleted', deleteTarget: 'side-chat' });
    }
  });

  it('documents mobile remote invoke channels and media special channels', () => {
    expect(DEVICE_LINK_MEDIA_FETCH_CHANNEL).toBe('device-link:media:fetch');
    expect(DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL).toBe('device-link:voice:transcribe');
    expect(DEVICE_LINK_VOICE_CREDENTIAL_SYNC_CHANNEL).toBe('device-link:voice:credential-sync');
    expect(DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL).toBe('device-link:voice:dictionary-learning');
    expect(DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL).toBe(
      'device-link:voice:dictionary:snapshot',
    );
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).not.toContain('maker:companion-cloud:merge-cindy');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).not.toContain('maker:companion-cloud:merge');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:send');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:switch-session-agent');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:get-session-agent-switch-intent');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:input:compact');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('local-db:conversations:search');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('local-db:messages:around-client-id');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:message:delete');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:get-session-tree');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:navigate-session-tree');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:schedule:create-from-template');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:schedule:delete-run');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:usage:codex-rate-limits');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:usage:codex-rate-limit-reset');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:get-new-maker-worktree-branch-pref');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('maker:apply-new-maker-worktree-branch-pref');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('worktree:list-branches');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('worktree:discard-precreated');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('worktree:cancel-precreated');
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).not.toContain(DEVICE_LINK_VOICE_CREDENTIAL_SYNC_CHANNEL);
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain(DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL);
    expect(MOBILE_REMOTE_INVOKE_CHANNELS).toContain('text-file:read-preview');
    expect(isMobileRemoteInvokeChannel('maker:send')).toBe(true);
    expect(isMobileRemoteInvokeChannel('local-db:messages:nav-index')).toBe(true);
    expect(isMobileRemoteInvokeChannel('auth:logout')).toBe(false);
  });

  it('labels relay status and maps remote errors to actionable copy', () => {
    expect(relayStatusLabel('online')).toBe('Relay 已连接');
    expect(relayStatusHint('online', new Date(2026, 0, 1, 3, 4, 5).getTime())).toBe('上次同步 03:04:05');
    expect(relayStatusHint('connecting', null)).toContain('自动重新订阅');

    expect(describeRemoteError('[REMOTE_DISABLED] disabled')).toContain('关闭允许远程控制');
    expect(describeRemoteError("[CHANNEL_NOT_ALLOWED] channel 'x'")).toContain('版本不支持');
    expect(describeRemoteError('[ACCESS_REVOKED] revoked')).toContain('撤销手机访问权限');
    expect(describeRemoteError('[NOT_CONNECTED] offline')).toContain('稍后重新同步');
    expect(describeRemoteError('[VERSION_MISMATCH] server v2 client v1')).toContain('升级 App');
    expect(describeRemoteError('[PAYLOAD_TOO_LARGE] frame exceeds limit')).toContain('内容过大');
    expect(describeRemoteError('[MEDIA_FETCH_FAILED] oss upload failed')).toContain('获取电脑端文件失败');
    expect(describeRemoteError('[VOICE_TRANSCRIBE_FAILED] asr error')).toContain('语音转写失败');
    expect(describeRemoteError('[LINK_NOT_OPEN] no link')).toContain('控制链路已断开');
    expect(describeRemoteError('[PRECONDITION_FAILED] OFFER_EXPIRED: expired')).toContain('重新确认');
    expect(describeRemoteError('[PRECONDITION_FAILED] ACCOUNT_CHANGED: changed')).toContain('账号或工作区');
    expect(describeRemoteError(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`)).toContain('仍在运行');
    expect(describeRemoteError('[INTERNAL] relay crashed')).toContain('远程调用失败');
    expect(describeRemoteError('[INTERNAL] relay crashed')).toContain('[INTERNAL] relay crashed');
    expect(describeRemoteError('unknown failure')).toBe('unknown failure');
  });

  it('detects structured and encoded precondition failures', () => {
    expect(isPreconditionFailedRemoteError(
      Object.assign(new Error('offer expired'), { code: 'PRECONDITION_FAILED' }),
    )).toBe(true);
    expect(isPreconditionFailedRemoteError(
      new Error('[PRECONDITION_FAILED] OFFER_EXPIRED: refresh usage'),
    )).toBe(true);
    expect(isPreconditionFailedRemoteError(new Error('[INTERNAL] failed'))).toBe(false);
  });

  it('recognizes busy-archive precondition refusals across wire and IPC envelopes', () => {
    expect(isTaskBusyArchiveBlockedError(
      new Error(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`),
    )).toBe(true);
    expect(isTaskBusyArchiveBlockedError(
      new Error(`Error invoking remote method 'local-db:sessions:patch-meta': Error: [PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`),
    )).toBe(true);
    expect(isTaskBusyArchiveBlockedError(
      Object.assign(new Error(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`), { code: 'IPC_ERROR' }),
    )).toBe(true);
    expect(isTaskBusyArchiveBlockedError(
      Object.assign(new Error(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE), { code: 'PRECONDITION_FAILED' }),
    )).toBe(true);
    expect(isTaskBusyArchiveBlockedError(
      new Error('[PRECONDITION_FAILED] ACCOUNT_CHANGED: changed'),
    )).toBe(false);
    expect(isTaskBusyArchiveBlockedError(
      Object.assign(new Error(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE), { code: 'INTERNAL' }),
    )).toBe(false);
  });

  it('maps agent not-authenticated errors to guidance copy', () => {
    expect(describeAgentAuthError('claude-code not authenticated: no_key'))
      .toContain('还没有配置可用的 API Key');
    expect(describeAgentAuthError('claude-code not authenticated: no_key'))
      .toContain('设置 → 模型供应商');
    expect(describeAgentAuthError('claude-code not authenticated: no_key')).toContain('Cindy');
    expect(describeAgentAuthError('claude-code not authenticated: no_key')).not.toContain('XDMaker');
    expect(describeAgentAuthError('claude-code not authenticated: no_key')).toContain('Claude');
    expect(describeAgentAuthError('codex not authenticated: no_credentials'))
      .toContain('尚未登录 Codex');
    expect(describeAgentAuthError('codex not authenticated: oauth_not_bound'))
      .toContain('已断开或未授权给当前账号');
    expect(describeAgentAuthError('codex not authenticated: oauth_not_bound'))
      .toContain('重新连接');
    expect(describeAgentAuthError('pi not authenticated: no_key')).toContain('API Key');
    expect(describeAgentAuthError('pi not authenticated: no_key')).toContain('Pi');
    expect(describeAgentAuthError('claude-code not authenticated: no_oauth')).toContain('账号授权');
    expect(describeAgentAuthError('claude-code not authenticated: no_encryption')).toContain('安全存储');
    expect(describeAgentAuthError('claude-code not authenticated: proxy_not_ready')).toContain('稍候重试');
    expect(describeAgentAuthError('codex not authenticated: oauth_invalidated_refresh'))
      .toContain('（oauth_invalidated_refresh）');
    expect(describeAgentAuthError('[IPC_ERROR] claude-code not authenticated: no_key'))
      .toContain('API Key');
    expect(describeAgentAuthError('unknown failure')).toBeNull();
    expect(describeAgentAuthError('')).toBeNull();
    expect(describeAgentAuthError(null)).toBeNull();
    expect(describeRemoteError('claude-code not authenticated: no_key')).toContain('API Key');
  });

  it('maps connection issue kinds to actionable copy', () => {
    expect(connectionIssueTitle('auth-failed')).toBe('登录已失效');
    expect(connectionIssueHint('auth-failed')).toContain('重新登录');
    expect(connectionIssueTitle('device-removed')).toBe('设备已移除');
    expect(connectionIssueHint('device-removed')).toBe('请退出后重新登录，以重新加入设备列表。');
    expect(connectionIssueTitle('replaced')).toContain('顶替');
    expect(connectionIssueHint('too-many-connections')).toContain('断开其它设备');
    expect(connectionIssueHint('version-mismatch')).toContain('升级到最新版本');
    expect(connectionIssueTitle('unstable')).toContain('反复断开');
    expect(connectionIssueHint('unstable')).toContain('本机');
  });

  it('keeps connection issue kinds aligned with the device-link source contract', () => {
    const issueKinds = (path: string) => {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8');
      const union = source.match(/export type DeviceLinkConnectionIssueKind\s*=([^;]+);/);
      expect(union).not.toBeNull();
      return [...union![1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
    };
    expect(issueKinds('../deviceLinkContract.ts')).toEqual(issueKinds('../../../device-link/src/client.ts'));
  });

  it('preserves structured remote error codes and access revoked classification', () => {
    expect(formatRemoteError(Object.assign(new Error('access revoked by target device'), { code: 'ACCESS_REVOKED' })))
      .toBe('[ACCESS_REVOKED] access revoked by target device');
    expect(formatRemoteError(Object.assign(new Error('remote disabled'), { code: 'REMOTE_DISABLED' })))
      .toBe('[REMOTE_DISABLED] remote disabled');
    expect(formatRemoteError(new Error('[NOT_CONNECTED] offline'))).toBe('[NOT_CONNECTED] offline');

    expect(isAccessRevokedRemoteError(Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }))).toBe(true);
    expect(isAccessRevokedRemoteError(new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'))).toBe(true);
    expect(isAccessRevokedRemoteError(Object.assign(new Error('disabled'), { code: 'REMOTE_DISABLED' }))).toBe(false);
  });

  it('humanizes unknown errors for user-facing alerts', () => {
    expect(humanizeRemoteError(Object.assign(new Error('not online within 1500ms'), { code: 'NOT_CONNECTED' })))
      .toBe('网络或被控端暂时不可用，可以稍后重新同步。');
    expect(humanizeRemoteError(Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' })))
      .toContain('撤销手机访问权限');
    expect(humanizeRemoteError(new Error('找不到这个任务所属电脑，请重新同步后再试。')))
      .toBe('找不到这个任务所属电脑，请重新同步后再试。');
    expect(humanizeRemoteError('plain failure')).toBe('plain failure');
  });

  it('classifies transient errors and retries only those failures', async () => {
    expect(isTransientRemoteError(new Error('DbClient not ready'))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('client is not ready'), { code: 'NOT_CONNECTED' }))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('link is reopening'), { code: 'LINK_NOT_OPEN' }))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('buffer is full'), { code: 'BACKPRESSURE' }))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('target offline'), { code: 'DEVICE_OFFLINE' }))).toBe(true);
    expect(isTransientRemoteError('[DEVICE_LINK_TIMEOUT] no result')).toBe(true);
    expect(isTransientRemoteError('[DEVICE_LINK_BUSY] queue full')).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('请求超时，请稍后重试'), { code: 'REQUEST_TIMEOUT' }))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('网络连接不可用'), { code: 'NETWORK_UNAVAILABLE' }))).toBe(true);
    expect(isTransientRemoteError(new TypeError('Network request failed'))).toBe(true);
    expect(isTransientRemoteError(Object.assign(new Error('remote disabled'), { code: 'REMOTE_DISABLED' }))).toBe(false);
    expect(isTransientRemoteError("[CHANNEL_NOT_ALLOWED] channel 'x' not allowed")).toBe(false);
    expect(isTransientRemoteError(new Error('unexpected'))).toBe(false);
    expect(isTransientRemoteError(
      Object.assign(new Error('target device dev-1 is unresponsive (circuit open)'), { code: 'DEVICE_UNRESPONSIVE' }),
    )).toBe(false);
    expect(isTransientRemoteError('[DEVICE_UNRESPONSIVE] target device dev-1 is unresponsive')).toBe(false);

    const op = vi.fn()
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockRejectedValueOnce(Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValueOnce('ok');

    await expect(withTransientRemoteRetry(op, { sleep: noSleep })).resolves.toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);

    const permanent = vi.fn().mockRejectedValue(new Error('[REMOTE_DISABLED] remote control disabled'));
    await expect(withTransientRemoteRetry(permanent, { sleep: noSleep })).rejects.toThrow('remote control disabled');
    expect(permanent).toHaveBeenCalledTimes(1);

    const unresponsive = vi.fn().mockRejectedValue(
      Object.assign(new Error('target device dev-1 is unresponsive (circuit open)'), { code: 'DEVICE_UNRESPONSIVE' }),
    );
    await expect(withTransientRemoteRetry(unresponsive, { sleep: noSleep })).rejects.toThrow('unresponsive');
    expect(unresponsive).toHaveBeenCalledTimes(1);

    const gatedNotConnected = vi.fn().mockRejectedValue(
      Object.assign(new Error('[DEVICE_LINK_NOT_CONNECTED] not connected to relay'), { code: 'NOT_CONNECTED' }),
    );
    await expect(
      withTransientRemoteRetry(gatedNotConnected, {
        sleep: noSleep,
        maxAttempts: 3,
        shouldRetry: (err) => !(err instanceof Error && err.message.includes('NOT_CONNECTED')),
      }),
    ).rejects.toThrow('NOT_CONNECTED');
    expect(gatedNotConnected).toHaveBeenCalledTimes(1);
  });

  it.each(PEER_APP_UNAVAILABLE_REMOTE_ERROR_MARKERS)(
    'treats the keepalive service refusal %s like an offline peer on desktop and mobile',
    (marker) => {
      const rendererForm = new Error(`Error invoking remote method 'device-link:invoke': Error: ${marker}`);
      const mobileForm = new Error(marker);
      const envelopeForm = Object.assign(new Error(marker), { code: 'IPC_ERROR' });
      for (const error of [rendererForm, mobileForm, envelopeForm]) {
        expect(isTransientRemoteError(error)).toBe(true);
        expect(humanizeRemoteError(error)).toBe('网络或被控端暂时不可用，可以稍后重新同步。');
      }
      expect(isTransientRemoteError(`[REMOTE_DISABLED] ${marker}`)).toBe(false);
    },
  );

  it.each([
    { windowMs: 3_000, attempts: 5, outcome: 'ok' },
    { windowMs: 6_000, attempts: 6, outcome: 'ok' },
    { windowMs: 25_000, attempts: 6, outcome: 'CINDY_APP_UPGRADING' },
  ])('bounds retries against a peer upgrading for $windowMs ms', async ({ windowMs, attempts, outcome }) => {
    let nowMs = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    };
    const op = vi.fn(async () => {
      if (nowMs < windowMs) throw new Error("Error invoking remote method 'device-link:invoke': Error: CINDY_APP_UPGRADING");
      return 'ok';
    });
    const settled = await withTransientRemoteRetry(op, { sleep }).catch((error: Error) => error.message);
    expect(settled === 'ok' ? 'ok' : settled.replace(/^.*Error: /, '')).toBe(outcome);
    expect(op).toHaveBeenCalledTimes(attempts);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(6_750);
  });

  it('recognizes device-unresponsive breaker fast-fails and maps them to readable copy', () => {
    expect(isDeviceUnresponsiveRemoteError(
      Object.assign(new Error('target device dev-1 is unresponsive (circuit open)'), { code: 'DEVICE_UNRESPONSIVE' }),
    )).toBe(true);
    expect(isDeviceUnresponsiveRemoteError('[DEVICE_UNRESPONSIVE] target device dev-1 is unresponsive')).toBe(true);
    expect(isDeviceUnresponsiveRemoteError(new Error('[DEVICE_UNRESPONSIVE] fast fail'))).toBe(true);
    expect(isDeviceUnresponsiveRemoteError(new Error('unexpected'))).toBe(false);
    expect(isDeviceUnresponsiveRemoteError(Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }))).toBe(false);
    expect(describeRemoteError('[DEVICE_UNRESPONSIVE] target device dev-1 is unresponsive'))
      .toBe('电脑端未响应，正在自动重试，请稍后再试。');
  });
});

describe('appNotRunningTarget', () => {
  it.each([
    ['CINDY_UPSTREAM_DISCONNECTED', 'peer'],
    ['[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED', 'peer'],
    ['同步失败：CINDY_UPSTREAM_DISCONNECTED', 'peer'],
    [new Error("Error invoking remote method 'x': Error: CINDY_UPSTREAM_DISCONNECTED"), 'peer'],
    [{ code: 'IPC_ERROR', message: 'CINDY_UPSTREAM_DISCONNECTED' }, 'peer'],
    [{ code: 'CINDY_UPSTREAM_DISCONNECTED' }, 'peer'],
    ['[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=abc', 'agent'],
    ['[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_unknown] [SHARED_TASK_CODE_APP_NOT_RUNNING] failed', 'agent'],
    ['CINDY_UPSTREAM_DISCONNECTED_EXTRA', null],
    ['OLD_CINDY_UPSTREAM_DISCONNECTED', null],
    ['ENOENT: /tmp/CINDY_UPSTREAM_DISCONNECTED', null],
    ['Cannot open CINDY_UPSTREAM_DISCONNECTED.txt', null],
    ['[IPC_ERROR] CINDY_APP_UPGRADING', null],
    [null, null],
  ] as const)('classifies %s as %s', (error, target) => {
    expect(appNotRunningTarget(error)).toBe(target);
  });
});
