import { describe, expect, it } from 'vitest';
import {
  DeviceLinkError,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  type DeviceLinkErrorCode,
} from '@cindy/device-link';
import {
  BREAKER_NEUTRAL_INVOKE_CHANNELS,
  buildDeviceResponsivenessProbeArgs,
  classifyDeviceSendSuccess,
  classifyLinkOpenFailure,
  DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
} from '@/device-link/unresponsiveDevicesStore';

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
