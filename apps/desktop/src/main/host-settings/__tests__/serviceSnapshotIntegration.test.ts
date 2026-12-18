import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostSettingsDomain, HostSettingsUpdate } from '../../../shared/hostSettings.js';

const isolated = vi.hoisted(() => ({
  root: '', owner: 'fixture-owner', generation: 1, pending: false, managed: true, signedOut: false,
  preInvalidationListeners: new Set<() => void>(),
  forbiddenOwnerLoad: vi.fn(() => { throw new Error('No session loading or owner-scoped getter'); }),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('electron', () => ({ app: { getPath: () => isolated.root }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => isolated.root, userDataPath: (...parts: string[]) => path.join(isolated.root, ...parts) }));
const appearanceApplied = vi.hoisted(() => vi.fn());
vi.mock('../../appearance-settings-ipc.js', async () => {
  const store = await vi.importActual<typeof import('../../appearance-settings-store.js')>('../../appearance-settings-store.js');
  return {
    updateAppearanceFromSettings: async (patch: never) => { appearanceApplied(); return store.writeAppearanceSettingsPatch(patch); },
    resetAppearanceFromSettings: async () => { appearanceApplied(); return store.resetAppearanceSettings(); },
  };
});
const appWindow = vi.hoisted(() => ({ userPrompt: undefined as string | undefined, answers: true, onRead: vi.fn() }));
vi.mock('../../app-settings/preferences.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../app-settings/preferences.js')>(),
  manageAppPreferences: async (operation: string, _patch?: unknown, _visibility?: unknown, { userPrompt }: { userPrompt?: string } = {}) => {
    if (!appWindow.answers || operation !== 'user-prompt') throw new Error('PREFERENCE_WINDOW_NOT_READY');
    await appWindow.onRead?.();
    if (userPrompt !== undefined) appWindow.userPrompt = userPrompt;
    return { value: {}, userPrompt: appWindow.userPrompt };
  },
}));
vi.mock('../../instance-runtime/config.js', () => ({ getInstanceConfig: () => isolated.managed ? {} : null }));
vi.mock('../../logger.js', () => ({ createLogger: () => isolated.logger }));
vi.mock('../../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: { child: () => isolated.logger }, createMakerLogger: () => isolated.logger }));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: () => undefined }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: () => { throw new Error('Unexpected provider service'); } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => String(isolated.generation),
  peekCommittedAppSession: () => ({ mode: 'cloud', dataOwnerId: isolated.owner, generation: isolated.generation }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: isolated.signedOut ? null : isolated.owner, ownerGeneration: isolated.generation }),
  isAppSessionBoundaryPending: () => isolated.pending,
  onAppSessionPreInvalidation: (listener: () => void) => {
    isolated.preInvalidationListeners.add(listener);
    return () => { isolated.preInvalidationListeners.delete(listener); };
  },
  dataOwnerStorageKey: (id: string) => `test-${id}`,
  getActiveAppSession: isolated.forbiddenOwnerLoad,
  ownerScopedUserDataPath: isolated.forbiddenOwnerLoad,
}));
import {
  configureHostSettingsApplication, getHostSettings, getHostSettingsOperation,
  onHostSettingsChanged, readHostSettings, updateHostSettings,
} from '../index.js';
import { projectSettingsSnapshot } from '../snapshotProjection.js';
import { inspectPreferenceSettingsForSnapshot } from '../readers/preferences.js';
import { captureHostPersonalization, createOwnerBoundStartupSignal } from '../startup.js';
import { startReadsLocalStartupUserPrompt, type StartupUserPromptConsumerShape } from '@cindy/maker-core';
import { configureDelegatedPersonalization, readPersonalization, windowUserPrompt } from '../personalization.js';
import { personalizationService } from '../personalization-ipc.js';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { writeDatabaseSizeWarningSettings } from '../../database-size-warning-settings.js';

const warning = vi.fn();
const caller = { id: 'fixture-session', assertCurrent: () => {} };
const disposers: Array<() => void> = [];
async function change(domain: HostSettingsDomain, values: Pick<HostSettingsUpdate, 'set' | 'clear'>) {
  if (domain === 'personalization') {
    await personalizationService.migrate({ dataOwnerId: isolated.owner, ownerGeneration: isolated.generation }, appWindow.userPrompt ?? null, () => {});
  }
  const current = await getHostSettings(caller, domain);
  if (current.status !== 'ready' || !('operationId' in current)) throw new Error('fixture settings not ready');
  return { domain, expectedRevision: current.revision, operationId: current.operationId, ...values };
}
beforeEach(() => {
  isolated.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-service-snapshot-'));
  isolated.owner = 'fixture-owner'; isolated.generation += 1; isolated.pending = false; isolated.managed = true; isolated.signedOut = false;
  appWindow.userPrompt = undefined; appWindow.answers = true; appWindow.onRead.mockReset();
  isolated.preInvalidationListeners.clear();
  vi.clearAllMocks(); warning.mockImplementation(() => {});
  configureHostSettingsApplication({ databaseWarning: warning });
});
afterEach(() => {
  configureDelegatedPersonalization(null);
  for (const dispose of disposers.splice(0)) dispose();
  try { expect(isolated.forbiddenOwnerLoad).not.toHaveBeenCalled(); }
  finally { fs.rmSync(isolated.root, { recursive: true, force: true }); }
});

describe('真实 Host 领域保存到脱敏快照的集成', () => {
  it('云实例首次读取空提示词并直接保存，旧值延后到达时不覆盖新值', async () => {
    const current = await getHostSettings(caller, 'personalization');
    expect(current).toMatchObject({ status: 'ready' });
    if (current.status !== 'ready') throw new Error('personalization unavailable');
    expect(await readPersonalization()).toMatchObject({ status: 'ready', value: { userPrompt: '' } });
    expect(fs.existsSync(ownerScopedPath(isolated.root, isolated.owner, 'personalization.json'))).toBe(false);
    const result = await updateHostSettings(caller, { domain: 'personalization', expectedRevision: current.revision,
      operationId: current.operationId, set: { userPrompt: '云端提示词' } });
    expect(result).toMatchObject({ saved: true });
    const migrated = await personalizationService.migrate({ dataOwnerId: isolated.owner, ownerGeneration: isolated.generation }, '旧提示词', () => {});
    expect(migrated.value.userPrompt).toBe('云端提示词');
  });
  it('任务启动期间账户切换立即中止启动，完成后取消监听', () => {
    const lifecycle = createOwnerBoundStartupSignal([]);
    expect(lifecycle.signal.aborted).toBe(false);
    expect(isolated.preInvalidationListeners.size).toBe(1);
    for (const listener of isolated.preInvalidationListeners) listener();
    expect(lifecycle.signal.aborted).toBe(true);
    lifecycle.close();
    expect(isolated.preInvalidationListeners.size).toBe(0);
  });

  it('任务启动完成后不再响应账户切换', () => {
    const lifecycle = createOwnerBoundStartupSignal([]);
    lifecycle.close();
    expect(isolated.preInvalidationListeners.size).toBe(0);
    for (const listener of isolated.preInvalidationListeners) listener();
    expect(lifecycle.signal.aborted).toBe(false);
  });

  it('已有启动取消信号会向账户绑定信号传递取消原因', () => {
    const upstream = new AbortController();
    const lifecycle = createOwnerBoundStartupSignal([undefined, upstream.signal]);
    const reason = new Error('任务已取消');
    upstream.abort(reason);
    expect(lifecycle.signal.aborted).toBe(true);
    expect(lifecycle.signal.reason).toBe(reason);
    lifecycle.close();
    expect(isolated.preInvalidationListeners.size).toBe(0);
  });

  it('绑定时上游信号已经取消也立即中止', () => {
    const upstream = new AbortController();
    upstream.abort(new Error('先前已取消'));
    const lifecycle = createOwnerBoundStartupSignal([upstream.signal]);
    expect(lifecycle.signal.aborted).toBe(true);
    expect(lifecycle.signal.reason).toBe(upstream.signal.reason);
    lifecycle.close();
  });
  it('普通桌面新任务迁移旧提示词，后续任务读取主进程权威值', async () => {
    isolated.managed = false;
    appWindow.userPrompt = '桌面旧提示词';
    const first: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(first);
    expect(first.userPrompt).toBe('桌面旧提示词');
    const owner = { dataOwnerId: isolated.owner, ownerGeneration: isolated.generation };
    const current = personalizationService.inspect(owner, () => {});
    if (current.status !== 'ready') throw new Error('fixture settings not ready');
    await personalizationService.save(owner, '主进程新提示词', current.revision, () => {});
    appWindow.userPrompt = '过时的窗口副本';
    const next: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(next);
    expect(next.userPrompt).toBe('主进程新提示词');
    expect(next.startupUserPromptRevision).toBe(personalizationService.inspect(owner, () => {}).revision);
    expect(first.hostStartupPreferences?.userPrompt).toBe('桌面旧提示词');
  });

  it('普通桌面读取提示词期间切换账户时不写入旧账户或启动任务', async () => {
    isolated.managed = false;
    appWindow.userPrompt = '旧账户提示词';
    const previousOwner = isolated.owner;
    appWindow.onRead.mockImplementationOnce(async () => { isolated.owner = 'replacement-owner'; isolated.generation += 1; });
    const opts: Parameters<typeof captureHostPersonalization>[0] = {};
    await expect(captureHostPersonalization(opts)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(opts.userPrompt).toBeUndefined();
    expect(fs.existsSync(ownerScopedPath(isolated.root, previousOwner, 'personalization.json'))).toBe(false);
    expect(fs.existsSync(ownerScopedPath(isolated.root, isolated.owner, 'personalization.json'))).toBe(false);
  });

  it('普通桌面退出登录后使用临时空值，不导入先前账户的窗口提示词', async () => {
    isolated.managed = false; isolated.signedOut = true;
    appWindow.userPrompt = '此前账户的提示词';
    const opts: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('');
  });
  it('云实例连接 Host 时从 Host 读取任务提示词，并拒绝绕开 Host 的写入', async () => {
    const inspect = vi.fn(async () => ({ initialized: true, userPrompt: 'Host 权威值', revision: 'host-rev', acceptsLegacy: false }));
    const migrate = vi.fn();
    configureDelegatedPersonalization({ inspect, migrate, save: vi.fn() });
    const opts: Parameters<typeof captureHostPersonalization>[0] = { userPrompt: '旧的桌面副本' };
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('Host 权威值');
    const current = await getHostSettings(caller, 'personalization');
    if (current.status !== 'ready' || !('operationId' in current)) throw new Error('fixture settings not ready');
    const result = await updateHostSettings(caller, { domain: 'personalization', expectedRevision: current.revision,
      operationId: current.operationId, set: { userPrompt: '不可写到桌面副本' } });
    expect(result).toMatchObject({ saved: false, code: 'UNSUPPORTED_CAPABILITY' });
    expect(migrate).not.toHaveBeenCalled();
    expect(fs.existsSync(ownerScopedPath(isolated.root, isolated.owner, 'personalization.json'))).toBe(false);
  });
  it('任务启动读取权威提示词期间切换账号时拒绝跨账号重试', async () => {
    const inspect = vi.fn(async () => ({ initialized: true, userPrompt: '新账号提示词', revision: 'new-rev', acceptsLegacy: false }));
    inspect.mockImplementationOnce(async () => {
      isolated.owner = 'replacement-owner'; isolated.generation += 1;
      return { initialized: true, userPrompt: '旧账号提示词', revision: 'old-rev', acceptsLegacy: false };
    });
    configureDelegatedPersonalization({ inspect, migrate: vi.fn(), save: vi.fn() });
    const opts: Parameters<typeof captureHostPersonalization>[0] = { userPrompt: '旧任务输入' };
    await expect(captureHostPersonalization(opts)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(opts.userPrompt).toBe('旧任务输入');
    expect(opts.hostStartupPreferences).toBeUndefined();
  });
  it('任务启动迁移旧提示词期间切换账号时不继续读取新账号', async () => {
    const inspect = vi.fn(async () => ({ initialized: false, userPrompt: '', revision: 'initial-rev', acceptsLegacy: true }));
    const migrate = vi.fn(async () => {
      isolated.owner = 'replacement-owner'; isolated.generation += 1;
      return { initialized: true, userPrompt: '旧账号提示词', revision: 'old-rev', acceptsLegacy: false };
    });
    appWindow.userPrompt = '旧账号提示词';
    configureDelegatedPersonalization({ inspect, migrate, save: vi.fn() });
    const ownerAtStart = { dataOwnerId: isolated.owner, ownerGeneration: isolated.generation };
    await expect(windowUserPrompt(3, vi.fn())).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(migrate).toHaveBeenCalledWith(ownerAtStart, '旧账号提示词');
    expect(inspect).toHaveBeenCalledTimes(1);
  });
  it('任务启动等待重试期间切换账号时不重新读取新账号', async () => {
    const inspect = vi.fn(async () => ({ initialized: true, userPrompt: '新账号提示词', revision: 'new-rev', acceptsLegacy: false }));
    inspect.mockRejectedValueOnce(new Error('transient unavailable'));
    configureDelegatedPersonalization({ inspect, migrate: vi.fn(), save: vi.fn() });
    const pause = vi.fn(async () => { isolated.owner = 'replacement-owner'; isolated.generation += 1; });
    await expect(windowUserPrompt(3, pause)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledTimes(1);
  });
  it('新任务默认值留在窗口草稿：Host 不读写文件', async () => {
    const dir = path.join(isolated.root, 'owners', `test-${isolated.owner}`);
    fs.mkdirSync(dir, { recursive: true });
    const defaultsFile = path.join(dir, 'host-new-task-defaults.json');
    const defaultsBytes = JSON.stringify({ _initialized: true, worktree: true });
    fs.writeFileSync(defaultsFile, defaultsBytes);
    const writes = [vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'mkdirSync'), vi.spyOn(fs, 'unlinkSync')];
    try {
      expect(readHostSettings().newTaskDefaults).toEqual({ status: 'unavailable', revision: null });
      expect(await getHostSettings(caller, 'newTaskDefaults')).toEqual({ status: 'unavailable', revision: null });
      expect(inspectPreferenceSettingsForSnapshot('darwin').fields['newTaskDefaults.modelId']).toEqual({ status: 'unavailable' });
      for (const spy of writes) expect(spy).not.toHaveBeenCalled();
      expect(isolated.forbiddenOwnerLoad).not.toHaveBeenCalled();
      expect(fs.readFileSync(defaultsFile, 'utf8')).toBe(defaultsBytes);
    } finally { writes.forEach(spy => spy.mockRestore()); }
  });

  it('owner 缺失时直接静态拒绝定位，不回退到全局或临时目录', async () => {
    isolated.owner = '';
    await expect(readPersonalization()).resolves.toEqual({ status: 'unavailable', revision: null });
    expect(readHostSettings().ownerStamp).toBeNull();
    expect(fs.readdirSync(isolated.root)).toEqual([]);
  });

  it('v2只报告 Host 自己保存的值，窗口里的设置报告不可用，读取不写盘且不交出正文', async () => {
    const before = inspectPreferenceSettingsForSnapshot('darwin');
    expect(before.fields['newTaskDefaults.modelId']).toEqual({ status: 'unavailable' });
    expect(before.fields['personalization.customized']).toEqual({ status: 'unavailable' });
    expect(before.fields['desktop.theme']).toEqual({ status: 'unavailable' });
    expect(before.fields['databaseWarning.thresholdGiB']).toEqual({ status: 'value', value: 10, source: 'default' });
    expect(fs.readdirSync(isolated.root)).toEqual([]);
    await updateHostSettings(caller, await change('personalization', { set: { userPrompt: 'PRIVATE-TEST-PROMPT' } }));
    const after = inspectPreferenceSettingsForSnapshot('darwin');
    expect(after.fields['personalization.customized']).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(after)).not.toContain('PRIVATE-TEST-PROMPT');
    await updateHostSettings(caller, await change('personalization', { clear: ['userPrompt'] }));
    expect(inspectPreferenceSettingsForSnapshot('linux').fields['desktop.agentIslandEnabled']).toEqual({ status: 'unsupported' });
  });

  it('第一次查询和投影不创建任何 profile 或 owner 文件', () => {
    const result = projectSettingsSnapshot(readHostSettings());
    expect(result.databaseWarning).toMatchObject({ status: 'supported', fields: { thresholdGiB: { value: 10, source: 'default' } } });
    expect(result.personalization).toMatchObject({ status: 'unavailable' });
    expect(fs.readdirSync(isolated.root)).toEqual([]);
  });

  it('写真实文件，变化通知驱动投影；显式默认值与 clear 不混同', async () => {
    const changed = vi.fn(); disposers.push(onHostSettingsChanged(changed));
    const request = await change('databaseWarning', { set: { thresholdGiB: 10, disabled: false } });
    const receipt = await updateHostSettings(caller, request);
    expect(receipt).toMatchObject({ status: 'saved', saved: true, application: 'applied' });
    expect(changed).toHaveBeenCalledOnce(); expect(warning).toHaveBeenCalledOnce();
    const file = path.join(isolated.root, 'database-size-warning-settings.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ thresholdGiB: 10, disabled: false });
    expect(projectSettingsSnapshot(readHostSettings()).databaseWarning).toMatchObject({ fields: {
      thresholdGiB: { value: 10, source: 'override' }, disabled: { value: false, source: 'override' },
    } });
    const clear = await updateHostSettings(caller, await change('databaseWarning', { clear: ['thresholdGiB', 'disabled'] }));
    expect(clear.saved).toBe(true);
    expect(projectSettingsSnapshot(readHostSettings()).databaseWarning).toMatchObject({ fields: {
      thresholdGiB: { value: 10, source: 'default' }, disabled: { value: false, source: 'default' },
    } });
  });

  it('个性化正文保存在主进程，查询只说是否自定义', async () => {
    const body = '仅用于隔离测试的个性化说明';
    const receipt = await updateHostSettings(caller, await change('personalization', { set: { userPrompt: body } }));
    expect(receipt).toMatchObject({ saved: true, application: 'next_agent_start' });
    const file = ownerScopedPath(isolated.root, isolated.owner, 'personalization.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).userPrompt).toBe(body);
    const state = await getHostSettings(caller, 'personalization');
    expect(state).toMatchObject({ status: 'ready', value: { isCustomized: true } });
    expect(JSON.stringify(state)).not.toContain(body);
    expect(JSON.stringify(projectSettingsSnapshot(readHostSettings()))).not.toContain(body);
    await updateHostSettings(caller, await change('personalization', { clear: ['userPrompt'] }));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).userPrompt).toBe('');
    expect(await getHostSettings(caller, 'personalization')).toMatchObject({ status: 'ready', value: { isCustomized: false } });
  });

  it('其他窗口改过正文时，旧版本号的保存被拒绝', async () => {
    const request = await change('personalization', { set: { userPrompt: '控制端看到的旧版本' } });
    await personalizationService.save({ dataOwnerId: isolated.owner, ownerGeneration: isolated.generation }, '实例窗口里刚改的', request.expectedRevision, () => {});
    expect(await updateHostSettings(caller, request)).toMatchObject({ saved: false, code: 'CONFLICT' });
    expect((await readPersonalization())).toMatchObject({ status: 'ready', value: { userPrompt: '实例窗口里刚改的' } });
  });

  it('保存请求到达主进程存储前正文变化时，仍以冲突返回且保留新值', async () => {
    const request = await change('personalization', { set: { userPrompt: '控制端修改' } });
    const save = personalizationService.save.bind(personalizationService);
    const spy = vi.spyOn(personalizationService, 'save').mockImplementationOnce(async (...args) => {
      await save(args[0], '实例窗口修改', args[2], args[3]);
      return save(...args);
    });
    try {
      expect(await updateHostSettings(caller, request)).toMatchObject({ saved: false, code: 'CONFLICT' });
      expect(await readPersonalization()).toMatchObject({ status: 'ready', value: { userPrompt: '实例窗口修改' } });
    } finally { spy.mockRestore(); }
  });

  it('启动从实例窗口读正文，拒绝控制端副本；生成上下文保持尾部拼接，旧任务不热改', async () => {
    await updateHostSettings(caller, await change('personalization', { set: { userPrompt: 'Host 第一版' } }));
    const first: Parameters<typeof captureHostPersonalization>[0] = {
      userPrompt: '控制端副本', makerMemoryEnabled: true, displayReasoning: 'summarized',
      hostStartupPreferences: { userPrompt: '控制端伪造快照' },
    };
    await captureHostPersonalization(first);
    first.userPrompt += '\n\n项目生成上下文';
    expect(first.hostStartupPreferences).toEqual({ userPrompt: 'Host 第一版', makerMemoryEnabled: true, displayReasoning: 'summarized' });
    expect(first.userPrompt).toBe('Host 第一版\n\n项目生成上下文');
    await updateHostSettings(caller, await change('personalization', { set: { userPrompt: 'Host 第二版' } }));
    expect(first.hostStartupPreferences?.userPrompt).toBe('Host 第一版');
    const next: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(next);
    expect(next.userPrompt).toBe('Host 第二版');
  });

  it('窗口未连接时临时使用空值，旧窗口连接后仍可导入', async () => {
    appWindow.answers = false;
    const opts: Parameters<typeof captureHostPersonalization>[0] = { userPrompt: '控制端副本' };
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('');
    await personalizationService.migrate({ dataOwnerId: isolated.owner, ownerGeneration: isolated.generation }, '旧提示词', () => {});
    const next: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(next);
    expect(next.userPrompt).toBe('旧提示词');
  });

  it('首次启动优先迁移已连接窗口中的旧提示词', async () => {
    appWindow.userPrompt = '旧窗口提示词';
    const opts: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('旧窗口提示词');
  });

  it('旧窗口明确保存了空提示词时，后连客户端的不同旧值不能自动覆盖', async () => {
    appWindow.userPrompt = '';
    const opts: Parameters<typeof captureHostPersonalization>[0] = {};
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe('');
    const owner = { dataOwnerId: isolated.owner, ownerGeneration: isolated.generation };
    const initial = personalizationService.inspect(owner, () => {});
    expect(initial).toMatchObject({ status: 'ready', value: { userPrompt: '', migrationState: 'imported' } });
    const later = await personalizationService.migrate(owner, '另一客户端旧提示词', () => {});
    expect(later.value).toMatchObject({ userPrompt: '', migrationState: 'imported' });
    expect(later.value.userPrompt).not.toBe('另一客户端旧提示词');
  });

  it('字体正文只留 Host，快照只带自定义标志和数值', async () => {
    await updateHostSettings(caller, await change('appearance', { set: { uiFamily: '仅本地测试字体', uiSize: 16, windowZoom: 1.2 } }));
    expect(appearanceApplied).toHaveBeenCalledOnce();
    const snapshot = projectSettingsSnapshot(readHostSettings());
    expect(snapshot.appearance).toMatchObject({ fields: { uiFontCustomized: { value: true, source: 'override' }, uiFontSize: { value: 16 }, zoomFactor: { value: 1.2 } } });
    expect(JSON.stringify(snapshot)).not.toContain('仅本地测试字体');
  });

  it('应用失败仍报告已保存，同 ID 重试不再次写入/应用', async () => {
    warning.mockImplementation(() => { throw new Error('模拟应用失败，不应进入回执'); });
    const changed = vi.fn(); disposers.push(onHostSettingsChanged(changed));
    const request = await change('databaseWarning', { set: { thresholdGiB: 20 } });
    const first = await updateHostSettings(caller, request);
    const second = await updateHostSettings(caller, request);
    expect(first).toMatchObject({ status: 'saved', saved: true, application: 'failed' }); expect(second).toEqual(first);
    expect(getHostSettingsOperation(caller, request.operationId)).toMatchObject(first);
    expect(warning).toHaveBeenCalledOnce(); expect(changed).toHaveBeenCalledOnce();
    expect(projectSettingsSnapshot(readHostSettings()).databaseWarning).toMatchObject({ fields: { thresholdGiB: { value: 20, source: 'override' } } });
  });

  it('原子发布成功后回读故障，不把已经写入的更改报告成未保存', async () => {
    const file = path.join(isolated.root, 'database-size-warning-settings.json');
    const request = await change('databaseWarning', { set: { thresholdGiB: 25 } });
    const originalRename = fs.renameSync;
    const originalRead = fs.readFileSync;
    let published = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      originalRename(from, to);
      if (String(to) === file) published = true;
    });
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (published && String(args[0]) === file) throw Object.assign(new Error('模拟回读故障'), { code: 'EACCES' });
      return originalRead(...args);
    }) as typeof fs.readFileSync);
    try {
      const receipt = await updateHostSettings(caller, request);
      expect(published).toBe(true);
      expect(receipt).toMatchObject({ status: 'saved', saved: true });
      expect(receipt.revision).toEqual(expect.any(String));
    } finally { read.mockRestore(); rename.mockRestore(); }
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).thresholdGiB).toBe(25);
  });

  it('个性化查询不返回正文', async () => {
    const body = '仅本地保存的测试说明';
    await updateHostSettings(caller, await change('personalization', { set: { userPrompt: body } }));
    expect(JSON.stringify(await getHostSettings(caller, 'personalization'))).not.toContain(body);
    expect(JSON.stringify(projectSettingsSnapshot(readHostSettings()))).not.toContain(body);
  });

  it('旧 UI writer 写入也通知，过期 CAS 拒绝覆盖，投影反映磁盘新值', async () => {
    const request = await change('databaseWarning', { set: { thresholdGiB: 30 } });
    const changed = vi.fn(); disposers.push(onHostSettingsChanged(changed));
    await writeDatabaseSizeWarningSettings({ thresholdGiB: 40 });
    expect(changed).toHaveBeenCalledOnce();
    expect(await updateHostSettings(caller, request)).toMatchObject({ saved: false, code: 'CONFLICT' });
    expect(projectSettingsSnapshot(readHostSettings()).databaseWarning).toMatchObject({ fields: { thresholdGiB: { value: 40 } } });
  });

  it('坏文件读为 unavailable，不删除、不修复、不把默认值报成真实设置', () => {
    const file = path.join(isolated.root, 'database-size-warning-settings.json');
    fs.writeFileSync(file, '{broken-fixture');
    expect(projectSettingsSnapshot(readHostSettings()).databaseWarning).toEqual({ status: 'unavailable', scope: 'profile', boundary: 'immediate' });
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken-fixture');
  });
});


describe('本机后台新普通任务的个性化启动快照', () => {
  type Startup = Parameters<typeof captureHostPersonalization>[0] & StartupUserPromptConsumerShape;

  it('按启动时保存值冻结快照，清空后只影响下一任务', async () => {
    isolated.managed = false;
    appWindow.userPrompt = 'synthetic instruction';
    const first: Startup = { agentKind: 'codex' };
    await captureHostPersonalization(first);
    expect(first.hostStartupPreferences?.userPrompt).toBe('synthetic instruction');
    const owner = { dataOwnerId: isolated.owner, ownerGeneration: isolated.generation };
    const current = personalizationService.inspect(owner, () => {});
    if (current.status !== 'ready') throw new Error('fixture settings not ready');
    await personalizationService.save(owner, '', current.revision, () => {});
    const next: Startup = { agentKind: 'codex' };
    await captureHostPersonalization(next);
    expect(next.hostStartupPreferences?.userPrompt).toBe('');
    expect(first.hostStartupPreferences?.userPrompt).toBe('synthetic instruction');
    expect(appWindow.onRead).toHaveBeenCalledTimes(1);
  });

  it.each(['explicit override', ''])('保留显式调用值 %j 且不声明其读取过本机提示词', async userPrompt => {
    isolated.managed = false;
    await personalizationService.migrate({ dataOwnerId: isolated.owner, ownerGeneration: isolated.generation }, 'saved value', () => {});
    const opts: Startup = { agentKind: 'codex', userPrompt };
    await captureHostPersonalization(opts);
    expect(opts.userPrompt).toBe(userPrompt);
    expect(opts.startupUserPromptRevision).toBeUndefined();
    expect(opts.hostStartupPreferences?.userPrompt).toBe(userPrompt);
  });

  it('调用值与保存值一致时声明该 revision', async () => {
    isolated.managed = false;
    const owner = { dataOwnerId: isolated.owner, ownerGeneration: isolated.generation };
    await personalizationService.migrate(owner, 'saved value', () => {});
    const opts: Startup = { agentKind: 'codex', userPrompt: 'saved value' };
    await captureHostPersonalization(opts);
    expect(opts.startupUserPromptRevision).toBe(personalizationService.inspect(owner, () => {}).revision);
  });

  it.each([
    { agentKind: 'acp' as const }, { agentDeviceId: 'other-device' }, { remoteHostId: 'other-host' },
    { reviewMode: true as const }, { consumesStartupUserPrompt: false as const },
  ])('不向其他执行范围读取本机指令 %j', async patch => {
    isolated.managed = false;
    const opts = { agentKind: 'codex', ...patch } as Startup;
    expect(startReadsLocalStartupUserPrompt(opts)).toBe(false);
  });

  it('读取期间 owner 已变化，拒绝把新 owner 的文字写入旧任务', async () => {
    isolated.managed = false;
    appWindow.onRead.mockImplementationOnce(() => {
      isolated.owner = 'different-owner'; isolated.generation += 1; appWindow.userPrompt = 'different owner';
    });
    const opts: Startup = { agentKind: 'codex' };
    await expect(captureHostPersonalization(opts)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(opts.userPrompt).toBeUndefined();
  });

  it('账号边界待定时不读取指令，直接拒绝启动', async () => {
    isolated.managed = false;
    isolated.pending = true;
    const opts: Startup = { agentKind: 'codex' };
    await expect(captureHostPersonalization(opts)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(opts.userPrompt).toBeUndefined();
    expect(opts.hostStartupPreferences).toBeUndefined();
    expect(appWindow.onRead).not.toHaveBeenCalled();
  });
});
