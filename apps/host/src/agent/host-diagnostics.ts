import type { HostDiagnosticsLogArgs, HostDiagnosticsToolCallbacks } from '@cindy/mcps';

export function createHostDiagnosticsCallbacks(ports: {
  current(): boolean;
  deviceId(): string | null | undefined;
  readPluginStatus(pluginId?: string): Promise<object>;
  readLogs(options: Omit<HostDiagnosticsLogArgs, 'device'>): Promise<object>;
}): HostDiagnosticsToolCallbacks {
  const refuse = (device: string | undefined): Record<string, unknown> | null => {
    if (!ports.current()) return { ok: false, errorCode: 'NOT_AUTHORIZED', message: 'Host account is not ready.' };
    const target = device?.trim();
    if (!target || target === 'local' || target === ports.deviceId()) return null;
    return {
      ok: false,
      errorCode: 'REMOTE_UNSUPPORTED',
      message: '当前宿主尚不支持作为发起端跨电脑查询诊断（目标电脑在线也一样）；重连或升级目标电脑均无效。',
      scope: 'remote',
      deviceId: target,
    };
  };
  return {
    crossDeviceAvailable: false,
    getPluginRuntimeStatus: async ({ device, pluginId }) =>
      refuse(device) ?? { ...(await ports.readPluginStatus(pluginId)), scope: 'local' },
    readHostLogs: async ({ device, ...options }) =>
      refuse(device) ?? { ...(await ports.readLogs(options)), scope: 'local' },
  };
}
