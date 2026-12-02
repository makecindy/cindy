import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { forbid, mountPage } from '../../ui-page/harness';
import { RunHistoryPane } from '../../../src/renderer/features/scheduler/components/RunHistoryPane';

const time = Date.now() - 90_000;
const schedule: Schedule = {
  id: 'busy-once-fixture', name: '一次性自动化', prompt: '示例提示词',
  agentKind: 'codex', model: 'fixture-model', modelAgentKind: 'codex',
  manual: false, recurring: false, cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai',
  workspaceKind: 'dialogue', useWorktree: false, notify: { desktop: true, feishu: false },
  status: 'expired', kind: 'cron', source: 'user', jobType: 'prompt',
  targetSessionId: 'fixture-session', createdAt: time, updatedAt: time,
};
const runs: ScheduleRun[] = [{
  id: 'busy-run-fixture', scheduleId: schedule.id, status: 'failed', firedAt: time,
  finishedAt: time + 10,
  errorMsg: '[SESSION_BUSY_BEFORE_DISPATCH] Target session was busy. The prompt was not sent.',
}];
const fixtureWindow = window as unknown as { __busyHistoryRuns: ScheduleRun[]; __busyHistoryClicks: number };
fixtureWindow.__busyHistoryRuns = runs;
fixtureWindow.__busyHistoryClicks = 0;

void mountPage({
  route: '/cc-agent/scheduled',
  host: {
    localDb: { projectAliases: {
      list: async () => [], set: forbid('setProjectAlias'), delete: forbid('deleteProjectAlias'), onChanged: () => () => {},
    } },
  },
  render: () => <div className="flex h-screen flex-col">
    <RunHistoryPane schedule={schedule} onRunNow={() => { fixtureWindow.__busyHistoryClicks += 1; }}
      onEdit={() => {}} onTogglePause={() => {}} onDelete={() => {}} />
  </div>,
});
