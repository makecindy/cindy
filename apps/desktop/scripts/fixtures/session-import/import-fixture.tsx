import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { SessionImportSection } from '../../../src/renderer/components/settings/SessionImportSection';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';
import type { ImportCandidate, ImportJobView, ImportScanResult, ImportSourceId, OriginalSession } from '../../../src/shared/sessionImport';

const NOW = 1793250000000;
const DAY = 86_400_000;
const MB = 1024 * 1024;

function candidate(source: ImportSourceId, index: number, title: string, group: string | null, extra: Partial<ImportCandidate> = {}): ImportCandidate {
  return {
    key: `${source}:fixture-${index}`, source, id: `fixture-${index}`, title,
    cwd: group ? `/Users/alex/Projects/${group}` : null,
    groupKey: group ? `/Users/alex/Projects/${group}` : 'dialogue', groupName: group ?? '',
    groupPath: group ? `~/Projects/${group}` : null, dialogue: !group,
    updatedAt: NOW - index * DAY, archived: false, sizeBytes: 4 * MB, missingDir: false, hidden: null,
    unsupportedVersion: null, ...extra,
  };
}

const CANDIDATES: ImportCandidate[] = [
  candidate('codex', 0, 'Fix imported Codex tasks that cannot continue', 'cindy', { sizeBytes: 227 * MB }),
  candidate('claude', 1, '设置页「任务导入」重构方案', 'cindy'),
  candidate('pi', 2, 'review: Codex 分页历史祖先链补齐', 'cindy'),
  candidate('cursor', 3, 'Landing page hero copy and pricing table', 'orbit-garden-site', { missingDir: null }),
  candidate('opencode', 4, 'Migrate the settings store to SQLite', 'orbit-garden-site', { archived: true, missingDir: null }),
  candidate('kimi', 5, '清洗重复的计费事件', 'billing-jobs', { missingDir: true }),
  candidate('gemini', 6, 'Add nightly export to S3', 'billing-jobs', { missingDir: true }),
  candidate('qwen', 7, '整理本周产品周会纪要', null),
  candidate('deepseek', 8, 'Old session written by a newer DeepSeek Harness', null, { unsupportedVersion: '5' }),
];

const SCAN: ImportScanResult = {
  candidates: CANDIDATES,
  hiddenCounts: { cindy: 220, temp: 12, internal: 41, imported: 3 },
  sources: (['claude', 'codex', 'pi', 'opencode', 'gemini', 'cursor', 'qwen', 'kimi', 'deepseek'] as ImportSourceId[])
    .map((id) => ({ id, label: id, count: CANDIDATES.filter((c) => c.source === id).length })),
  sourceErrors: [{ id: 'factory', message: 'permission denied' }],
  scannedAt: NOW,
};

const RESULT: ImportJobView = {
  requestId: 'fixture-job', status: 'done', startedAt: NOW, finishedAt: NOW + 4000,
  items: [
    { key: 'codex:fixture-0', source: 'codex', title: CANDIDATES[0]!.title, status: 'ready', step: null, messagesWritten: 812, mode: 'native', harness: 'codex', issue: null, sessionId: 'imp-codex-0' },
    { key: 'cursor:fixture-3', source: 'cursor', title: CANDIDATES[3]!.title, status: 'ready', step: null, messagesWritten: 33, mode: 'handoff', harness: 'codex', issue: null, sessionId: 'imp-cursor-3' },
    { key: 'kimi:fixture-5', source: 'kimi', title: CANDIDATES[5]!.title, status: 'action', step: null, messagesWritten: 64, mode: 'handoff', harness: 'codex', issue: 'missing-dir', sessionId: 'imp-kimi-5' },
    { key: 'gemini:fixture-6', source: 'gemini', title: CANDIDATES[6]!.title, status: 'failed', step: null, messagesWritten: 0, mode: null, harness: null, issue: 'read-failed', sessionId: null },
  ],
};

const RUNNING: ImportJobView = {
  ...RESULT, status: 'running', finishedAt: null,
  items: RESULT.items.map((item, i) => i === 0 ? item
    : i === 1 ? { ...item, status: 'running', step: 'messages', messagesWritten: 133, sessionId: null }
      : { ...item, status: 'queued', messagesWritten: 0, sessionId: null }),
};

const engine = (id: string, name: string): PluginEngineView => ({
  key: `${id}:main`, providerId: `acp-plugin:${id}:main`, ghostId: id, harnessId: 'main', name,
  availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask',
});
const ENGINES = [engine('sample', 'Sample Engine'), engine('list-only', 'List-only Engine')];
const original = (index: number, title: string, project: string, extra: Partial<OriginalSession> = {}): OriginalSession => ({
  id: `original-${index}`, title, cwd: `/Users/alex/Projects/${project}`, updatedAt: NOW - index * DAY, taskId: null, copied: false, ...extra,
});
const ORIGINALS = [
  original(0, 'Fix the parser for nested lists', 'cindy'),
  original(1, '整理发布说明并核对改动范围，确认每一项都能在提交记录里找到出处', 'orbit-garden-site', { taskId: 'task-1' }),
  original(2, 'Clean up duplicated billing events', 'billing-jobs', { copied: true }),
];

(window as unknown as { __importResult: ImportJobView }).__importResult = RESULT;

mountPage({
  route: '/settings?tab=import',
  host: (ctx) => ({
    platform: 'darwin',
    maker: {
      listPluginEngines: async () => (ctx.case === 'originals' ? ENGINES : []),
      onPluginEnginesChanged: subscription('engines'),
    },
    localDb: { sessionImport: {
      scan: async () => (ctx.case === 'empty' ? { ...SCAN, candidates: [], sources: [], sourceErrors: [] } : SCAN),
      status: async () => (ctx.case === 'result' || ctx.case === 'running' ? RUNNING : null),
      onProgress: subscription('progress'),
      start: forbid('localDb.sessionImport.start'),
      cancel: forbid('localDb.sessionImport.cancel'),
      relocate: forbid('localDb.sessionImport.relocate'),
      listOriginal: async ({ providerId }: { providerId: string }) => ({
        listable: true, canContinue: providerId === ENGINES[0]!.providerId, truncated: false, issue: null, detail: null,
        sessions: providerId === ENGINES[0]!.providerId ? ORIGINALS : ORIGINALS.slice(0, 1),
      }),
      openOriginal: forbid('localDb.sessionImport.openOriginal'),
    } },
    showOpenDirectoryDialog: forbid('showOpenDirectoryDialog'),
  }),
  render: () => <div className="h-screen p-6"><SessionImportSection /></div>,
});
