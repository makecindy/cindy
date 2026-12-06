import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { useEffect, useState } from 'react';
import { ctx, forbid, mountPage } from '../../ui-page/harness';
import { WebhookSourceFields } from '../../../src/renderer/features/scheduler/components/WebhookSourceFields';
import { RunHistoryPane } from '../../../src/renderer/features/scheduler/components/RunHistoryPane';

const initial = ctx.case === 'initial';
const released = ctx.case === 'released';
const unsupported = ctx.case === 'unsupported';
const time = Date.now() - 60_000;
const schedule: Schedule = {
  id: 'fixture', name: 'GitHub 项目动态', prompt: '检查项目的新动态并总结。',
  agentKind: 'codex', manual: true, recurring: true, cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai',
  workspaceKind: 'dialogue', useWorktree: false, notify: { desktop: false, feishu: false },
  status: 'active', kind: 'cron', source: 'user', jobType: 'prompt', createdAt: time, updatedAt: time,
  webhookTrigger: { endpointId: 'fixture-route', events: ['issues.opened'], source: ctx.case.startsWith('app-')
    ? { preset: 'github-app', repositories: ['makecindy/cindy', 'example/project'] } : { preset: 'github' } },
};
const feishu = ctx.case === 'feishu-delivery';
let feishuAuthorized = false;
if (feishu) {
  schedule.name = '每周进度';
  schedule.webhookTrigger = undefined;
  schedule.targetSessionId = 'bound-task';
}
if (ctx.case === 'single-pr') {
  schedule.name = 'PR 合并后通知';
  schedule.webhookTrigger = undefined;
  schedule.prTrigger = { url: 'https://github.com/example/project/pull/42', change: 'merged' };
}
const runs: ScheduleRun[] = initial ? [] : [{
  id: 'run', scheduleId: schedule.id, status: 'success', firedAt: time, finishedAt: time + 4600,
  readAt: time + 5000, triggerSource: ctx.case === 'single-pr' ? 'pr-status' : 'webhook', resultText: '检查完成',
}];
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

function Detail() {
  const [editing, setEditing] = useState(false);
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    const revisit = () => setVisit((value) => value + 1);
    window.addEventListener('webhook-fixture-revisit', revisit);
    return () => window.removeEventListener('webhook-fixture-revisit', revisit);
  }, []);
  return <div className="flex h-screen flex-col">
    <RunHistoryPane key={visit} schedule={schedule} onRunNow={() => {}} onEdit={() => setEditing(true)} connectionSetupVisible={!editing} onTogglePause={() => {}} onDelete={() => {}} />
    {editing && <AppSource />}
  </div>;
}

mountPage({
  route: '/cc-agent/scheduled',
  host: {
    // 运行卡片会读项目别名；没有别名时按未命名显示，不收任何写入。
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
