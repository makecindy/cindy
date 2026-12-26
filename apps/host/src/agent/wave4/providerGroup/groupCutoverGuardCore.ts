import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';

export const GROUP_CUTOVER_GUARD_NOTES = {
  approvalWindows: '远控建链成功后要写 provider-share-approval-windows.json 的 watches，桌面属主侧分享与出站管理也写同一份，单写方要等 7b 分享切换一起定。7a 在发出网络请求前就拒绝经 Host 的远控建链（remote-manage → manage-share → create-link），桌面仍是这份文件唯一的写入方；其余远控管理动作不写这份文件，照常放行。',
  approvalWatch: '建链被拒后不会走到登记 watch 的回调；这个回调在 7a 里也一律拒绝，防止以后改动绕过前置拒绝时悄悄写文件。',
} as const;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function isRemoteShareLinkCreate(raw: unknown): boolean {
  const command = record(raw);
  if (command?.action !== 'remote-manage') return false;
  const request = record(command.request);
  if (request?.action !== 'manage-share') return false;
  return record(request.command)?.action === 'create-link';
}

export function refuseUntilShareCutover(raw: unknown): void {
  if (isRemoteShareLinkCreate(raw)) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Creating a share link on another computer moves to this computer with the sharing update');
  }
}

export function refuseApprovalWatch(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Share approval windows stay with the desktop until the sharing update');
}
