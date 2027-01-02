import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { useEffect, useState } from 'react';
import { ctx, forbid, mountPage } from '../../ui-page/harness';
import { WebhookSourceFields } from '../../../src/renderer/features/scheduler/components/WebhookSourceFields';
import { TaskListCell } from '../../../src/renderer/features/scheduler/components/TaskListCell';
import { TaskListPane } from '../../../src/renderer/features/scheduler/components/TaskListPane';
import type { StatusFilter } from '../../../src/renderer/features/scheduler/lib/statusFilter';
import { scheduleItemKey } from '../../../src/renderer/features/scheduler/lib/schedulerTransport';
import { RunHistoryPane } from '../../../src/renderer/features/scheduler/components/RunHistoryPane';

const initial = ctx.case === 'initial';
const released = ctx.case === 'released';
const unsupported = ctx.case === 'unsupported';
const cronExpr = typeof ctx.data.cronExpr === 'string' ? ctx.data.cronExpr : undefined;
const time = Date.now() - 60_000;
const schedule: Schedule = {
  id: 'fixture', name: 'GitHub 项目动态', prompt: '检查项目的新动态并总结。',
  agentKind: 'codex', manual: true, recurring: true, cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai',
  workspaceKind: 'dialogue', useWorktree: false, notify: { desktop: false, feishu: false },
  status: 'active', kind: 'cron', source: 'user', jobType: 'prompt', createdAt: time, updatedAt: time,
  webhookTrigger: { endpointId: 'fixture-route', events: ['issues.opened'], source: ctx.case.startsWith('app-')
    ? { preset: 'github-app', repositories: ['makecindy/cindy', 'example/project'] } : { preset: 'github' } },
};
if (cronExpr) {
  schedule.manual = false;
  schedule.cronExpr = cronExpr;
  schedule.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  schedule.status = 'paused';
  schedule.webhookTrigger = undefined;
}
if (ctx.case === 'expired' || ctx.case === 'expired-order') {
  schedule.status = 'expired';
  schedule.name = '检查本次构建';
  schedule.prompt = '检查本次构建的结果。';
  schedule.webhookTrigger = undefined;
  schedule.recurring = false;
  schedule.manual = false;
  schedule.lastFiredAt = time;
  schedule.lastFinishedAt = time + 4600;
}
const feishu = ctx.case === 'feishu-delivery';
let feishuAuthorized = false;
if (feishu) {
  schedule.name = '每周进度';
  schedule.webhookTrigger = undefined;
  schedule.targetSessionId = 'bound-task';
}
const polling = ctx.case === 'pr-polling';
if (ctx.case === 'single-pr' || polling) {
  schedule.name = 'PR 合并后通知';
  schedule.webhookTrigger = undefined;
  schedule.prTrigger = { url: 'https://github.com/example/project/pull/42', change: 'merged' };
}
const runs: ScheduleRun[] = initial || polling || Boolean(cronExpr) ? [] : [{
  id: 'run', scheduleId: schedule.id, status: 'success', firedAt: time, finishedAt: time + 4600,
  readAt: time + 5000, triggerSource: ctx.case === 'single-pr' ? 'pr-status' : 'webhook', resultText: '检查完成',
}];
if (schedule.status === 'expired') runs[0].triggerSource = 'timer';
if (ctx.case === 'notification-failure') {
  schedule.webhookTrigger = undefined;
  schedule.notify.feishu = true;
  runs[0].triggerSource = 'timer';
  runs[0].resultText = '飞书通知没有发出。机器人未连接。\n\n检查完成';
}
if (polling) {
  for (const firedAt of [time, time - 60_000]) {
    runs.push({
      id: String(firedAt), scheduleId: schedule.id, status: 'skipped', triggerSource: 'pr-check',
      firedAt, finishedAt: firedAt + 120, readAt: firedAt + 200,
      preRunHookResult: {
        status: 'skipped', decision: 'skip', checkSource: 'pr-status', checkSucceeded: true,
        durationMs: 120, exitCode: null, stdout: '', stderr: '',
        stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
      },
    });
  }
}
if (feishu) Object.assign(runs[0], { feishuNeedsConfirmation: true, triggerSource: 'timer',
  resultText: '文字没有发到飞书。尚未授权，请在计划详情确认。' });
Object.assign(window, { __webhookFixtureRuns: runs });

function AppSource() {
  const [preset, setPreset] = useState('github-app');
  const [repositories, setRepositories] = useState('makecindy/cindy');
  const [events, setEvents] = useState('issue_comment.created');
  return <div className="p-4"><WebhookSourceFields preset={preset} repositories={repositories} onRepositoriesChange={setRepositories}
    events={events} onEventsChange={setEvents} signed formatText="" onPresetChange={setPreset}
    onSignedChange={() => {}} onFormatChange={() => {}} /></div>;
}

function ExpiredScheduleList() {
  const [filter, setFilter] = useState<StatusFilter>('all');
  const items = (['active', 'paused', 'expired'] as const).map((status, index) => ({
    key: scheduleItemKey(null, status), deviceId: null, deviceName: null, deviceOnline: true,
    schedule: {
      ...schedule, id: status, status, name: ['检查每日构建', '整理每周报告', schedule.name][index],
      lastFiredAt: time - (2 - index) * 60_000, recurring: status !== 'expired',
    },
  }));
  return <TaskListPane items={items.filter(item => filter === 'all' || item.schedule.status === filter)}
    statusFilter={filter} onStatusFilterChange={setFilter} selectedKey={items[2].key} onSelect={() => {}}
    searchQuery="" onSearchQueryChange={() => {}} unreadRunCounts={new Map()} runtimeSnapshotsByDevice={new Map()}
    onTogglePause={() => {}} onDelete={() => {}} onOpenProjectConfig={() => {}} onReloadProject={() => {}}
    onCreateProjectSchedule={() => {}} width={300} onResizeStart={() => {}} onResizeReset={() => {}} />;
}

function Detail() {
  const [editing, setEditing] = useState(false);
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    const revisit = () => setVisit((value) => value + 1);
    window.addEventListener('webhook-fixture-revisit', revisit);
    return () => window.removeEventListener('webhook-fixture-revisit', revisit);
  }, []);
  if (schedule.status === 'expired') return <div className="flex h-screen">
    {ctx.case === 'expired-order' ? <ExpiredScheduleList /> :
      <aside className="w-56 p-2"><TaskListCell schedule={schedule} selected onSelect={() => {}} /></aside>}
    <RunHistoryPane schedule={schedule} onRunNow={() => {}} onEdit={() => {}} onTogglePause={() => {}} onDelete={() => {}} />
  </div>;
  return <div className="flex h-screen flex-col">
    <RunHistoryPane key={visit} schedule={schedule} onRunNow={() => {}} onEdit={() => setEditing(true)} connectionSetupVisible={!editing} onTogglePause={() => {}} onDelete={() => {}} />
    {editing && <AppSource />}
  </div>;
}

mountPage({
  route: '/cc-agent/scheduled',
  host: {
    localDb: { projectAliases: {
      list: async () => [],
      set: forbid('setProjectAlias'),
      delete: forbid('deleteProjectAlias'),
      onChanged: () => () => {},
    } },
    gitContext: {
      githubAppStatus: async () => {
        Object.assign(window, { __githubAccountReads: ((window as unknown as { __githubAccountReads?: number }).__githubAccountReads ?? 0) + 1 });
        return { available: true, login: ctx.case === 'app-disconnected' ? null : 'example-user', repositories: ['makecindy/cindy'], unavailable: ['app-unauthorized', 'app-editing'].includes(ctx.case) ? ['example/project'] : [] };
      },
      connectGithubApp: forbid('connectGithubApp'), installGithubApp: forbid('installGithubApp'),
    },
    maker: { schedule: {
      webhookReceiver: async () => 'cloud',
      webhookStatus: async () => ({ receiver: 'cloud', connected: ctx.case !== 'offline' && ctx.case !== 'app-disconnected' && ctx.case !== 'app-unauthorized' && ctx.case !== 'app-editing',
        url: released ? undefined : 'https://webhook.example.test/hooks/fixture',
        hasSecret: !initial, lastReceivedAt: initial ? undefined : time, ignored: 0,
        problem: released ? 'released' : unsupported ? 'unsupported' : undefined,
      }),
      feishuDelivery: async (_id: string, token?: string) => {
        if (!feishu) return null;
        if (token === 'confirm') feishuAuthorized = true;
        return { state: feishuAuthorized ? 'authorized' : 'confirm', name: '测试项目群', token: 'confirm' };
      },
      groupDelivery: async () => null,
      webhookAccount: async () => ({ used: released ? 1 : 2, limit: 10, endpoints: [] }),
      setWebhookSecret: forbid('setWebhookSecret'),
      rotateWebhookUrl: forbid('rotateWebhookUrl'),
      restoreWebhookEndpoint: forbid('restoreWebhookEndpoint'),
    } },
  },
  render: () => ctx.case === 'app-source' ? <AppSource /> : <Detail />,
});
