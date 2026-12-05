/**
 * 测试价值
 * - 生产入口与可观察结果：createProcessPushSender 决定词典同步、插件同步与 SSH
 *   通告等进程级推送走内嵌 client 还是独立守护进程桥。
 * - Bug／规则依据：接管后内嵌 client 已停止，sendPush 变静默 no-op；这些生产者在
 *   dispatch 之外，必须改走守护进程桥，否则升级中断远桌的能力换来推送丢失。
 * - 现有覆盖缺口：此前没有任何用例覆盖进程级推送的传输选择。
 * - 最小失败输入：已接管时仍调用内嵌 client（或未接管时误发守护进程桥）。
 * - tier：unit（纯函数，无 I/O）。
 */
import { describe, expect, it, vi } from 'vitest';
import { createProcessPushSender } from '../processPush.js';

describe('process-level Device Link push routing', () => {
  it('uses the embedded client while Desktop owns the edge', () => {
    const sendViaRemoteDaemon = vi.fn(() => true);
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => false,
      sendViaRemoteDaemon,
      sendEmbedded,
    });

    send('device-b', 'device-link:voice-dictionary:v1', { version: 1 });

    expect(sendEmbedded).toHaveBeenCalledExactlyOnceWith(
      'device-b', 'device-link:voice-dictionary:v1', { version: 1 },
    );
    expect(sendViaRemoteDaemon).not.toHaveBeenCalled();
  });

  it('uses the daemon bridge once the independent daemon owns the edge', () => {
    const sendViaRemoteDaemon = vi.fn(() => true);
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => true,
      sendViaRemoteDaemon,
      sendEmbedded,
    });

    send('device-b', 'plugin-sync:v1', { kind: 'state' });

    expect(sendViaRemoteDaemon).toHaveBeenCalledExactlyOnceWith(
      'device-b', 'plugin-sync:v1', { kind: 'state' },
    );
    expect(sendEmbedded).not.toHaveBeenCalled();
  });

  it('does not fall back to the stopped embedded client when the daemon bridge is unavailable', () => {
    const sendEmbedded = vi.fn();
    const send = createProcessPushSender({
      isDelegatedToLiveDaemon: () => true,
      sendViaRemoteDaemon: () => false,
      sendEmbedded,
    });

    send('device-b', 'device-link:ssh-access:announce', { online: true });

    expect(sendEmbedded).not.toHaveBeenCalled();
  });
});
