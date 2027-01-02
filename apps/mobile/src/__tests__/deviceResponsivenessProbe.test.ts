import { describe, expect, it } from 'vitest';
import { focusRecoverySession } from '@/device-link/foregroundRecovery';
import {
  DeviceLinkError,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  probeSharedTaskHost,
  REMOTE_INVOKE_ALLOWLIST,
  sharedTaskGuestPeer,
  sharedTaskHostPeer,
  type DeviceLinkErrorCode,
} from '@cindy/device-link';
import {
  acquireDeviceSendSlot,
  BREAKER_NEUTRAL_INVOKE_CHANNELS,
  buildDeviceResponsivenessProbeArgs,
  classifyDeviceSendFailure,
  classifyDeviceSendSuccess,
  classifyLinkOpenFailure,
  DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
  expediteDeviceResponsivenessProbe,
  isDeviceProbeDue,
  resetDeviceResponsivenessTracking,
  settleDeviceSend,
  unresponsiveDevicesStore,
} from '@/device-link/unresponsiveDevicesStore';

it('gives the focused device one immediate DB check without allowing normal requests or skipping failed probe backoff', () => {
  resetDeviceResponsivenessTracking();
  const leave = focusRecoverySession('pc', 'shown');
  try {
    for (const id of ['pc', 'other']) {
      for (let i = 0; i < 3; i++) settleDeviceSend(id, acquireDeviceSendSlot(id), 'timeout');
    }
    expect(isDeviceProbeDue('other')).toBe(false);
    expect(isDeviceProbeDue('pc')).toBe(true);
    expect(() => acquireDeviceSendSlot('pc')).toThrow(/unresponsive/);
    const probe = acquireDeviceSendSlot('pc', undefined, { allowProbe: true });
    expect(probe.decision).toBe('probe');
    expect(() => acquireDeviceSendSlot('pc', undefined, { allowProbe: true })).toThrow(/unresponsive/);
    settleDeviceSend('pc', probe, 'timeout');
    expect(isDeviceProbeDue('pc')).toBe(false);
    expect(unresponsiveDevicesStore.has('pc')).toBe(true);
  } finally {
    leave();
    resetDeviceResponsivenessTracking();
  }
});

it('publishes an immediately usable probe slot, keeps the circuit open on a handshake and ignores late timeouts after proof', () => {
  resetDeviceResponsivenessTracking();
  const leave = focusRecoverySession('pc', 'active');
  const changes: boolean[] = [];
  const off = unresponsiveDevicesStore.subscribe(() => changes.push(isDeviceProbeDue('pc')));
  try {
    const old = acquireDeviceSendSlot('pc');
    for (let i = 0; i < 3; i++) settleDeviceSend('pc', acquireDeviceSendSlot('pc'), 'timeout');
    expect(changes).toEqual([true]);
    const probe = () => acquireDeviceSendSlot('pc', undefined, { allowProbe: true });
    settleDeviceSend('pc', probe(), 'inconclusive');
    expect(unresponsiveDevicesStore.has('pc')).toBe(true);
    settleDeviceSend('pc', probe(), classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true));
    settleDeviceSend('pc', old, 'timeout');
    for (let i = 0; i < 2; i++) settleDeviceSend('pc', acquireDeviceSendSlot('pc'), 'timeout');
    expect(changes).toEqual([true, false]);
    expect(unresponsiveDevicesStore.has('pc')).toBe(false);
  } finally {
    off();
    leave();
    resetDeviceResponsivenessTracking();
  }
});

it('keeps delegated hosts on their existing probe schedule even while focused', () => {
  resetDeviceResponsivenessTracking();
  const id = sharedTaskHostPeer('11111111-1111-4111-8111-111111111111', 'host-1');
  const leave = focusRecoverySession(id, 'active');
  try {
    for (let i = 0; i < 3; i++) settleDeviceSend(id, acquireDeviceSendSlot(id), 'timeout');
    expect(unresponsiveDevicesStore.has(id)).toBe(true);
    expect(isDeviceProbeDue(id)).toBe(false);
  } finally {
    leave();
    resetDeviceResponsivenessTracking();
  }
});

describe('DEVICE_RESPONSIVENESS_PROBE_CHANNEL 契约', () => {
  it('探测通道在 allowlist 内(被控端不会以 CHANNEL_NOT_ALLOWED 拒绝)', () => {
    expect(REMOTE_INVOKE_ALLOWLIST).toContain(DEVICE_RESPONSIVENESS_PROBE_CHANNEL);
  });

  it('探测通道不是 dispatch 在 runInvoke 之前特判的通道(review P1:必须穿过 IPC/DB 路径)', () => {
    expect(DEVICE_RESPONSIVENESS_PROBE_CHANNEL).not.toBe(DL_SUBSCRIBE_CHANNEL);
    expect(DEVICE_RESPONSIVENESS_PROBE_CHANNEL).not.toBe(DL_UNSUBSCRIBE_CHANNEL);
    expect(DEVICE_RESPONSIVENESS_PROBE_CHANNEL.startsWith('local-db:')).toBe(true);
  });

  it('探测参数是最小读:limit=1且不加载全部置顶会话', () => {
    expect(buildDeviceResponsivenessProbeArgs()).toEqual([1, 'all', { includePinned: false }]);
    expect(buildDeviceResponsivenessProbeArgs()).not.toBe(buildDeviceResponsivenessProbeArgs());
  });
});

it('does not count a pre-delivery rejection as silence or proof of a healthy business handler', () => {
  const id = 'clock-skew';
  const expired = new DeviceLinkError('INVOKE_TIMEOUT', 'expired');
  expired.expiredBeforeDelivery = true;
  for (let i = 0; i < 3; i++) {
    settleDeviceSend(id, acquireDeviceSendSlot(id), classifyDeviceSendFailure(expired));
  }
  expect(unresponsiveDevicesStore.has(id)).toBe(false);
  for (let i = 0; i < 3; i++) settleDeviceSend(id, acquireDeviceSendSlot(id), 'timeout');
  expect(unresponsiveDevicesStore.has(id)).toBe(true);
  expediteDeviceResponsivenessProbe(id);
  const probe = acquireDeviceSendSlot(id, undefined, { allowProbe: true });
  settleDeviceSend(id, probe, classifyDeviceSendFailure(expired));
  expect(unresponsiveDevicesStore.has(id)).toBe(true);
  resetDeviceResponsivenessTracking();
});

it('counts requests held before write by an unacknowledging peer once per shared failure', () => {
  const id = 'held-by-peer';
  const held = (sharedFailure?: object) => {
    const error = new DeviceLinkError('BACKPRESSURE', 'request expired before socket write within 10000ms');
    error.inFlight = false;
    error.awaitingPeerAckMs = 30_000;
    if (sharedFailure) error.sharedFailure = sharedFailure;
    return error;
  };
  const settleFailure = (error: DeviceLinkError) => {
    settleDeviceSend(id, acquireDeviceSendSlot(id), classifyDeviceSendFailure(error), error);
  };
  resetDeviceResponsivenessTracking();
  try {
    for (let i = 0; i < 4; i++) {
      settleFailure(new DeviceLinkError('BACKPRESSURE', 'local remote invoke queue is full'));
    }
    expect(unresponsiveDevicesStore.has(id)).toBe(false);

    const shared = held();
    for (let i = 0; i < 4; i++) settleFailure(held(shared));
    expect(unresponsiveDevicesStore.has(id)).toBe(false);

    for (let i = 0; i < 2; i++) settleFailure(held());
    expect(unresponsiveDevicesStore.has(id)).toBe(true);
  } finally {
    resetDeviceResponsivenessTracking();
  }
});

describe('classifyDeviceSendSuccess(成功回包 → 熔断信号分类)', () => {
  it('dispatch 特判通道(media / voice)成功按不定论,不作恢复证据(review P1)', () => {
    expect([...BREAKER_NEUTRAL_INVOKE_CHANNELS].sort()).toEqual([
      'device-link:media:fetch',
      'device-link:voice:call',
      'device-link:voice:credential-sync',
      'device-link:voice:dictionary-learning',
      'device-link:voice:transcribe',
    ]);
    for (const channel of BREAKER_NEUTRAL_INVOKE_CHANNELS) {
      expect(classifyDeviceSendSuccess(channel)).toBe('inconclusive');
    }
  });

  it('代表性探测与业务 DB 通道的成功仍是有效恢复证据(闭合态)', () => {
    expect(classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL)).toBe('responded');
    expect(classifyDeviceSendSuccess('local-db:messages:list')).toBe('responded');
    expect(classifyDeviceSendSuccess('maker:send')).toBe('responded');
    expect(classifyDeviceSendSuccess('file-browser:remote-op')).toBe('responded');
  });

  it('持有探测席位时只有指定探测通道能关熔断(review P1:纯内存 IPC handler 不算)', () => {
    expect(classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true)).toBe('responded');
    expect(classifyDeviceSendSuccess('maker:list-agent-commands', true)).toBe('inconclusive');
    expect(classifyDeviceSendSuccess('local-db:messages:list', true)).toBe('inconclusive');
    expect(classifyDeviceSendSuccess('maker:list-agent-commands', false)).toBe('responded');
  });
});

describe('共享任务的探测成功', () => {
  const shareId = '11111111-1111-4111-8111-111111111111';
  const host = sharedTaskHostPeer(shareId, 'host-1');
  const served = (deviceId: string) => ({ deviceId, servedOnOpenLink: true });

  it('共享任务探测实际使用的通道能证明房主已恢复', async () => {
    const channels: string[] = [];
    await probeSharedTaskHost(host, {
      isCurrent: () => true,
      get: async () => ({ sharedTaskId: shareId, sessionId: 'task', status: 'active' }),
      openLink: async () => undefined,
      invoke: async (channel) => { channels.push(channel); return null as never; },
    });
    expect(channels.map((channel) => classifyDeviceSendSuccess(channel, true, served(host)))).toEqual(['responded']);
  });

  it.each([
    ['房主拒绝了读取，或链接已关闭', 'local-db:sessions:get', { deviceId: host, servedOnOpenLink: false }],
    ['换成其他读取通道', 'local-db:messages:list', served(host)],
    ['换成普通电脑的探测通道', DEVICE_RESPONSIVENESS_PROBE_CHANNEL, served(host)],
    ['换成纯内存通道', 'maker:list-agent-commands', served(host)],
    ['目标是普通电脑', 'local-db:sessions:get', served('host-1')],
    ['目标是共享任务的访客', 'local-db:sessions:get', served(sharedTaskGuestPeer(shareId, 'member-1', 'phone'))],
  ] as const)('%s时不算恢复', (_name, channel, reply) => {
    expect(classifyDeviceSendSuccess(channel, true, reply)).toBe('inconclusive');
  });

  it('普通电脑的探测不受新增条件影响', () => {
    expect(classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true, { deviceId: 'host-1', servedOnOpenLink: false })).toBe('responded');
  });
});

describe('classifyLinkOpenFailure(openLink 失败 → 熔断信号分类)', () => {
  const err = (code: DeviceLinkErrorCode) => new DeviceLinkError(code, code);

  it('终态 relay 应答(开关关闭 / 不在线 / 版本不符)按真实应答关熔断(review P1)', () => {
    expect(classifyLinkOpenFailure(err('REMOTE_DISABLED'))).toBe('responded');
    expect(classifyLinkOpenFailure(err('DEVICE_OFFLINE'))).toBe('responded');
    expect(classifyLinkOpenFailure(err('VERSION_MISMATCH'))).toBe('responded');
  });

  it('传输层失败维持不定论,超时仍计失败', () => {
    expect(classifyLinkOpenFailure(err('NOT_CONNECTED'))).toBe('inconclusive');
    expect(classifyLinkOpenFailure(err('LINK_NOT_OPEN'))).toBe('inconclusive');
    expect(classifyLinkOpenFailure(err('INVOKE_TIMEOUT'))).toBe('timeout');
    expect(classifyLinkOpenFailure(new Error('boom'))).toBe('inconclusive');
  });
});

describe('expediteDeviceResponsivenessProbe(新传输就绪时立即允许探测但不跳过真实 RPC 验活)', () => {
  it('开启探测窗口后保持熔断打开，直到指定探测通道收到真实回包才关断', () => {
    resetDeviceResponsivenessTracking();
    const deviceId = 'dev-studio-probe';
    for (let i = 0; i < 3; i++) {
      const slot = acquireDeviceSendSlot(deviceId);
      settleDeviceSend(deviceId, slot, 'timeout');
    }
    expect(unresponsiveDevicesStore.has(deviceId)).toBe(true);
    expect(isDeviceProbeDue(deviceId)).toBe(false);

    expect(expediteDeviceResponsivenessProbe(deviceId)).toBe(true);
    expect(unresponsiveDevicesStore.has(deviceId)).toBe(true);
    expect(isDeviceProbeDue(deviceId)).toBe(true);

    const probeSlot = acquireDeviceSendSlot(deviceId, undefined, { allowProbe: true });
    expect(probeSlot.decision).toBe('probe');
    settleDeviceSend(deviceId, probeSlot, classifyDeviceSendSuccess(DEVICE_RESPONSIVENESS_PROBE_CHANNEL, true));
    expect(unresponsiveDevicesStore.has(deviceId)).toBe(false);
    resetDeviceResponsivenessTracking();
  });
});
