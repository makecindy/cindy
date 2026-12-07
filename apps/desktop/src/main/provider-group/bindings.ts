/**
 * 任务与组内电脑的绑定(docs/product-rules/provider-groups.md §6)：哪个任务由哪个供应商组分配、
 * 当前固定在哪台组内电脑上。按账号存在本机，跨重启保留，供自动换电脑与并发统计使用。
 *
 * 任务实际运行的位置以任务记录(`sessions.agent_device_id` / `provider_id`)为准；这里只记「它属于
 * 哪个组、对应组里哪一项」，不重复保存位置。
 *
 * 两份文件：本机的组(`provider-group-bindings.json`)与同账号另一台电脑上的组
 * (`provider-group-remote-bindings.json`，多记组所在电脑)。分开存放，降级到旧版本时旧版本只读得到
 * 本机的那份，不会把另一台电脑上的组误当成本机的同名组。
 *
 * 本机删组或移出组员时，在绑定文件的 `released` 中同时记下解除过的任务，避免两次落盘之间切换账号
 * 丢掉解除记录。其他解除路径仍写 `provider-group-released.json`，两处记录共同阻止老任务自动纳入(§9.4)。
 * 旧文件缺少 `released` 视为空；旧版本写绑定时保留这个未知根字段。
 * 组设置先在 `provider-group-prefs.json` 同步记下待清理意图；绑定读方立即按意图失效，
 * 新写绑定前完成解除并逐代确认，避免组已提交但账号切换阻止后续清理时被重新加入恢复。
 */
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile, OverrideSettingsError } from '../maker-host/override-settings-file.js';
import { isProviderGroupProviderId, withLocalProviderGroupAccounts } from '../../shared/providerGroup.js';
import { captureProviderManagementScope, withProviderGroupMutation } from './managementScope.js';
import type { ProviderGroupBindingCleanup } from './store.js';


export interface ProviderGroupBinding {
  /** 组所属的供应商(组所在电脑上的供应商 id)。 */
  providerId: string;
  /** 组内电脑的键(ProviderGroupMember.key，组所在电脑视角)。 */
  memberKey: string;
  /** 组在同账号另一台电脑上：那台的设备 id。本机的组没有这个字段。 */
  groupDeviceId?: string;
  /** 最近一次分配 / 换电脑的时间(unix ms)，超出容量时淘汰最旧的。 */
  at: number;
}

interface BindingFile {
  sessions: Record<string, ProviderGroupBinding>;
  /** 本机组的解除记录，与对应绑定的删除在同一次原子替换中提交。 */
  released?: Record<string, ProviderGroupRelease>;
}

/** 哪个组：组所属的供应商，组在另一台电脑上时再加那台的设备 id(本机的组为 null)。 */
export interface ProviderGroupRef {
  providerId: string;
  groupDeviceId?: string | null;
}

/** 一个任务因组内电脑被移出或组被删除而解除了哪个组的绑定。 */
export interface ProviderGroupRelease {
  providerId: string;
  groupDeviceId?: string;
  at: number;
}

interface ReleaseFile {
  sessions: Record<string, ProviderGroupRelease>;
}

export function createProviderGroupBindings(ports: {
  completeProviderGroupBindingCleanup(providerId: string, token: string, assertCaller?: () => void): Promise<void>;
  listProviderGroupBindingCleanups: typeof import('./store.js').listProviderGroupBindingCleanups;
  readProviderGroup: typeof import('./store.js').readProviderGroup;
}) {
const { completeProviderGroupBindingCleanup, listProviderGroupBindingCleanups, readProviderGroup } = ports;


const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,300}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/; const MAX_PROVIDER_GROUP_BINDINGS = 4000;

function normalizeBinding(raw: unknown, remote: boolean): ProviderGroupBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!isProviderGroupProviderId(value.providerId)) return null;
  if (typeof value.memberKey !== 'string' || !MEMBER_KEY_PATTERN.test(value.memberKey)) return null;
  const at = typeof value.at === 'number' && Number.isFinite(value.at) && value.at > 0 ? value.at : 0;
  if (!remote) return { providerId: value.providerId, memberKey: value.memberKey, at };
  if (typeof value.groupDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(value.groupDeviceId)) return null;
  return { providerId: value.providerId, memberKey: value.memberKey, groupDeviceId: value.groupDeviceId, at };
}

function normalizeRelease(raw: unknown): ProviderGroupRelease | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (!isProviderGroupProviderId(value.providerId)) return null;
  const at = typeof value.at === 'number' && Number.isFinite(value.at) && value.at > 0 ? value.at : 0;
  if (value.groupDeviceId === undefined) return { providerId: value.providerId, at };
  if (typeof value.groupDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(value.groupDeviceId)) return null;
  return { providerId: value.providerId, groupDeviceId: value.groupDeviceId, at };
}

function prune<T extends { at: number }>(sessions: Record<string, T>): Record<string, T> {
  const entries = Object.entries(sessions);
  if (entries.length <= MAX_PROVIDER_GROUP_BINDINGS) return sessions;
  entries.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, MAX_PROVIDER_GROUP_BINDINGS));
}

function normalizeFile(raw: unknown, remote: boolean): BindingFile {
  const rawSessions = (raw as Partial<BindingFile> | null)?.sessions;
  const sessions = rawSessions && typeof rawSessions === 'object' && !Array.isArray(rawSessions) ? rawSessions : {};
  const out: Record<string, ProviderGroupBinding> = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    const binding = normalizeBinding(value, remote);
    if (binding) out[sessionId] = binding;
  }
  const released = remote ? {} : Object.fromEntries(Object.entries(normalizeReleased({
    sessions: (raw as Partial<BindingFile> | null)?.released,
  }).sessions).filter(([, release]) => !release.groupDeviceId));
  // 旧版本保留未知字段，但可能重新写入已解除任务的绑定；升级后仍以解除记录为准。
  for (const [sessionId, release] of Object.entries(released)) {
    if (out[sessionId] && sameGroup(release, out[sessionId])) delete out[sessionId];
  }
  return { sessions: prune(out), ...(Object.keys(released).length > 0 ? { released } : {}) };
}

const normalize = (raw: unknown) => normalizeFile(raw, false);
const normalizeRemote = (raw: unknown) => normalizeFile(raw, true);

function normalizeReleased(raw: unknown): ReleaseFile {
  const sessions = (raw as Partial<ReleaseFile> | null)?.sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return { sessions: {} };
  const out: Record<string, ProviderGroupRelease> = {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    const release = normalizeRelease(value);
    if (release) out[sessionId] = release;
  }
  return { sessions: prune(out) };
}

function sameGroup(release: ProviderGroupRelease, group: ProviderGroupRef): boolean {
  return release.providerId === group.providerId && (release.groupDeviceId ?? null) === (group.groupDeviceId ?? null);
}

const log = desktopMakerLogger.child('provider-group-bindings');
const store = createOverrideSettingsFile<BindingFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-bindings.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize,
  log,
  label: 'provider-group-bindings',
  maxBytes: 2 * 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});
const remoteStore = createOverrideSettingsFile<BindingFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-remote-bindings.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize: normalizeRemote,
  log,
  label: 'provider-group-remote-bindings',
  maxBytes: 2 * 1024 * 1024,
  // 读入口会按文件身份重读（Host 与桌面共用这份文件）：读不了、解析失败或替换后暂时不可读时
  // 一律保留原文件，按「无绑定」返回，权限恢复后自动读回；桌面显式远端写入仍可覆盖修复。
  preserveUnreadableFile: 'until-write',
  logLoadedValue: false,
});
const releasedStore = createOverrideSettingsFile<ReleaseFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-released.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { sessions: {} },
  normalize: normalizeReleased,
  log,
  label: 'provider-group-released',
  maxBytes: 2 * 1024 * 1024,
  logLoadedValue: false,
});

function readLocalFile(): BindingFile {
  store.invalidateIfChanged();
  return store.read();
}

function pendingRelease(
  binding: ProviderGroupBinding,
  cleanups: Readonly<Record<string, ProviderGroupBindingCleanup>>,
): boolean {
  const cleanup = cleanups[binding.providerId];
  return cleanup !== undefined && (cleanup.keepMemberKeys === null || !cleanup.keepMemberKeys.includes(binding.memberKey));
}

/** 组文件里的清理意图先使旧绑定失效，完成本机解除落盘后再逐代确认。 */
async function finishPendingCleanups(assertCurrent: () => void, assertWritable?: () => void): Promise<void> {
  const lockGuard = assertWritable ? { assertWritable } : undefined;
  for (;;) {
    assertCurrent();
    const cleanups = listProviderGroupBindingCleanups();
    const pending = Object.entries(cleanups);
    if (pending.length === 0) return;
    await store.updateAtomic(({ value }) => {
      assertCurrent();
      const sessions = { ...value.sessions };
      const released = { ...value.released };
      let changed = false;
      for (const [sessionId, binding] of Object.entries(sessions)) {
        if (!pendingRelease(binding, cleanups)) continue;
        delete sessions[sessionId];
        released[sessionId] = { providerId: binding.providerId, at: cleanups[binding.providerId].at };
        changed = true;
      }
      return changed ? { sessions, released: prune(released) } : {};
    }, lockGuard);
    assertCurrent();
    for (const [providerId, cleanup] of pending) {
      await completeProviderGroupBindingCleanup(providerId, cleanup.token, assertWritable);
      assertCurrent();
    }
  }
} function readProviderGroupBinding(sessionId: string): ProviderGroupBinding | null {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  const cleanups = listProviderGroupBindingCleanups();
  const local = readLocalFile().sessions[sessionId];
  if (local) return pendingRelease(local, cleanups) ? null : local;
  remoteStore.invalidateIfChanged();
  return remoteStore.read().sessions[sessionId] ?? null;
} function listProviderGroupBindings(): Record<string, ProviderGroupBinding> {
  const cleanups = listProviderGroupBindingCleanups();
  return Object.fromEntries(Object.entries(readLocalFile().sessions).filter(([, binding]) => !pendingRelease(binding, cleanups)));
} function listRemoteProviderGroupBindings(): Record<string, ProviderGroupBinding> {
  remoteStore.invalidateIfChanged();
  return remoteStore.read().sessions;
}

async function writeIn(
  target: typeof store,
  sessionId: string,
  binding: ProviderGroupBinding | null,
  assertCurrent: () => void,
): Promise<void> {
  await target.updateAtomic(({ value }) => {
    assertCurrent();
    const sessions = { ...value.sessions };
    if (binding) sessions[sessionId] = binding;
    else if (sessionId in sessions) delete sessions[sessionId];
    else return {};
    const release = value.released?.[sessionId];
    if (binding && release && sameGroup(release, binding)) {
      // 显式重新分配给这个组时，同一次提交清除本机解除记录；其他组的记录仍保留。
      const released = { ...value.released };
      delete released[sessionId];
      return { sessions: prune(sessions), released };
    }
    return { sessions: prune(sessions) };
  });
} async function writeProviderGroupBinding(
  sessionId: string,
  binding: { providerId: string; memberKey: string; groupDeviceId?: string | null } | null,
  now: number = Date.now(),
): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('Invalid session id');
  const remote = typeof binding?.groupDeviceId === 'string';
  const normalized = binding ? normalizeBinding({ ...binding, at: now }, remote) : null;
  if (binding && !normalized) throw new Error('Invalid provider group binding');
  await withProviderGroupMutation(async () => {
    const assertLocalBindingWritable = () => {
      assertCurrent();
      if (remoteStore.inspect().status !== 'ready') throw new OverrideSettingsError('UNREADABLE');
    };
    if (remote) assertCurrent();
    else assertLocalBindingWritable();
    // 先完成之前已提交的移出，避免新分配覆盖旧绑定后失去该任务的解除证据。
    await finishPendingCleanups(assertCurrent);
    assertCurrent();
    await writeIn(remote ? remoteStore : store, sessionId, normalized, remote ? assertCurrent : assertLocalBindingWritable);
    assertCurrent();
    if (remote) {
      await writeIn(store, sessionId, null, assertCurrent);
    } else {
      try {
        await remoteStore.commitAtomic((_current, { sessions }) => {
          if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions) || !Object.hasOwn(sessions, sessionId)) return {};
          const remaining = { ...sessions };
          delete remaining[sessionId];
          return Object.keys(remaining).length ? { set: { sessions: remaining } } : { clear: ['sessions'] };
        }, { assertCurrent, compactIfOversized: true });
      } catch (error) {
        assertCurrent();
        throw new Error('The local binding update completed, but remote binding cleanup failed', { cause: error });
      }
    }
    assertCurrent();
    // 重新由同一个组分配(例如清空后当作新任务)：之前解除过的记录作废。
    const release = normalized ? releasedStore.read().sessions[sessionId] : undefined;
    if (normalized && release && sameGroup(release, normalized)) {
      await releasedStore.updateAtomic(({ value }) => {
        assertCurrent();
        const current = value.sessions[sessionId];
        if (!current || !sameGroup(current, normalized)) return {};
        const sessions = { ...value.sessions };
        delete sessions[sessionId];
        return { sessions };
      });
      assertCurrent();
    }
  });
  assertCurrent();
} function isProviderGroupReleased(sessionId: string, group: ProviderGroupRef): boolean {
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  const cleanups = listProviderGroupBindingCleanups();
  const localFile = readLocalFile();
  const localRelease = localFile.released?.[sessionId];
  if (localRelease && sameGroup(localRelease, group)) return true;
  const binding = localFile.sessions[sessionId];
  if (binding && sameGroup(binding, group) && pendingRelease(binding, cleanups)) return true;
  const release = releasedStore.read().sessions[sessionId];
  return release !== undefined && sameGroup(release, group);
}

async function writeReleases(
  sessionIds: readonly string[],
  group: ProviderGroupRef,
  now: number,
  assertCurrent: () => void = () => undefined,
): Promise<void> {
  assertCurrent();
  const release = normalizeRelease({ ...group, groupDeviceId: group.groupDeviceId ?? undefined, at: now });
  const ids = sessionIds.filter((id) => SESSION_ID_PATTERN.test(id));
  if (!release || ids.length === 0) return;
  await releasedStore.updateAtomic(({ value }) => {
    assertCurrent();
    const sessions = { ...value.sessions };
    for (const id of ids) sessions[id] = release;
    return { sessions: prune(sessions) };
  });
  assertCurrent();
} async function markProviderGroupReleased(
  sessionId: string,
  group: ProviderGroupRef,
  now: number = Date.now(),
): Promise<void> {
  await writeReleases([sessionId], group, now);
} async function pruneProviderGroupBindings(
  providerId: string,
  keepMemberKeys: ReadonlySet<string> | null,
  now: number = Date.now(),
  options?: { assertWritable?: () => void },
): Promise<void> {
  // The optional write guard (Node Host admission) runs with every owner check and every lock attempt.
  const ownerScope = captureProviderManagementScope();
  const guard = options?.assertWritable;
  const assertCurrent = guard ? () => { ownerScope(); guard(); } : ownerScope;
  await withProviderGroupMutation(async () => {
    await finishPendingCleanups(assertCurrent, guard);
    assertCurrent();
    // 已提交的移出已由意图回放完成；旧 IPC 请求恢复时，不能按过期快照再解除新分配。
    const stored = readProviderGroup(providerId);
    const current = stored ? withLocalProviderGroupAccounts(stored, providerId) : null;
    if (current && (keepMemberKeys === null || current.members.length !== keepMemberKeys.size
      || current.members.some((member) => !keepMemberKeys.has(member.key)))) return;
    await store.updateAtomic(({ value }) => {
      assertCurrent();
      const sessions = { ...value.sessions };
      const released = { ...value.released };
      let changed = false;
      for (const [sessionId, binding] of Object.entries(sessions)) {
        if (binding.providerId !== providerId) continue;
        if (keepMemberKeys?.has(binding.memberKey)) continue;
        delete sessions[sessionId];
        released[sessionId] = { providerId, at: now };
        changed = true;
      }
      // 删除绑定与阻止自动恢复的记录共用一份文件、一把锁；提交后无需再写另一份文件。
      return changed ? { sessions, released: prune(released) } : {};
    }, guard ? { assertWritable: guard } : undefined);
  }, guard ? { assertWritable: guard } : undefined);
} const __testing = { normalize, normalizeRemote, normalizeReleased, prune };
return { MAX_PROVIDER_GROUP_BINDINGS, readProviderGroupBinding, listProviderGroupBindings, listRemoteProviderGroupBindings, writeProviderGroupBinding, isProviderGroupReleased, markProviderGroupReleased, pruneProviderGroupBindings, __testing };
}
