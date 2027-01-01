import { z } from 'zod';
import { DEVICE_PRESET_ICON_IDS } from '@cindy/maker-shared/device-icons';
import { deviceSharePolicySchema } from '../deviceShare.js';
import { DEFAULT_RELAY_PORT, RELAY_NAME_MAX_LENGTH, SSH_HOST_ID_PATTERN } from '../selfHostedRelay.js';
import { action } from './define.js';

const none = z.strictObject({});
const id = z.string().trim().min(1).max(256);
const device = z.strictObject({ deviceId: id });
const toggle = z.strictObject({ enabled: z.boolean() });
const relayId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const relay = z.strictObject({ relayId });
const sshHostId = z.string().regex(SSH_HOST_ID_PATTERN);
const host = z.strictObject({ hostId: sshHostId });
const agent = z.strictObject({ hostId: sshHostId, agent: z.enum(['claude-code', 'codex', 'pi']) });
const computer = z.strictObject({ computerId: id });
const sharePolicy = deviceSharePolicySchema.refine(
  policy => policy.maxPermissionMode !== 'plan' || policy.worktree !== 'required',
  '只读权限不能要求使用独立工作树');

const SLOW = { timeoutMs: 120_000 };
const INSTALL = { timeoutMs: 600_000 };

export const devicesActions = {
  'remote-control.read': action('读取远程控制、远程终端、远程休眠重启关机、连接状态、正在控制本机的设备', 'read', none),
  'remote-control.set-enabled': action('打开或关闭「允许同账号设备控制本机」（远程控制），关闭会断开当前远程连接', 'confirm', toggle,
    { confirmSwitch: 'enabled',...SLOW }),
  'remote-control.check-pending': action('检查远程控制授权或撤销是否已经同步完成（上次返回 pending 时使用）', 'change',
    z.strictObject({ confirmationId: z.string().min(1).max(256) }), SLOW),
  'remote-control.disconnect': action('断开正在控制本机的设备，不填设备则断开全部', 'confirm',
    z.strictObject({ deviceId: id.optional() })),
  'remote-control.rejoin': action('本机被移出设备列表后重新加入设备互联', 'confirm', none,
    SLOW),
  'remote-terminal.set-enabled': action('打开或关闭「允许远程终端」，关闭会结束正在使用的远程终端', 'confirm', toggle,
    { confirmSwitch: 'enabled' }),
  'remote-power.set-enabled': action('打开或关闭「允许远程休眠、重启与关机」',
    ({ enabled }) => enabled ? 'confirm' : 'change', toggle),
  'controller.revoke': action('撤销某台设备控制本机的权限', 'confirm', device,
    SLOW),
  'controller.restore': action('恢复某台设备控制本机的权限', 'confirm', device,
    SLOW),

  'remote-desktop.read': action('读取本机远程桌面开关、当前会话与系统权限状态', 'read', none),
  'remote-desktop.set-enabled': action('打开或关闭「允许远程桌面」，关闭会结束当前远程桌面', 'confirm', toggle,
    { confirmSwitch: 'enabled',...SLOW }),
  'remote-desktop.disconnect': action('断开正在查看或操作本机的远程桌面', 'confirm', none),

  'device.list': action('列出我的设备：在线状态、能否唤醒休眠重启关机、连接线路、图标', 'read', none),
  'device.rename': action('给设备改名，名称填 null 恢复默认名称', 'change',
    z.strictObject({ deviceId: id, name: z.string().trim().min(1).max(64).nullable() })),
  'device.set-icon': action('更换设备图标为内置图标，填 null 恢复默认图标', 'change',
    z.strictObject({ deviceId: id, icon: z.enum(DEVICE_PRESET_ICON_IDS).nullable() })),
  'device.delete': action('删除一台离线设备', 'confirm', device),
  'device.set-control': action('允许或停止本机控制某台设备（「控制它」开关）',
    ({ enabled }) => enabled ? 'confirm' : 'change', z.strictObject({ deviceId: id, enabled: z.boolean() })),
  'device.set-route': action('选择到某台设备的连接线路：自动、直连或中转',
    ({ route }) => route === 'auto' ? 'change' : 'confirm',
    z.strictObject({ deviceId: id, route: z.enum(['auto', 'direct', 'relay']) })),
  'device.wake': action('远程唤醒休眠或关机的设备，可指定同一局域网内代发唤醒的设备', 'change',
    z.strictObject({ deviceId: id, proxyDeviceId: id.optional() }), SLOW),
  'device.set-wake-proxy': action('允许或取消某台设备替本机代发唤醒',
    ({ trusted }) => trusted ? 'confirm' : 'change', z.strictObject({ deviceId: id, trusted: z.boolean() })),
  'device.sleep': action('远程休眠某台设备', 'confirm', device, SLOW),
  'device.restart': action('远程重启某台设备', 'confirm', device, SLOW),
  'device.shutdown': action('远程关机某台设备', 'confirm', device, SLOW),
  'device.lock-screen': action('锁定某台设备的屏幕（远程锁屏）', 'change', device, SLOW),
  'device.end-remote-desktop': action('结束某台设备上的远程桌面，可同时锁屏', 'confirm',
    z.strictObject({ deviceId: id, peerDeviceId: id.optional(), lockScreen: z.boolean().optional() }),
    SLOW),

  'ssh-access.read': action('读取其他设备通过 SSH 连接本机的开关、已授权设备与公钥', 'read', none),
  'ssh-access.set-enabled': action('打开或关闭「允许我的其他设备通过 SSH 连接这台电脑」，关闭会断开相关会话', 'confirm', toggle,
    { confirmSwitch: 'enabled',...SLOW }),
  'ssh-access.restore-default': action('把 SSH 访问开关恢复为默认设置', 'confirm', none,
    SLOW),
  'ssh-access.add-key': action('添加可以 SSH 登录本机的公钥', 'confirm',
    z.strictObject({ publicKey: z.string().trim().min(1).max(8192), label: z.string().trim().max(64).optional() }),
    SLOW),
  'ssh-access.remove-key': action('移除可以 SSH 登录本机的公钥', 'confirm', z.strictObject({ fingerprint: z.string().min(1).max(256) }),
    SLOW),
  'ssh-access.remove-device': action('撤销某台设备 SSH 登录本机的权限，同时撤销它的远程控制', 'confirm', device,
    SLOW),
  'ssh-access.end-sessions': action('断开本机全部 SSH 会话', 'confirm', none,
    SLOW),

  'local-app.list': action('列出已获准使用 Cindy 的本机应用', 'read', none),
  'local-app.set-visible-tasks': action('设置一个本机应用以后打开的任务是否显示在 Cindy 里', 'change', z.strictObject({ connectionId: id, enabled: z.boolean() })),
  'local-app.revoke': action('撤销一个本机应用使用 Cindy 的权限，它正在运行的任务会停止', 'confirm', z.strictObject({ connectionId: id, name: z.string().min(1).max(200)
    .describe('取 local-app.list 的名字，用于让用户确认；与实际不符会被拒绝。') }), SLOW),
  'unattended-service.read': action('读取无人值守启动是否正在使用', 'read', none),
  'unattended-service.open-setup': action('打开无人值守启动的终端设置助手，剩下的安装、登录和授权由用户在这台电脑上完成', 'change', none, SLOW),

  'ssh-host.list': action('列出本机可以连接的 SSH 服务器与我的设备', 'read', none),
  'ssh-host.restore-device': action('重新添加已从 SSH 列表删除的我的设备', 'change', device, SLOW),
  'ssh-host.connect': action('连接 SSH 服务器', 'change', host, SLOW),
  'ssh-host.disconnect': action('断开 SSH 服务器，会中断上面正在运行的任务', 'confirm', host),
  'ssh-host.set-auto-connect': action('设置启动时是否自动连接某台 SSH 服务器', 'change', z.strictObject({ hostId: sshHostId, enabled: z.boolean() })),
  'ssh-host.read-agent': action('检查 SSH 服务器上是否安装了 Claude Code、Codex 或 Pi', 'read', agent, SLOW),
  'ssh-host.install-agent': action('在 SSH 服务器上安装或更新 Claude Code、Codex 或 Pi', 'confirm', agent,
    INSTALL),
  'ssh-host.uninstall-agent': action('从 SSH 服务器卸载 Claude Code、Codex 或 Pi', 'confirm', agent,
    INSTALL),
  'ssh-host.sync-codex-login': action('把本机 Codex 登录状态同步到 SSH 服务器，会覆盖服务器上的登录', 'confirm', host,
    SLOW),

  'device-share.list': action('列出我共享给别人的设备与别人共享给我的设备', 'read', none),
  'device-share.create': action('生成设备共享邀请，让别人在限定目录和权限内使用本机', 'confirm', z.strictObject({ policy: sharePolicy }),
    SLOW),
  'device-share.update': action('修改设备共享的目录、工作树与权限范围', 'confirm', z.strictObject({ shareId: id, policy: sharePolicy }),
    SLOW),
  'device-share.join': action('接受别人的设备共享邀请', 'confirm', z.strictObject({ invitation: z.string().trim().min(1).max(16_384) }),
    SLOW),
  'device-share.revoke': action('撤销或退出设备共享', 'confirm', z.strictObject({ shareId: id }), SLOW),

  'cloud-computer.list': action('列出云主机与开关机状态', 'read', none),
  'cloud-computer.start': action('云主机开机', 'confirm', computer, SLOW),
  'cloud-computer.stop': action('云主机关机', 'confirm', computer, SLOW),
  'cloud-computer.reboot': action('云主机重启', 'confirm', computer, SLOW),
  'cloud-computer.reconnect': action('让失联的云主机重新连接到我的账号', 'confirm', computer,
    SLOW),

  'network.set-agent-net': action('切换设备之间的连接协议（开启或关闭 Agent-Net）', 'confirm', toggle,
    { confirmSwitch: 'enabled',...SLOW }),
  'network.set-only-encrypted': action('打开或关闭「仅使用 Agent-Net」端到端加密连接', 'confirm', toggle,
    { confirmSwitch: 'enabled',...SLOW }),
  'network.reset-credentials': action('备份并重置本机无法读取的 Agent-Net 凭据', 'confirm', none,
    SLOW),

  'relay.read': action('读取自建中转、连接协议、已部署服务器、待批准的加入请求与部署进度', 'read', z.strictObject({ refresh: z.boolean().optional() }), SLOW),
  'relay.check-server': action('检查 SSH 服务器能否部署自建中转', 'read', z.strictObject({ sshHostId }), SLOW),
  'relay.read-deployment': action('检查已部署中转的在线状态、设备数与证书', 'read', relay, SLOW),
  'relay.host-on-this-computer': action('把这台电脑当中转，或修改它的端口与访问地址', 'confirm',
    z.strictObject({ port: z.int().min(1024).max(65_535).default(DEFAULT_RELAY_PORT), listenAll: z.boolean(),
      externalUrl: z.string().trim().max(512).nullable() }),
    SLOW),
  'relay.use-official': action('切回官方中转，也会停用这台电脑上的中转', 'confirm', none,
    SLOW),
  'relay.create-invite': action('生成加入自建中转的邀请链接', 'confirm', z.strictObject({ fresh: z.boolean().optional() }),
    SLOW),
  'relay.decide': action('同意或拒绝设备加入自建中转',
    ({ approve }) => approve ? 'confirm' : 'change',
    z.strictObject({ requestId: z.string().regex(/^(?:tenant:|v2:)?[0-9a-f-]{36}$/), approve: z.boolean() }),
    SLOW),
  'relay.join': action('用邀请链接加入别的中转', 'confirm', z.strictObject({ link: z.string().trim().min(1).max(2048) }),
    SLOW),
  'relay.join-from-my-device': action('改用我的另一台设备上的中转', 'confirm',
    z.strictObject({ ownerDeviceId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/), relayId }),
    SLOW),
  'relay.cancel-join': action('取消正在进行的加入中转请求', 'change', none),
  'relay.stop-sharing': action('停止把自建中转分享给某个账号', 'confirm', z.strictObject({ tenantId: relayId }),
    SLOW),
  'relay.use-deployment': action('切换到我部署在服务器上的中转', 'confirm', relay,
    SLOW),
  'relay.deploy': action('把中转部署到我的 SSH 服务器，可选择清除服务器上已有的中转', 'confirm',
    z.strictObject({ sshHostId, address: z.string().trim().min(1).max(253), name: z.string().trim().min(1).max(RELAY_NAME_MAX_LENGTH),
      replaceExisting: z.boolean().default(false) }),
    INSTALL),
  'relay.upgrade': action('更新服务器上的中转', 'confirm', relay, INSTALL),
  'relay.uninstall': action('从服务器移除中转并删除它的数据', 'confirm', relay,
    INSTALL),
  'relay.forget': action('只在本机移除中转记录，不动服务器', 'confirm', relay),
  'relay.rename': action('给自建中转改名', 'change', z.strictObject({ relayId, name: z.string().trim().min(1).max(RELAY_NAME_MAX_LENGTH) })),
  'relay.dismiss-job': action('收起已结束的中转部署记录', 'change', none),
};
