import { beforeAll, describe, expect, it } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';
import {
  classifyOutboxCreationFailure,
  connectionHealthCopy,
  connectionRecoverySyncRetryDelayMs,
  connectionIssueHint,
  connectionIssueTitle,
  describeRemoteComposerBlockingError,
  describeNewSessionError,
  describeRemoteError,
  describeOutboxEnqueueRefusal,
  formatRemoteError,
  humanizeOutboxFailureError,
  humanizeRemoteError,
  isAutoRecoveringRemoteError,
  isSessionRunningRemoteError,
  newSessionErrorFromOutbox,
  newSessionErrorFromRoute,
  newSessionErrorFromSubmit,
  OutboxCreationError,
  relayStatusHint,
  relayStatusLabel,
} from '@/device-link/remoteStatus';
import { ensureLocaleResources, i18n } from '@/i18n';
import { knownMobileDeviceName } from '@/device-link/deviceName';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('remoteStatus', () => {
  it('explains a slow computer without calling it offline, and lets a confirmed offline state win', () => {
    const online = { network: 'available', status: 'online', issue: null } as const;
    expect(connectionHealthCopy({ ...online, deviceSlow: true })).toEqual({
      title: '连接较慢，正在重试', hint: '当前网络较慢，连上后会自动同步。',
    });
    expect(connectionHealthCopy({ ...online, deviceSlow: true, deviceDisconnected: true })?.title)
      .toBe(i18n.t('deviceLink.cachedHistory.title'));
    expect(connectionHealthCopy(online)).toBeNull();
    expect(connectionHealthCopy({ ...online, network: 'unavailable', deviceSlow: true })).toBeNull();
  });
  it('localizes nested Harness errors without exposing the technical fallback', async () => {
    const previousLanguage = i18n.language;
    try {
      for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"]) {
        await i18n.changeLanguage(locale);
        const error = new DeviceLinkError('IPC_ERROR' as never, '[SSH_HARNESS_SWITCH_UNSUPPORTED] SSH diagnostic');
        expect(humanizeRemoteError(error)).toBe(i18n.t('session.remoteError.SSH_HARNESS_SWITCH_UNSUPPORTED'));
        expect(formatRemoteError(error)).toContain('SSH diagnostic');
      }
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
  it('backs repeated connection recovery syncs off and caps the delay', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(connectionRecoverySyncRetryDelayMs))
      .toEqual([900, 1_800, 3_600, 7_200, 14_400, 28_800, 30_000]);
    expect(connectionRecoverySyncRetryDelayMs(20)).toBe(30_000);
  });

  it('names known enqueue refusals and keeps an unknown write result ambiguous', () => {
    expect(describeOutboxEnqueueRefusal(new Error('session is not active'))).toBe('这个任务当前无法接收消息。');
    expect(describeOutboxEnqueueRefusal(new Error('[NOT_FOUND] Session task-1 not found')))
      .toBe(i18n.t('deviceLink.remoteError.notFound'));
    expect(describeOutboxEnqueueRefusal(new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support teammate tasks')))
      .toBe('这台电脑暂不支持向这个任务发送这类消息。');
    expect(describeOutboxEnqueueRefusal(new Error('[INVALID_PARAMS] invalid files')))
      .toBe('这条消息有无效内容，电脑未接收。');
    expect(describeOutboxEnqueueRefusal(new Error('[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_CLEARED: stale')))
      .toBe('任务已清空或正在清空，消息仍保存在本机。');
    expect(describeOutboxEnqueueRefusal(new Error('[NOT_FOUND] Session does not exist'))).toBeUndefined();
    expect(describeOutboxEnqueueRefusal(new DeviceLinkError('ACCESS_REVOKED', 'access changed'))).toBeUndefined();
    expect(describeOutboxEnqueueRefusal(new DeviceLinkError('INVOKE_TIMEOUT', 'reply lost'))).toBeUndefined();
  });

  it('labels relay status', () => {
    expect(relayStatusLabel('online')).toBe('Relay 已连接');
    expect(relayStatusLabel('connecting')).toBe('正在连接 Relay');
    expect(relayStatusLabel('stopped')).toBe('Relay 未连接');
  });

  it('renders deterministic sync hints', () => {
    expect(relayStatusHint('online', new Date(2026, 0, 1, 3, 4, 5).getTime())).toBe('上次同步 03:04:05');
    expect(relayStatusHint('connecting', null)).toContain('自动重新订阅');
  });

  it('maps common remote errors to actionable copy', () => {
    expect(describeRemoteError('[REMOTE_DISABLED] disabled')).toContain('关闭允许远程控制');
    expect(describeRemoteError("[CHANNEL_NOT_ALLOWED] channel 'x'")).toContain('版本不支持');
    expect(describeRemoteError('[ACCESS_REVOKED] revoked')).toContain('撤销手机访问权限');
    expect(describeRemoteError('[NOT_CONNECTED] offline')).toBe(i18n.t('session.screen.networkReconnecting'));
    expect(describeRemoteError('unknown failure')).toBe(i18n.t('deviceLink.remoteError.unclassified'));
    expect(describeRemoteError('[NOT_FOUND] Session does not exist')).toBe(i18n.t('deviceLink.remoteError.notFound'));
    expect(describeRemoteError('REMOTE_WORKDIR_NOT_FOUND missing folder')).not.toBe(i18n.t('deviceLink.remoteError.notFound'));
  });

  it('says the app on the other computer is not running', () => {
    const direct = Object.assign(new Error('CINDY_UPSTREAM_DISCONNECTED'), { code: 'IPC_ERROR' });
    const agent = '[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=abc; channel=maker:remote-agent:v1';
    expect(i18n.t('deviceLink.remoteError.appNotRunning')).toBe('这台电脑上的 Cindy 没有运行，请在那台电脑上打开。');
    expect(humanizeRemoteError(direct)).toBe('这台电脑上的 Cindy 没有运行，请在那台电脑上打开。');
    expect(describeRemoteError('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED')).toBe('这台电脑上的 Cindy 没有运行，请在那台电脑上打开。');
    expect(describeRemoteError(agent)).toBe('运行 Agent 的电脑上的 Cindy 没有运行，请在那台电脑上打开。');
  });

  it('keeps the copy for an upgrading, offline or silent computer', () => {
    for (const marker of ['CINDY_APP_UPGRADING', 'CINDY_DAEMON_UPGRADING', '[INVOKE_TIMEOUT] timed out']) {
      expect(describeRemoteError(marker)).toBe(i18n.t('deviceLink.remoteError.transient'));
    }
    expect(describeRemoteError('[DEVICE_OFFLINE] offline')).toBe(i18n.t('session.menu.aiRenameOffline'));
    expect(describeRemoteError('[DEVICE_UNRESPONSIVE] open')).toBe(i18n.t('deviceLink.deviceUnresponsiveHint'));
  });

  it('describes Expo Android DNS failure in the connection banner language', () => {
    const error = 'fetch failed: java.net.UnknownHostException: Unable to resolve host "relay.example.invalid": No address associated with hostname';
    expect(describeRemoteError(error)).toBe(i18n.t('deviceLink.remoteError.transient'));
  });

  it('preserves structured remote error codes for banner classification', () => {
    const text = formatRemoteError(new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device'));
    expect(text).toBe('[ACCESS_REVOKED] access revoked by target device');
    expect(describeRemoteError(text)).toContain('撤销手机访问权限');

    expect(formatRemoteError(Object.assign(new Error('remote disabled'), { code: 'REMOTE_DISABLED' }))).toBe(
      '[REMOTE_DISABLED] remote disabled',
    );
    expect(formatRemoteError(new Error('[NOT_CONNECTED] offline'))).toBe('[NOT_CONNECTED] offline');
  });

  it('renders the no-engine refusal in the current language, including after restoring draft state', async () => {
    const error = new DeviceLinkError('IPC_ERROR' as never, '[PRECONDITION_FAILED] binary_not_ready: No Agent engine is available');
    const raw = formatRemoteError(error);
    const recovered = { creationError: raw };
    const previousLanguage = i18n.language;
    try {
      for (const language of ['zh-CN', 'en']) {
        await i18n.changeLanguage(language);
        const description = i18n.t('deviceLink.agentAuth.engineMissing');
        expect(describeNewSessionError(raw)).toBe(description);
        expect(describeNewSessionError(recovered)).toBe(i18n.t('session.screen.createFailedNotice', { message: description }));
        expect(humanizeRemoteError(error)).toBe(description);
      }
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
    const closedApp = '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED';
    const closedAppCopy = i18n.t('deviceLink.remoteError.appNotRunning');
    expect(describeNewSessionError(closedApp)).toBe(closedAppCopy);
    expect(describeNewSessionError(newSessionErrorFromSubmit(new Error(closedApp), 'host', 'Tower'))).toBe(closedAppCopy);
    const otherPrecondition = '[PRECONDITION_FAILED] another precondition';
    expect(describeNewSessionError(otherPrecondition)).toBe(otherPrecondition);
  });

  it('uses the failed request’s computer from the route, saved draft or submit', () => {
    const creationError = '[IPC_ERROR] [PRECONDITION_FAILED] binary_not_ready: No engine';
    const route = newSessionErrorFromRoute({
      creationError: [creationError], deviceId: 'route-host', deviceName: 'Route Tower',
    });
    const restored = newSessionErrorFromOutbox({
      error: creationError, deviceId: 'saved-host', creation: { deviceName: 'Saved Tower' },
    });
    const submitted = newSessionErrorFromSubmit(
      Object.assign(new Error('[PRECONDITION_FAILED] binary_not_ready: No engine'), { code: 'IPC_ERROR' }),
      'active-host', 'Submit Tower',
    );
    const expected = (name: string) => i18n.t('deviceLink.agentAuth.engineMissingOnDevice', { deviceName: name });
    expect(describeNewSessionError(route!)).toBe(
      i18n.t('session.screen.createFailedNotice', { message: expected('Route Tower') }),
    );
    expect(describeNewSessionError(restored!)).toBe(
      i18n.t('session.screen.createFailedNotice', { message: expected('Saved Tower') }),
    );
    expect(describeNewSessionError(submitted)).toBe(expected('Submit Tower'));
  });

  it('only uses a known computer name in remote guidance', () => {
    ensureLocaleResources('ja');
    const otherLocaleLabel = i18n.getResource('ja', 'common', 'devices.cloudCompanion.unknownDevice');
    expect(typeof otherLocaleLabel).toBe('string');
    for (const label of [null, '  ', ' fixture-host ', 'another computer', otherLocaleLabel]) {
      expect(knownMobileDeviceName('fixture-host', label)).toBeUndefined();
    }
    expect(knownMobileDeviceName('fixture-host', ' Fixture Tower ')).toBe('Fixture Tower');
  });

  it('shows general Pi recovery and identifies the menu as a desktop app option', async () => {
    await i18n.changeLanguage('en');
    try {
      const creationError = '[IPC_ERROR] [PRECONDITION_FAILED] pi_selection_invalid: Could not create the task.';
      const text = describeNewSessionError({ creationError, deviceName: 'Fixture Tower', recovered: false });
      expect(text).toContain('The selected Pi version is unavailable on Fixture Tower');
      expect(text).toContain('Restore a working Pi version on that computer.');
      expect(text).toContain('In the desktop app, use Settings → About → Manage Pi version.');
      expect(text).not.toContain('Install an engine');
      expect(describeNewSessionError({ creationError, deviceName: 'Fixture Tower' }))
        .toBe(i18n.t('session.screen.createFailedNotice', { message: text }));
      const unnamed = describeNewSessionError(creationError);
      expect(unnamed).toContain('on the remote computer');
      expect(unnamed).toContain('In the desktop app, use Settings → About → Manage Pi version.');
    } finally {
      await i18n.changeLanguage('zh-CN');
    }
  });

  it.each([
    '[NOT_CONNECTED] offline',
    '[IPC_ERROR] [PRECONDITION_FAILED] Agent runtime is not ready',
    '[IPC_ERROR] [PRECONDITION_FAILED] MODEL_VISIBILITY_NOT_READY',
    '[IPC_ERROR] [PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP',
  ])('leaves the non-engine refusal unchanged: %s', error => {
    expect(describeNewSessionError({ creationError: error, deviceName: 'Fixture Tower', recovered: false })).toBe(error);
  });

  it('recognizes a host refusal because the task is still running', () => {
    expect(isSessionRunningRemoteError(
      new DeviceLinkError('IPC_ERROR' as never, '[SESSION_RUNNING] Session s1 is running a turn'),
    )).toBe(true);
    expect(isSessionRunningRemoteError(
      Object.assign(new Error('Session s1 has background activity'), { code: 'SESSION_RUNNING' }),
    )).toBe(true);
    expect(isSessionRunningRemoteError(
      new DeviceLinkError('IPC_ERROR' as never, '[NOT_FOUND] Message 不存在或不可删除'),
    )).toBe(false);
    expect(isSessionRunningRemoteError(new DeviceLinkError('NOT_CONNECTED', 'offline'))).toBe(false);
  });

  it('keeps the composer writable for automatic recovery, but blocks deterministic failures', () => {
    for (const error of [
      '[NOT_CONNECTED] offline',
      '[DEVICE_OFFLINE] target unavailable',
      '[LINK_NOT_OPEN] reopening',
      '[INVOKE_TIMEOUT] timed out',
      '[DEVICE_UNRESPONSIVE] circuit open',
      '[SESSION_REFERENCE_OFFLINE] target unavailable',
      '[REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE] dedupe state unavailable',
    ]) {
      expect(isAutoRecoveringRemoteError(error), error).toBe(true);
      expect(describeRemoteComposerBlockingError(error), error).toBeNull();
    }

    const deliveryUnknown = new DeviceLinkError('NOT_CONNECTED', 'ack may be lost');
    deliveryUnknown.inFlight = true;
    expect(isAutoRecoveringRemoteError(deliveryUnknown)).toBe(true);

    expect(describeRemoteComposerBlockingError('[ACCESS_REVOKED] revoked'))
      .toContain('撤销手机访问权限');
    expect(describeRemoteComposerBlockingError('[REMOTE_DISABLED] disabled'))
      .toContain('关闭允许远程控制');
    expect(describeRemoteComposerBlockingError("[CHANNEL_NOT_ALLOWED] channel 'x'"))
      .toContain('版本不支持');
    expect(describeRemoteComposerBlockingError(null)).toBeNull();
    expect(describeRemoteComposerBlockingError('unknown failure')).toBeNull();
    expect(describeRemoteComposerBlockingError('OUTBOX_STORAGE_INVALID')).toBeNull();
    expect(describeRemoteComposerBlockingError('[BAD_REQUEST] nope')).toBeNull();
  });

  it('localizes Stop connection recovery errors without dropping their structured classification', async () => {
    const previousLanguage = i18n.language;
    try {
      for (const locale of ['en', 'ja', 'ko', 'zh-TW'] as const) {
        await i18n.changeLanguage(locale);
        expect(describeRemoteError('[DEVICE_OFFLINE]')).toBe(i18n.t('session.menu.aiRenameOffline'));
        expect(describeRemoteError('[NOT_CONNECTED]')).toBe(i18n.t('session.screen.networkReconnecting'));
        expect(humanizeRemoteError(
          Object.assign(new Error('target unavailable'), { code: 'DEVICE_OFFLINE' }),
        )).toBe(i18n.t('session.menu.aiRenameOffline'));
        expect(humanizeRemoteError(
          Object.assign(new Error('relay reconnecting'), { code: 'NOT_CONNECTED' }),
        )).toBe(i18n.t('session.screen.networkReconnecting'));
      }
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it('localizes every connection issue kind', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('en');
      expect(connectionIssueTitle('auth-failed')).toBe('Sign-in expired');
      expect(connectionIssueHint('replaced')).toContain('replaced elsewhere');
      expect(connectionIssueTitle('too-many-connections')).toBe('Too many connections');
      expect(connectionIssueHint('version-mismatch')).toContain('Update to the latest version');
      expect(connectionIssueTitle('unstable')).toBe('Connection keeps dropping');
      expect(connectionIssueTitle('device-removed')).toBe('Device removed');
      expect(connectionIssueHint('device-removed')).toContain('Rejoin');
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});

it('old phone localizes the precondition sent in the existing IPC_ERROR envelope', () => {
  const error = new DeviceLinkError('IPC_ERROR' as never, '[PRECONDITION_FAILED] synthetic diagnostic');
  expect(humanizeRemoteError(error)).toBe(i18n.t('deviceLink.remoteError.preconditionFailed'));
});

it('localizes busy-archive precondition refusals distinctly from generic precondition errors', async () => {
  const error = new DeviceLinkError('IPC_ERROR' as never, `[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
  const previousLanguage = i18n.language;
  try {
    await i18n.changeLanguage('zh-CN');
    expect(humanizeRemoteError(error)).toBe(i18n.t('deviceLink.remoteError.taskBusyArchiveBlocked'));
    expect(humanizeRemoteError(error)).not.toBe(i18n.t('deviceLink.remoteError.preconditionFailed'));

    await i18n.changeLanguage('en');
    expect(humanizeRemoteError(error)).toBe(i18n.t('deviceLink.remoteError.taskBusyArchiveBlocked'));
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});

describe('outbox retryability, creation failure classification, and error humanization', () => {
  it('treats retryable upload errors, FILE_PEER_* codes, and wrapped causes as auto-recovering', () => {
    const retryableUpload = Object.assign(new Error('附件上传超时'), { retryable: true });
    expect(isAutoRecoveringRemoteError(retryableUpload)).toBe(true);
    expect(isAutoRecoveringRemoteError(new Error('outer', { cause: retryableUpload }))).toBe(true);
    expect(isAutoRecoveringRemoteError(Object.assign(new Error('peer timeout'), { code: 'FILE_PEER_TIMEOUT' }))).toBe(true);
    expect(isAutoRecoveringRemoteError('[FILE_PEER_UNAVAILABLE] peer offline')).toBe(true);
    expect(isAutoRecoveringRemoteError({ status: 0, code: 'AGENT_NET_NETWORK_ERROR' })).toBe(true);
    expect(isAutoRecoveringRemoteError({ status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' })).toBe(true);
    expect(isAutoRecoveringRemoteError({ status: 403, code: 'AGENT_NET_IDENTITY_REFUSED' })).toBe(false);
    expect(isAutoRecoveringRemoteError(new Error('HTTP 403 Forbidden'))).toBe(false);
  });

  it('classifies OutboxCreationError and host creation failure strings accurately', () => {
    expect(classifyOutboxCreationFailure(new OutboxCreationError('worktree', 'branch exists'))).toBe('worktree');
    expect(classifyOutboxCreationFailure(new OutboxCreationError('auth', 'no credentials'))).toBe('auth');
    expect(classifyOutboxCreationFailure(new OutboxCreationError('model', 'model disabled'))).toBe('model');
    expect(classifyOutboxCreationFailure('codex not authenticated: no_oauth')).toBe('auth');
    expect(classifyOutboxCreationFailure('[MODEL_UNAVAILABLE] gpt-x')).toBe('model');
    expect(classifyOutboxCreationFailure('ENOENT: workingDir missing')).toBe('workspace');
    expect(classifyOutboxCreationFailure('unexpected error')).toBe('other');
  });

  it('humanizes raw DEVICE_UNRESPONSIVE and BACKPRESSURE strings without leaking codes or device hashes', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('en');
      const unresponsive = '[DEVICE_UNRESPONSIVE] target device 11f475869c086c258c678a30a57c2a4c75c7e2d3a8c3e264e03e37fdc817c8dc is unresponsive (circuit open)';
      const backpressure = '[BACKPRESSURE] request expired before socket write within 10000ms';
      const humanizedUnresponsive = humanizeOutboxFailureError(unresponsive);
      const humanizedBackpressure = humanizeOutboxFailureError(backpressure);
      expect(humanizedUnresponsive).toBe(i18n.t('deviceLink.deviceUnresponsiveHint'));
      expect(humanizedUnresponsive).not.toContain('DEVICE_UNRESPONSIVE');
      expect(humanizedUnresponsive).not.toContain('11f475869');
      expect(humanizedBackpressure).toBe(i18n.t('deviceLink.remoteError.transient'));
      expect(humanizedBackpressure).not.toContain('BACKPRESSURE');
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});
