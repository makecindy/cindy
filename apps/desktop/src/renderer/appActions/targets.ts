import { getAccountActions } from '@/contexts/accountActions';
import { findCloudComputer, listShares, readSshHost, runRelay } from './devices';
import { findChat, findMcp, findPlugin, officialView } from './extensions';
import { findProvider, findRoute } from './models';
import { plannedSource } from './setup';
import { readRecycle } from './storage';
import { findShare, findTask, readShare } from './tasks';

type Args = Record<string, unknown>;
type Lookup = (value: string, args: Args) => Promise<string | null | undefined>;

const LOOKUP_MS = 4_000;
const NAME_LIMIT = 160;
const api = () => window.electronAPI;

const device: Lookup = async value =>
  (await api().deviceLink.listDevices()).devices.find(item => item.deviceId === value)?.name;
const sshHost: Lookup = async value => (await readSshHost(value)).name;
const group: Lookup = async value => {
  const result = await api().maker.getBotGroup(value);
  return result.ok ? result.group.name : undefined;
};
const sharedTask: Lookup = async value => {
  const { owned, joined } = await findShare(value);
  return (owned ?? joined)?.title;
};
const ownCompanion = async (actorId: string) => {
  const result = await api().maker.chatServer.ownedBots();
  return result?.ok ? result.bots.find(item => item.actorId === actorId)?.name : undefined;
};
const groupMember: Lookup = async (value, { groupId }) => {
  const result = await api().maker.getBotGroup(String(groupId));
  const members = result.ok ? result.group.members : [];
  return members.find(item => item.actorId === value)?.name
    ?? await ownCompanion(value);
};
const relay = async () => (await runRelay({ type: 'state' })).state;
const deployment: Lookup = async value => (await relay()).deployments.find(item => item.relayId === value)?.name;
const worktree: Lookup = async value => {
  const { local, remote } = await readRecycle();
  return local.find(item => item.id === value)?.path ?? remote.find(item => item.id === value)?.path;
};
const binding: Lookup = async value => {
  const hook = await officialView();
  const team = hook.bindings.find(item => item.teamId === value);
  if (team) return [team.teamName, team.slackUserName].filter(Boolean).join(' · ');
  const found = [hook.telegram, hook.feishu, hook.discord, hook.wecom, hook.dingtalk, hook.taptap, hook.x]
    .flatMap(view => view?.bindings ?? (view?.binding ? [view.binding] : [])).find(item => item.bindingId === value);
  return found && [found.principalName, found.scopeName, found.tenantName].filter(Boolean).join(' · ');
};

const BY_ARGUMENT: Readonly<Record<string, Lookup>> = {
  deviceId: device,
  peerDeviceId: device,
  ownerDeviceId: device,
  targetDeviceId: device,
  taskId: async value => (await findTask(value)).title,
  sharedTaskId: sharedTask,
  providerId: async value => (await findProvider(value)).provider.name,
  hostId: sshHost,
  sshHostId: sshHost,
  groupId: group,
  actorId: groupMember,
  transferTo: groupMember,
  relayId: deployment,
  tenantId: async value => (await relay()).tenants?.find(item => item.tenantId === value)?.accountName,
  routeId: async value => (await findRoute(value)).route.name,
  bindingId: binding,
  teamId: binding,
  chatId: async (value, { channel, connectionId }) => typeof channel !== 'string' ? undefined
    : (await findChat(channel as Parameters<typeof findChat>[0], value, connectionId as string | undefined)).chat.name,
  accountKey: async value => {
    const account = (await getAccountActions()?.listAccounts())?.accounts.find(item => item.accountKey === value);
    return account && [account.displayName, account.email, account.orgName].filter(Boolean).join(' · ');
  },
};

const BY_ACTION: Readonly<Record<string, Readonly<Record<string, Lookup>>>> = {
  'provider.run-location': { computerId: device },
  'cloud-computer.start': { computerId: async value => (await findCloudComputer(value)).name },
  'cloud-computer.stop': { computerId: async value => (await findCloudComputer(value)).name },
  'cloud-computer.reboot': { computerId: async value => (await findCloudComputer(value)).name },
  'cloud-computer.reconnect': { computerId: async value => (await findCloudComputer(value)).name },
  'device-share.update': { shareId: shareDevice },
  'device-share.revoke': { shareId: shareDevice },
  'shared-task.remove-member': { memberId: async (value, { sharedTaskId }) =>
    (await readShare(String(sharedTaskId))).memberLabels.find(item => item.memberId === value)?.displayName },
  'relay.decide': { requestId: async value => {
    const request = (await relay()).pendingRequests.find(item => item.requestId === value);
    return request && [request.deviceName, request.verifyCode].filter(Boolean).join(' · ');
  } },
  'relay.join-from-my-device': { relayId: async value => (await relay()).accountRelays?.find(item => item.relayId === value)?.name },
  'group.decide-join-request': { requestId: async (value, { groupId }) => {
    const result = await api().maker.chatServer.manage({ groupId: String(groupId),
      action: { type: 'listJoinRequests', status: 'pending', limit: 50 } });
    const request = result?.ok ? result.joinRequests?.requests.find(item => item.id === value) : undefined;
    return request && [request.displayName, request.orgName].filter(Boolean).join(' · ');
  } },
  'plugins.set-enabled': { id: async value => findPlugin(value).manifest.name },
  'mcp.disconnect': { id: async value => (await findMcp(value)).name },
  'mcp.delete': { id: async value => (await findMcp(value)).name },
  'builtin-tools.update': { id: async value => (await api().maker.plugins.list(undefined, true)).find(item => item.id === value)?.name },
  'setup-migration.apply': { planId: async value => plannedSource(value) },
  'themes.remove-local': { id: async value => (await api().localThemes.list()).themes.find(item => item.id === value)?.name },
  'worktrees.recycle-retry': { id: worktree },
  'worktrees.remote-keep': { id: worktree },
};

async function shareDevice(value: string) {
  const { owned, received } = await listShares();
  return [...owned, ...received].find(item => item.shareId === value)?.deviceName;
}

const BY_LIST: Readonly<Record<string, (values: readonly unknown[]) => unknown[] | Promise<unknown[]>>> = {
  'shared-task.close': values => Promise.all(values.map(async value => await sharedTask(String(value), {}) ?? value)),
  'voice-dictionary.remove': values => api().voiceInput.getDataSnapshot().settings.dictionaryEntries
    .filter(item => values.includes(item.id)).map(item => item.text),
  'voice-history.delete': values => api().voiceInput.getHistory().filter(item => values.includes(item.id)).map(item => item.text),
};

const within = <T>(work: Promise<T>) => Promise.race([work.catch(() => undefined),
  new Promise<undefined>(resolve => { setTimeout(resolve, LOOKUP_MS, undefined); })]);
const short = (text: string) => text.length > NAME_LIMIT ? `${text.slice(0, NAME_LIMIT)}…` : text;

export async function nameActionTargets(action: string, args: Args): Promise<Record<string, unknown>> {
  const named = await Promise.all(Object.entries(args).map(async ([key, value]) => {
    if (Array.isArray(value) && BY_LIST[action] && ['ids', 'sharedTaskIds'].includes(key)) {
      const names = await within(Promise.resolve(value).then(BY_LIST[action]));
      return [key, names?.map(name => typeof name === 'string' ? short(name) : name) ?? value] as const;
    }
    const lookup = typeof value === 'string' ? BY_ACTION[action]?.[key] ?? BY_ARGUMENT[key] : undefined;
    const name = lookup && await within(lookup(value as string, args));
    return [key, name ? `${short(name)} (${value as string})` : value] as const;
  }));
  return Object.fromEntries(named);
}
