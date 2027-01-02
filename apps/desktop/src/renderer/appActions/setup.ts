import type { AppActionHandlers } from '../../shared/appActions/define';
import type { setupActions } from '../../shared/appActions/setup';
import { SETUP_MIGRATION_SECRETS_KEY, type SetupMigrationPlan } from '../../shared/setupMigration';
import { applySelectedSetup, previewSetup } from '@/features/setup-migration/applySetup';
import { notifySetupMigrationStateChanged, openSetupMigration } from '@/features/setup-migration/setupMigrationStore';
import { openFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import { offersOriginalSessions } from '../../shared/pluginEngines';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { AppActionError, requireAccount, unavailable } from './error';

const PLAN_LIMIT = 4;
const plans = new Map<string, { plan: SetupMigrationPlan; owner: DataOwnerGeneration }>();
const api = () => window.electronAPI;

export const plannedSource = (planId: string) => plans.get(planId)?.plan.source.name;

function planItems(plan: SetupMigrationPlan) {
  const item = (kind: string, { key, state, reason }: { key: string; state: string; reason?: string }, name: string, needsUser?: string) =>
    ({ key, kind, name, state, ...(reason ? { reason } : {}), ...(needsUser ? { needsUser } : {}) });
  return [
    ...plan.plugins.map(entry => item('plugin', entry, entry.name, entry.consent ? '需要用户批准权限' : undefined)),
    ...plan.skills.map(entry => item('skill', entry, entry.name)),
    ...plan.providers.map(entry => item('provider', entry, entry.provider.name)),
    ...plan.mcpServers.map(entry => item('external-tool', entry, entry.server.name)),
    ...plan.builtinTools.map(entry => item('built-in-tool', entry, entry.id)),
    ...plan.access.map(entry => item('access', entry, entry.id)),
    ...plan.sshHosts.map(entry => item('ssh-host', entry, `${entry.displayName} (${entry.user}@${entry.hostname})`)),
    ...plan.settings.map(entry => item('settings', entry, entry.id)),
    ...(plan.rendererPrefs ? [item('display', plan.rendererPrefs, 'display')] : []),
    ...(plan.secrets ? [item('keys', plan.secrets, plan.secrets.items.map(entry => entry.name).join('、'), '需要用户在来源电脑上核对验证码')] : []),
  ];
}

const hasOwnPrograms = () => api().platform === 'win32';

async function readFolders() {
  const { engineRoot } = api();
  if (!hasOwnPrograms()) return { downloads: await engineRoot.get() || 'default' };
  const source = async (kind: 'claude-code' | 'codex') => {
    const { path, invalid } = await engineRoot.source(kind, 'get');
    return { ownProgram: path || null, ...(invalid ? { invalid } : {}) };
  };
  const [downloads, claude, codex] = await Promise.all([engineRoot.get(), source('claude-code'), source('codex')]);
  return { downloads: downloads || 'default', 'claude-code': claude, codex };
}

async function changeFolder(folder: 'downloads' | 'claude-code' | 'codex', change: 'choose' | 'reset') {
  if (api().hostClientMode === true) unavailable('引擎由 Cindy 后台服务管理，不能在这里修改。');
  if (folder !== 'downloads' && !hasOwnPrograms()) unavailable('只有 Windows 可以改用自己安装的引擎程序。');
  await (folder === 'downloads' ? api().engineRoot[change]() : api().engineRoot.source(folder, change));
  return { ...await readFolders(), takesEffect: 'after-restart' };
}

export const setupHandlers: AppActionHandlers<typeof setupActions> = {
  'setup-migration.read': async () => {
    requireAccount();
    const [sources, { lastRun }] = await Promise.all([api().setupMigration.sources(), api().setupMigration.state()]);
    return { sources, ...(lastRun ? { lastRun: { from: lastRun.sourceName, finishedAt: lastRun.finishedAt },
      todo: lastRun.checklist.filter(item => !item.done).map(({ id, kind, label, details }) => ({ id, kind, label, details })) } : {}) };
  },
  'setup-migration.preview': async ({ deviceId }) => {
    requireAccount();
    const owner = getDataOwnerGeneration();
    const plan = await previewSetup(deviceId);
    if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号已切换，这份迁移预览已作废。');
    plans.set(plan.planId, { plan, owner });
    for (const oldest of [...plans.keys()].slice(0, -PLAN_LIMIT)) plans.delete(oldest);
    return { planId: plan.planId, from: plan.source.name, items: planItems(plan), notReadable: plan.unavailable };
  },
  'setup-migration.apply': async ({ planId, keys }) => {
    requireAccount();
    const planned = plans.get(planId) ?? unavailable('这份迁移预览已失效，请重新用 setup-migration.preview 读取。');
    if (!isDataOwnerGenerationCurrent(planned.owner)) {
      plans.delete(planId);
      throw new AppActionError('OWNER_CHANGED', '账号已切换，这份迁移预览已作废，请重新预览。');
    }
    const { plan, owner } = planned;
    const items = new Map(planItems(plan).map(item => [item.key, item]));
    for (const key of keys) {
      const item = items.get(key);
      if (item?.state !== 'ready') unavailable(`「${item?.name ?? key}」现在不能迁移。`);
      if (key === SETUP_MIGRATION_SECRETS_KEY || item.needsUser)
        throw new AppActionError('USER_REQUIRED', `「${item.name}」${item.needsUser}，请用 setup-migration.open 打开迁移助理。`);
    }
    if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号已切换，没有迁移。');
    const { results, checklist, prefsChanged } = await applySelectedSetup(plan, keys, [], () => {});
    plans.delete(planId);
    notifySetupMigrationStateChanged();
    return { results: results.map(({ key, outcome, code }) => ({ key, name: items.get(key)?.name, outcome, code })),
      todo: checklist.filter(item => !item.done).map(({ id, kind, label }) => ({ id, kind, label })),
      ...(prefsChanged ? { note: '显示偏好要重启 Cindy 后才会全部生效。' } : {}) };
  },
  'setup-migration.open': async ({ deviceId }) => {
    openSetupMigration(deviceId ? { initialDeviceId: deviceId, autoPreview: true } : undefined);
    return { waitingForUser: true };
  },
  'setup-migration.dismiss': async ({ itemId }) => {
    const state = await api().setupMigration.dismiss(itemId ? { kind: 'checklist-item', id: itemId } : { kind: 'checklist' });
    notifySetupMigrationStateChanged();
    return { todo: state.lastRun?.checklist.filter(item => !item.done).map(({ id, label }) => ({ id, label })) ?? [] };
  },
  'guide.open': async () => { openFirstRunGuide({ manual: true, migration: false, legacyMigrated: false }); },
  'original-sessions.list': async ({ providerId, directory }) => {
    const engines = (await api().maker.listPluginEngines()).filter(engine => !engine.hidden && offersOriginalSessions(engine));
    if (!providerId) return { engines: engines.map(engine => ({ providerId: engine.providerId, name: engine.name })) };
    if (!engines.some(engine => engine.providerId === providerId)) unavailable('这个插件引擎没有可读取的原会话。');
    return api().localDb.sessionImport.listOriginal({ providerId, ...(directory ? { cwd: directory } : {}) });
  },
  'original-sessions.open': async ({ providerId, sessionId }) => {
    const { taskId, history, issue } = await api().localDb.sessionImport.openOriginal({ providerId, id: sessionId });
    if (!taskId) throw new AppActionError('NOT_OPENED', `没有打开这个会话：${issue ?? 'failed'}`);
    return { taskId, history };
  },
  'engine-folder.read': readFolders,
  'engine-folder.choose': ({ folder }) => changeFolder(folder, 'choose'),
  'engine-folder.reset': ({ folder }) => changeFolder(folder, 'reset'),
  'logs.open-folder': async () => {
    if (!(await api().openLogsDir()).success) unavailable('没有打开日志文件夹。');
  },
  'logs.upload': async () => {
    const state = await api().getLogUploadSettings();
    if (!state.targetConfigured) unavailable('当前版本没有配置日志上传。');
    if (!state.manualUploadAvailable) throw new AppActionError('CONSENT_REQUIRED', '需要用户先在「设置 → 关于」里同意日志上传。');
    const { uploadCode, recordCount } = await api().uploadLogsNow();
    return { uploadCode, recordCount };
  },
};
