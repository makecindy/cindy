import {
  parseRemoteDesktopForceStopReply,
  parseRemoteDesktopSessionsReply,
  parseRemoteDesktopStandaloneLockReply,
  REMOTE_DESKTOP_CHANNEL,
} from '@cindy/device-link';
import type { AppActionHandlers } from '../../shared/appActions/define';
import type { devicesActions } from '../../shared/appActions/devices';
import type { CloudComputerPowerAction } from '../../shared/cloudComputer';
import type { DeviceLinkWolPowerAction } from '../../shared/deviceLinkIpc';
import type { DeviceSharePolicy, DeviceShareView } from '../../shared/deviceShare';
import type { SelfHostedRelayCommand, SelfHostedRelayState } from '../../shared/selfHostedRelay';
import type { SshAccessLocalState } from '../../shared/sshAccess';
import { getAccountActions } from '@/contexts/accountActions';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createOperationId } from '@/features/cloud-computers/operationId';
import { deleteLinkedDevice, renameLinkedDevice } from '@/features/device-link/deviceMutations';
import { notifyDeviceSharesChanged } from '@/features/device-link/useDeviceShares';
import { getDeviceCustomIcon, setDeviceCustomIcon } from '@/features/remote-device/deviceIconStore';
import { forgetSeenDevice } from '@/features/remote-device/deviceSeenRegistry';
import { isUnsupportedControlError, remoteControlErrorMessage } from '@/features/remote-device/remoteControlErrors';
import {
  resetUnreadableAgentNetCredentials,
  setRemoteConnectionOnlyEncrypted,
  setRemoteConnectionV2Enabled,
} from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { extractIpcError } from '@/utils/ipcError';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

const api = () => window.electronAPI;
const link = () => api().deviceLink;

async function readRemoteControl() {
  const state = await link().getState();
  return {
    remoteControl: state.remoteControlEnabled,
    remoteTerminal: link().setRemoteTerminalEnabled ? state.remoteTerminalEnabled === true : 'not-available',
    remotePower: link().setRemotePowerControlEnabled && !api().hostSettings?.hostOwned
      ? state.remotePowerControlEnabled === true : 'not-available',
    linkStatus: state.linkStatus,
    connectionIssue: state.connectionIssue,
    identityConflict: Boolean(state.identityConflict),
    anotherInstanceOwnsConnection: state.standby,
    controlledBy: state.controlledBy,
    revokedControllers: state.revokedControllers,
    notControlledByThisComputer: state.disabledControlDeviceIds,
  };
}

async function requireLocalApp(connectionId: string) {
  return (await api().localAgent.connections()).find(item => item.id === connectionId)
    ?? unavailable('没有找到这个本机应用连接。');
}

function unattendedService() {
  return (!api().hostSettings?.hostOwned && api().unattendedService) || unavailable('这台电脑不支持无人值守启动。');
}

async function readCloudComputers() {
  const user = getAccountActions()?.user;
  if (user?.membershipKind !== 'org' || !user.orgId) return null;
  try {
    return await link().cloudComputerList();
  } catch (error) {
    if (['NOT_FOUND', 'PERMISSION_DENIED'].includes(extractIpcError(error)?.code ?? '')) return null;
    throw error;
  }
}

const pendingOf = (confirmationId: string | undefined) => ({
  pending: true, ...(confirmationId ? { confirmationId } : {}),
  note: '已在本机保存，但还没有确认同步完成；稍后用 remote-control.check-pending 检查。',
});

async function requireKnownController(deviceId: string) {
  const [state, { devices }] = await Promise.all([
    link().getState(), link().listDevices().catch(() => ({ devices: [] as DeviceLinkDeviceView[] }))]);
  const known = devices.some(device => device.deviceId === deviceId && !device.isSelf)
    || state.controlledBy.some(controller => controller.deviceId === deviceId)
    || state.revokedControllers.includes(deviceId);
  if (!known) throw new AppActionError('NOT_FOUND', '没有找到这台设备。');
}

async function setControllerAllowed(deviceId: string, allowed: boolean) {
  const sameAccount = pinAccount();
  sameAccount();
  await requireKnownController(deviceId);
  sameAccount();
  const result = await (allowed ? link().restore(deviceId) : link().revoke(deviceId));
  if (!result.ok) return pendingOf(result.confirmationId);
  sameAccount();
  const state = await readRemoteControl();
  requireApplied(state.revokedControllers.includes(deviceId) !== allowed);
  return state;
}

async function requireDevice(deviceId: string) {
  const { devices } = await link().listDevices();
  return devices.find(device => device.deviceId === deviceId)
    ?? (() => { throw new AppActionError('NOT_FOUND', '没有找到这台设备。'); })();
}

const iconName = (deviceId: string) => {
  const icon = getDeviceCustomIcon(deviceId);
  return icon?.startsWith('data:') ? 'custom-image' : icon;
};

async function listDevices() {
  const [list, wake, peers] = await Promise.all([
    link().listDevices(),
    link().getWolStatus?.().catch(() => null) ?? null,
    link().getPeerLinks().catch(() => null),
  ]);
  return {
    ...(list.stale || list.partial ? { incomplete: true } : {}),
    devices: list.devices.map(device => {
      const route = peers?.agentNetRoutes?.find(item => item.deviceId === device.deviceId);
      const direct = peers?.links.find(item => item.deviceId === device.deviceId);
      const target = wake?.offlineTargets[device.deviceId];
      return {
        deviceId: device.deviceId, name: device.name, platform: device.platform, appVersion: device.appVersion,
        thisComputer: device.isSelf, online: device.online, busy: device.busy, lastSeenAt: device.lastSeenAt,
        acceptsRemoteControl: device.remoteControlEnabled, acceptsRemoteDesktop: device.remoteDesktopEnabled,
        controlledByThisComputer: device.controlEnabled, icon: iconName(device.deviceId),
        ...(target ? { canWake: target.canWake, wakeProxyDeviceIds: target.proxyDeviceIds } : {}),
        ...(wake ? {
          acceptsRemotePower: wake.remotePowerEnabledDeviceIds.includes(device.deviceId),
          powerActions: wake.remotePowerActionsByDeviceId?.[device.deviceId],
          trustedWakeProxy: wake.trustedProxyDeviceIds?.includes(device.deviceId) ?? false,
        } : {}),
        ...(route || direct ? {
          route: route?.pathPreference ?? 'auto', currentPath: route?.path ?? direct?.path, rttMs: route?.rttMs ?? direct?.rttMs,
        } : {}),
      };
    }),
  };
}

async function deleteDevice(deviceId: string) {
  const sameAccount = pinAccount();
  sameAccount();
  const device = await requireDevice(deviceId);
  if (device.isSelf) throw new AppActionError('NOT_ALLOWED', '不能删除本机。');
  if (device.online) throw new AppActionError('DEVICE_ONLINE', '设备离线后才能删除。');
  const { dataOwnerId } = getDataOwnerGeneration();
  sameAccount();
  const cloud = await readCloudComputers();
  if (cloud?.machines.some(machine => machine.deviceId === deviceId))
    throw new AppActionError('NOT_ALLOWED', '这是云主机，不能从设备列表删除。');
  sameAccount();
  requireApplied(await deleteLinkedDevice(deviceId));
  sameAccount();
  forgetSeenDevice(dataOwnerId, deviceId);
  sameAccount();
  return listDevices();
}

async function wakeDevice(deviceId: string, proxyDeviceId: string | undefined) {
  const sameAccount = pinAccount();
  const wake = link().wakeDevice ?? unavailable();
  sameAccount();
  const result = await wake(deviceId, proxyDeviceId);
  if (!result.ok) throw new AppActionError(result.errorCode ?? 'WAKE_FAILED', result.message);
  return result.alreadyOnline ? { status: 'already-online' }
    : { status: 'wake-signal-sent', note: '唤醒信号已发出，还不能确定设备已经醒来；稍后用 device.list 查看是否在线。' };
}

async function powerDevice(deviceId: string, action: DeviceLinkWolPowerAction) {
  const sameAccount = pinAccount();
  const power = link().remotePowerDevice ?? unavailable();
  sameAccount();
  const result = await power(deviceId, action);
  if (!result.ok) throw new AppActionError(result.errorCode ?? 'POWER_FAILED', result.message);
  return { status: 'command-accepted', note: '设备已收到指令，还不能确定已经完成；稍后用 device.list 查看状态。' };
}

async function askRemoteDesktop<T>(deviceId: string, request: object, parse: (reply: unknown) => T | null): Promise<T> {
  let raw: unknown;
  try {
    raw = await link().invoke(deviceId, REMOTE_DESKTOP_CHANNEL, [request]);
  } catch (error) {
    if (/\bDESKTOP_LOCK_UNAVAILABLE\b/u.test(remoteControlErrorMessage(error)) || isUnsupportedControlError(error))
      unavailable('那台设备不支持这项操作，可能需要先更新 Cindy。');
    throw error;
  }
  return parse(raw) ?? (() => { throw new AppActionError('OUTCOME_UNKNOWN', '设备没有给出可确认的结果。'); })();
}

async function endDeviceDesktop({ deviceId, peerDeviceId, lockScreen }: {
  deviceId: string; peerDeviceId?: string; lockScreen?: boolean;
}) {
  const sameAccount = pinAccount();
  sameAccount();
  const reply = await askRemoteDesktop(deviceId, { op: 'forceStop',
    ...(peerDeviceId ? { peerDeviceId } : {}), ...(lockScreen ? { lockScreen: true } : {}) }, parseRemoteDesktopForceStopReply);
  sameAccount();
  const remaining = await askRemoteDesktop(deviceId, { op: 'sessions' }, parseRemoteDesktopSessionsReply).catch(() => null);
  sameAccount();
  return { stopped: reply.stopped, ...(lockScreen ? { locked: reply.locked ?? 'unknown' } : {}),
    remainingSessions: remaining?.sessions.length ?? 'unknown' };
}

async function readRemoteDesktop() {
  const desktop = api().remoteDesktop;
  const [state, permissions] = await Promise.all([desktop.state(true), desktop.permissions().catch(() => null)]);
  return {
    enabled: state.enabled, session: state.daemonSession ?? null, windowsService: state.windowsSupport ?? state.windowsRegistration,
    permissions: permissions && { screenRecording: permissions.screenRecording, accessibility: permissions.accessibility },
  };
}

async function requireSshAccess() {
  const state = await api().sshAccess.read();
  if (!state.supported) unavailable('这台电脑不支持 SSH 访问设置。');
  return state;
}

async function changeSshAccess(
  write: (sameAccount: () => void) => Promise<SshAccessLocalState>, applied: (state: SshAccessLocalState) => boolean,
) {
  const sameAccount = pinAccount();
  sameAccount();
  await requireSshAccess();
  sameAccount();
  await write(sameAccount);
  sameAccount();
  const state = await api().sshAccess.read();
  requireApplied(applied(state));
  return state;
}

async function listSshHosts() {
  const [{ hosts, diagnostic }, devices] = await Promise.all([
    api().remoteSsh.list(), api().sshDeviceHosts.read().catch(() => [])]);
  return {
    hosts: hosts.map(({ config, status, lastError, hostKeyMismatch, autoConnect, device }) => ({
      hostId: config.id, name: config.displayName, hostname: config.hostname, port: config.port, user: config.user,
      source: config.source, status, lastError, hostKeyNeedsReview: Boolean(hostKeyMismatch), autoConnect, device,
    })),
    myDevices: devices, ...(diagnostic ? { configProblem: diagnostic.kind } : {}),
  };
}

export async function readSshHost(hostId: string) {
  return (await listSshHosts()).hosts.find(host => host.hostId === hostId)
    ?? (() => { throw new AppActionError('NOT_FOUND', '没有找到这台 SSH 服务器。'); })();
}

async function connectSshHost(hostId: string) {
  const sameAccount = pinAccount();
  sameAccount();
  await readSshHost(hostId);
  sameAccount();
  await api().remoteSsh.connect(hostId);
  sameAccount();
  return readSshHost(hostId);
}

async function syncCodexLogin(hostId: string) {
  const sameAccount = pinAccount();
  sameAccount();
  const status = await api().remoteSsh.checkCodexAuth(hostId);
  if (!status.localExists) throw new AppActionError('NOT_SIGNED_IN', '本机还没有登录 Codex，无法同步。');
  sameAccount();
  const { daemonRestart } = await api().remoteSsh.syncCodexAuth(hostId);
  return { synced: true, replacedExistingLogin: status.remoteExists,
    codexRestart: !daemonRestart.ok ? 'failed' : daemonRestart.deferred ? 'after-current-tasks' : 'done' };
}

const shareView = (share: DeviceShareView) => ({
  shareId: share.shareId, deviceName: share.deviceName, hostDeviceId: share.hostDeviceId, online: share.online,
  running: share.running, expiresAt: share.expiresAt, policy: share.policy, accepted: Boolean(share.memberId ?? share.guestSubject),
});

export async function listShares() {
  const { owned, received } = await api().deviceShare.list();
  return { owned: owned.map(shareView), received: received.map(shareView) };
}

async function writeShare<T>(write: () => Promise<T>): Promise<T> {
  const sameAccount = pinAccount();
  try {
    sameAccount();
    return await write();
  } finally {
    notifyDeviceSharesChanged();
  }
}

async function updateShare(shareId: string, policy: DeviceSharePolicy) {
  const sameAccount = pinAccount();
  sameAccount();
  if (!(await listShares()).owned.some(share => share.shareId === shareId))
    throw new AppActionError('NOT_FOUND', '没有找到我创建的这项共享。');
  sameAccount();
  await writeShare(() => api().deviceShare.update(shareId, policy));
  sameAccount();
  return listShares();
}

async function revokeShare(shareId: string) {
  const sameAccount = pinAccount();
  const exists = ({ owned, received }: Awaited<ReturnType<typeof listShares>>) =>
    [...owned, ...received].some(share => share.shareId === shareId);
  sameAccount();
  if (!exists(await listShares())) throw new AppActionError('NOT_FOUND', '没有找到这项共享。');
  sameAccount();
  await writeShare(() => api().deviceShare.revoke(shareId));
  sameAccount();
  const shares = await listShares();
  requireApplied(!exists(shares));
  return shares;
}

async function listCloudComputers() {
  const list = await readCloudComputers();
  if (!list?.supported) unavailable('当前账号没有云主机功能。');
  return {
    maxComputers: list.maxComputers,
    computers: list.machines.map(machine => ({
      computerId: machine.computerId, deviceId: machine.deviceId, name: machine.name, status: machine.status,
      power: machine.power && { state: machine.power.state, failed: machine.power.failed },
      region: machine.location?.nameZh ?? machine.location?.name ?? machine.region, specs: machine.specs,
      reconnectExpiresAt: machine.reconnect?.expiresAt,
    })),
  };
}

export async function findCloudComputer(computerId: string) {
  const list = await readCloudComputers();
  if (!list?.supported) unavailable('当前账号没有云主机功能。');
  return list.machines.find(machine => machine.computerId === computerId)
    ?? (() => { throw new AppActionError('NOT_FOUND', '没有找到这台云主机。'); })();
}

async function powerCloudComputer(computerId: string, action: CloudComputerPowerAction) {
  const sameAccount = pinAccount();
  sameAccount();
  const machine = await findCloudComputer(computerId);
  if (!machine.power) unavailable('这台云主机现在不能开关机。');
  sameAccount();
  const { status } = await link().cloudComputerPower({
    computerId, action, operationId: createOperationId(), revision: machine.power.revision });
  return { status: 'requested', operationStatus: status, note: '请求已提交，还没有完成；稍后用 cloud-computer.list 查看状态。' };
}

async function reconnectCloudComputer(computerId: string) {
  const sameAccount = pinAccount();
  sameAccount();
  await findCloudComputer(computerId);
  sameAccount();
  const { expiresAt } = await link().cloudComputerReconnect(computerId);
  return { status: 'waiting-for-computer', expiresAt };
}

function relayView(state: SelfHostedRelayState) {
  return {
    ...state,
    joinLink: state.joinLink && { expiresAt: state.joinLink.expiresAt, otherAccounts: state.joinLink.otherAccounts },
    deployJob: state.deployJob && { ...state.deployJob, logs: state.deployJob.logs?.slice(-10) },
  };
}

export async function runRelay(command: SelfHostedRelayCommand) {
  const result = await api().selfHostedRelay.command(command);
  if (!result.state.available) unavailable('当前账号或这台电脑不支持自建中转。');
  if (result.error) throw new AppActionError(result.error, '自建中转操作没有完成。');
  return result;
}

const relayState = async (command: SelfHostedRelayCommand) => relayView((await runRelay(command)).state);

async function startRelayJob(command: SelfHostedRelayCommand) {
  const sameAccount = pinAccount();
  sameAccount();
  const state = await relayState(command);
  if (state.deployJob?.status === 'failed')
    throw new AppActionError(state.deployJob.error ?? 'DEPLOY_FAILED', state.deployJob.detail ?? '中转部署操作没有完成。');
  return state.deployJob?.status === 'running'
    ? { status: 'running', note: '正在进行，还没有完成；稍后用 relay.read 查看进度。', state } : { status: 'done', state };
}

async function requireDeployment(relayId: string) {
  const { state } = await runRelay({ type: 'state' });
  if (!state.deployments.some(item => item.relayId === relayId)) throw new AppActionError('NO_DEPLOYMENT', '没有找到这个中转。');
}

async function joinRelay(command: SelfHostedRelayCommand) {
  const sameAccount = pinAccount();
  sameAccount();
  const { join, relay, mode } = await relayState(command);
  if (join.status === 'failed') throw new AppActionError(join.error, '没有加入这个中转。');
  sameAccount();
  return { join, relay, mode, ...(join.status === 'waiting' || join.status === 'connecting'
    ? { pending: true, note: '还在等待中转那边放行；稍后用 relay.read 查看结果。' } : {}) };
}

async function createRelayInvite(fresh: boolean) {
  const sameAccount = pinAccount();
  sameAccount();
  const { state } = await runRelay({ type: 'create-join-link', fresh });
  sameAccount();
  return state.joinLink ?? (() => { throw new AppActionError('NOT_APPLIED', '没有生成邀请链接。'); })();
}

const readNetwork = async () => {
  const { state } = await api().selfHostedRelay.command({ type: 'state' });
  return { agentNet: state.agentNetEnabled, onlyEncrypted: state.agentNetOnlyEncrypted, connection: state.connection };
};

export const devicesHandlers: AppActionHandlers<typeof devicesActions> = {
  'remote-control.read': readRemoteControl,
  'remote-control.set-enabled': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await link().setEnabled(enabled);
    if (result.pending) return pendingOf(result.confirmationId);
    sameAccount();
    const state = await readRemoteControl();
    requireApplied(state.remoteControl === enabled);
    return state;
  },
  'remote-control.check-pending': async ({ confirmationId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { pending } = await link().confirmMemberSettings(confirmationId);
    sameAccount();
    return pending ? pendingOf(confirmationId) : readRemoteControl();
  },
  'remote-control.disconnect': async ({ deviceId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { controlledBy } = await link().getState();
    if (deviceId && !controlledBy.some(controller => controller.deviceId === deviceId))
      throw new AppActionError('NOT_FOUND', '这台设备现在没有在控制本机。');
    sameAccount();
    await (deviceId ? link().disconnectController(deviceId) : link().disconnectAll());
    sameAccount();
    return readRemoteControl();
  },
  'remote-control.rejoin': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const { agentNet } = await link().rejoin();
    if (agentNet === 'requires-approval')
      throw new AppActionError('REQUIRES_APPROVAL', '需要先在另一台已加入的设备上同意，才能重新加入。');
    sameAccount();
    return { agentNet, ...(agentNet === 'failed' ? { note: '已重新加入设备列表，但 Agent-Net 连接没有恢复。' } : {}),
      state: await readRemoteControl() };
  },
  'remote-terminal.set-enabled': async ({ enabled }) => {
    const sameAccount = pinAccount();
    const set = link().setRemoteTerminalEnabled ?? unavailable();
    sameAccount();
    await set(enabled);
    sameAccount();
    const state = await readRemoteControl();
    requireApplied(state.remoteTerminal === enabled);
    return state;
  },
  'remote-power.set-enabled': async ({ enabled }) => {
    const sameAccount = pinAccount();
    if (api().hostSettings?.hostOwned) unavailable();
    const set = link().setRemotePowerControlEnabled ?? unavailable();
    sameAccount();
    await set(enabled);
    sameAccount();
    const state = await readRemoteControl();
    requireApplied(state.remotePower === enabled);
    return state;
  },
  'controller.revoke': ({ deviceId }) => setControllerAllowed(deviceId, false),
  'controller.restore': ({ deviceId }) => setControllerAllowed(deviceId, true),

  'remote-desktop.read': readRemoteDesktop,
  'remote-desktop.set-enabled': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await api().remoteDesktop.enable(enabled);
    sameAccount();
    const state = await readRemoteDesktop();
    requireApplied(state.enabled === enabled);
    return state;
  },
  'remote-desktop.disconnect': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await api().remoteDesktop.stop();
    sameAccount();
    return readRemoteDesktop();
  },

  'device.list': listDevices,
  'device.rename': async ({ deviceId, name }) => ({ deviceId, name: await renameLinkedDevice(deviceId, name) }),
  'device.set-icon': async ({ deviceId, icon }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDevice(deviceId);
    sameAccount();
    setDeviceCustomIcon(deviceId, icon);
    requireApplied(getDeviceCustomIcon(deviceId) === icon);
    return { deviceId, icon };
  },
  'device.delete': ({ deviceId }) => deleteDevice(deviceId),
  'device.set-control': async ({ deviceId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if ((await requireDevice(deviceId)).isSelf) throw new AppActionError('NOT_ALLOWED', '请选择另一台设备。');
    sameAccount();
    const { disabledControlDeviceIds } = await link().setDeviceControlEnabled(deviceId, enabled);
    requireApplied(disabledControlDeviceIds.includes(deviceId) !== enabled);
    return { deviceId, enabled };
  },
  'device.set-route': async ({ deviceId, route }) => {
    const sameAccount = pinAccount();
    const set = link().setPeerPathPreference ?? unavailable();
    sameAccount();
    await requireDevice(deviceId);
    sameAccount();
    const result = await set(deviceId, route);
    requireApplied(result.preference === route);
    return { deviceId, route: result.preference };
  },
  'device.wake': ({ deviceId, proxyDeviceId }) => wakeDevice(deviceId, proxyDeviceId),
  'device.set-wake-proxy': async ({ deviceId, trusted }) => {
    const sameAccount = pinAccount();
    const set = link().setWolTrustedProxy ?? unavailable();
    sameAccount();
    const { trustedProxyDeviceIds } = await set(deviceId, trusted);
    requireApplied(trustedProxyDeviceIds.includes(deviceId) === trusted);
    return { trustedProxyDeviceIds };
  },
  'device.sleep': ({ deviceId }) => powerDevice(deviceId, 'sleep'),
  'device.restart': ({ deviceId }) => powerDevice(deviceId, 'restart'),
  'device.shutdown': ({ deviceId }) => powerDevice(deviceId, 'shutdown'),
  'device.lock-screen': ({ deviceId }) => askRemoteDesktop(deviceId, { op: 'lockScreen' }, parseRemoteDesktopStandaloneLockReply),
  'device.end-remote-desktop': endDeviceDesktop,

  'ssh-access.read': () => api().sshAccess.read(),
  'ssh-access.set-enabled': ({ enabled }) =>
    changeSshAccess(() => api().sshAccess.setEnabled(enabled), state => state.setting === enabled),
  'ssh-access.restore-default': () => changeSshAccess(() => api().sshAccess.restoreDefault(), state => !state.customized),
  'ssh-access.add-key': async ({ publicKey, label }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireSshAccess();
    sameAccount();
    const { fingerprint } = await api().sshAccess.addKey(publicKey, label || undefined);
    sameAccount();
    const state = await api().sshAccess.read();
    requireApplied(state.manualKeys.some(key => key.fingerprint === fingerprint));
    return state;
  },
  'ssh-access.remove-key': ({ fingerprint }) => changeSshAccess(async (sameAccount) => {
    if (!(await api().sshAccess.read()).manualKeys.some(key => key.fingerprint === fingerprint))
      throw new AppActionError('NOT_FOUND', '没有找到这把公钥。');
    sameAccount();
    return api().sshAccess.removeKey(fingerprint);
  }, state => !state.manualKeys.some(key => key.fingerprint === fingerprint)),
  'ssh-access.remove-device': async ({ deviceId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (!(await requireSshAccess()).devices.some(row => row.deviceId === deviceId))
      throw new AppActionError('NOT_FOUND', '这台设备没有 SSH 登录权限。');
    sameAccount();
    const result = await api().sshAccess.removeDevice(deviceId);
    if (result.pending) return { pending: true, state: result.state };
    requireApplied(result.revoked);
    return { revoked: true, sessions: result.sessions, state: result.state };
  },
  'ssh-access.end-sessions': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireSshAccess();
    sameAccount();
    const { sessions, state } = await api().sshAccess.endAllSessions();
    if (!sessions.supported) unavailable('这台电脑暂不支持断开 SSH 会话。');
    return { sessions, state };
  },

  'local-app.list': () => api().localAgent.connections(),
  'local-app.set-visible-tasks': async ({ connectionId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireLocalApp(connectionId);
    sameAccount();
    requireApplied(await api().localAgent.setCreateVisibleSessions(connectionId, enabled));
    sameAccount();
    return api().localAgent.connections();
  },
  'local-app.revoke': async ({ connectionId, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if ((await requireLocalApp(connectionId)).name !== name) throw new AppActionError('NAME_MISMATCH', '名字与实际不符，请重新读取后再试。');
    sameAccount();
    requireApplied(await api().localAgent.revoke(connectionId));
    sameAccount();
    return api().localAgent.connections();
  },
  'unattended-service.read': async () => ({ active: unattendedService().active }),
  'unattended-service.open-setup': async () => {
    const sameAccount = pinAccount();
    const service = unattendedService();
    sameAccount();
    if (await service.openAssistant() !== 'opened') unavailable('没有打开设置助手：请确认这台电脑已安装同版本的 Cindy 后台服务。');
    return { opened: true, active: service.active, next: '请用户在打开的终端里完成设置，再重新打开 Cindy。' };
  },

  'ssh-host.list': listSshHosts,
  'ssh-host.restore-device': async ({ deviceId }) =>
    (await api().sshDeviceHosts.restore(deviceId)).find(view => view.deviceId === deviceId)
      ?? (() => { throw new AppActionError('NOT_FOUND', '没有找到这台设备。'); })(),
  'ssh-host.connect': ({ hostId }) => connectSshHost(hostId),
  'ssh-host.disconnect': async ({ hostId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await readSshHost(hostId);
    sameAccount();
    await api().remoteSsh.disconnect(hostId);
    sameAccount();
    return readSshHost(hostId);
  },
  'ssh-host.set-auto-connect': async ({ hostId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await readSshHost(hostId);
    sameAccount();
    await api().remoteSsh.setAutoConnect(hostId, enabled);
    sameAccount();
    const state = await readSshHost(hostId);
    requireApplied(state.autoConnect === enabled);
    return state;
  },
  'ssh-host.read-agent': async ({ hostId, agent }) => (await api().remoteSsh.probeAgent(hostId, agent)).probe,
  'ssh-host.install-agent': async ({ hostId, agent }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { result } = await api().remoteSsh.installAgent(hostId, agent);
    if (!result.installed) throw new AppActionError('INSTALL_FAILED', result.error ?? '没有安装成功。');
    return result;
  },
  'ssh-host.uninstall-agent': async ({ hostId, agent }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await api().remoteSsh.uninstallAgent(hostId, agent);
    sameAccount();
    const { probe } = await api().remoteSsh.probeAgent(hostId, agent);
    requireApplied(!probe.installed);
    return probe;
  },
  'ssh-host.sync-codex-login': ({ hostId }) => syncCodexLogin(hostId),

  'device-share.list': listShares,
  'device-share.create': async ({ policy }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { invitation } = await writeShare(() => api().deviceShare.create(policy));
    sameAccount();
    return { invitation, shares: await listShares() };
  },
  'device-share.update': ({ shareId, policy }) => updateShare(shareId, policy),
  'device-share.join': async ({ invitation }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await writeShare(() => api().deviceShare.join(invitation));
    sameAccount();
    return listShares();
  },
  'device-share.revoke': ({ shareId }) => revokeShare(shareId),

  'cloud-computer.list': listCloudComputers,
  'cloud-computer.start': ({ computerId }) => powerCloudComputer(computerId, 'start'),
  'cloud-computer.stop': ({ computerId }) => powerCloudComputer(computerId, 'stop'),
  'cloud-computer.reboot': ({ computerId }) => powerCloudComputer(computerId, 'reboot'),
  'cloud-computer.reconnect': ({ computerId }) => reconnectCloudComputer(computerId),

  'network.set-agent-net': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await runRelay({ type: 'state' });
    sameAccount();
    await setRemoteConnectionV2Enabled(enabled);
    sameAccount();
    const state = await readNetwork();
    requireApplied(state.agentNet === enabled);
    return state;
  },
  'network.set-only-encrypted': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await runRelay({ type: 'state' });
    sameAccount();
    await setRemoteConnectionOnlyEncrypted(enabled);
    sameAccount();
    const state = await readNetwork();
    requireApplied(state.onlyEncrypted === enabled);
    return state;
  },
  'network.reset-credentials': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const { state } = await api().selfHostedRelay.command({ type: 'state' });
    const unreadable = state.agentNetLocalCredentialsUnreadable;
    if (!unreadable?.identity && !unreadable?.sharingVault) unavailable('本机凭据可以正常读取，不需要重置。');
    sameAccount();
    const outcome = await resetUnreadableAgentNetCredentials();
    sameAccount();
    return { outcome, ...(outcome === 'rejoined' ? {} : { pending: true }), state: await readNetwork() };
  },

  'relay.read': ({ refresh }) => relayState({ type: refresh ? 'refresh-account-relays' : 'state' }),
  'relay.check-server': async ({ sshHostId }) => (await runRelay({ type: 'check-server', sshHostId })).check ?? unavailable(),
  'relay.read-deployment': async ({ relayId }) => (await runRelay({ type: 'deployment-status', relayId })).deploymentStatus ?? unavailable(),
  'relay.host-on-this-computer': async command => {
    const state = await relayState({ type: 'enable-host', ...command });
    requireApplied(state.host.enabled);
    if (state.host.error) throw new AppActionError(state.host.error, '这台电脑上的中转没有启动成功。');
    return state;
  },
  'relay.use-official': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const state = await relayState({ type: 'use-official' });
    requireApplied(state.mode === 'official');
    return state;
  },
  'relay.create-invite': ({ fresh }) => createRelayInvite(fresh === true),
  'relay.decide': async ({ requestId, approve }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { state } = await runRelay({ type: 'state' });
    if (!state.pendingRequests.some(request => request.requestId === requestId))
      throw new AppActionError('NOT_FOUND', '没有找到这个加入请求，可能已经处理过。');
    sameAccount();
    return relayState({ type: 'decide', requestId, approve });
  },
  'relay.join': ({ link: invitation }) => joinRelay({ type: 'join', link: invitation }),
  'relay.join-from-my-device': command => joinRelay({ type: 'join-account-relay', ...command }),
  'relay.cancel-join': () => relayState({ type: 'cancel-join' }),
  'relay.stop-sharing': async ({ tenantId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const state = await relayState({ type: 'revoke-tenant', tenantId });
    requireApplied(!state.tenants?.some(tenant => tenant.tenantId === tenantId));
    return state;
  },
  'relay.use-deployment': async ({ relayId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDeployment(relayId);
    sameAccount();
    return relayState({ type: 'use-deployment', relayId });
  },
  'relay.deploy': command => startRelayJob({ type: 'deploy', ...command }),
  'relay.upgrade': async ({ relayId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDeployment(relayId);
    sameAccount();
    return startRelayJob({ type: 'upgrade-deployment', relayId });
  },
  'relay.uninstall': async ({ relayId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDeployment(relayId);
    sameAccount();
    return startRelayJob({ type: 'uninstall-deployment', relayId, removeData: true });
  },
  'relay.forget': async ({ relayId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDeployment(relayId);
    sameAccount();
    const state = await relayState({ type: 'forget-deployment', relayId });
    requireApplied(!state.deployments.some(item => item.relayId === relayId));
    return state;
  },
  'relay.rename': async ({ relayId, name }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await requireDeployment(relayId);
    sameAccount();
    const state = await relayState({ type: 'rename-deployment', relayId, name });
    requireApplied(state.deployments.some(item => item.relayId === relayId && item.name === name));
    return state;
  },
  'relay.dismiss-job': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const state = await relayState({ type: 'dismiss-deploy-job' });
    requireApplied(state.deployJob === null);
    return state;
  },
};
