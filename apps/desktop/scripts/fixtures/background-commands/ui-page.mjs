import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';

const UNIT_OUTPUT = [
  ' RUN  v3.2.7 /Users/bobo/cindy/apps/desktop',
  '',
  ' ✓ src/renderer/__tests__/backgroundTaskStop.test.ts (6 tests) 41ms',
  ' ✓ src/main/background-task-output/__tests__/reader.test.ts (12 tests) 58ms',
  ' × src/renderer/__tests__/runningStatusBarSuppression.test.tsx (21 tests | 1 failed) 312ms',
  '   × hides the breathing when only services remain',
  ' ✓ src/renderer/__tests__/useBackgroundBashTasks.test.ts (3 tests) 18ms',
  ' ✓ src/renderer/__tests__/makerChatStoreBackgroundTaskReconcile.test.ts (18 tests) 207ms',
  ' ✓ src/main/remote-agent/__tests__/backgroundJobWakeup.test.ts (27 tests) 145ms',
  ' ✓ src/main/maker-host/__tests__/claudeSessionBackgroundActivity.test.ts (16 tests) 121ms',
  ' ✓ src/main/__tests__/worktreeRestore.test.ts (9 tests) 402ms',
  ' ✓ src/renderer/components/chat/__tests__/AgentTaskCard.test.tsx (33 tests) 512ms',
  ' ✓ src/main/__tests__/worktreeManagerRemove.test.ts (12 tests) 377ms',
  ' ❯ src/main/__tests__/worktreeManagerCreate.test.ts 18/36',
  '',
].join('\n');
const BUILD_OUTPUT = [
  '  • electron-builder  version=26.0.12 os=25.2.0',
  '  • packaging       platform=darwin arch=arm64 appOutDir=release/mac-arm64',
  '  • signing         file=release/mac-arm64/Cindy.app',
  '  • notarizing      file=release/mac-arm64/Cindy.app',
  '',
].join('\n');
const SITE_OUTPUT = [
  '> cindy-site@0.0.0 dev /Users/bobo/cindy-site',
  '> vite',
  '',
  '  VITE v6.3.5  ready in 412 ms',
  '',
  '  ➜  Local:   http://localhost:5173/',
  '  ➜  Network: use --host to expose',
  '14:21:07 [vite] page reload src/pages/pricing.astro',
  '14:23:40 [vite] hmr update /src/components/PlanCard.tsx',
  '',
].join('\n');
const E2E_OUTPUT = [
  'Running 8 tests using 2 workers',
  '',
  '  ✓  1 launch.spec.ts:12:3 › cold start shows the main window (4.1s)',
  '  ✓  2 launch.spec.ts:28:3 › new task sends a message (6.8s)',
  '  ✘  4 composer.spec.ts:41:5 › background command status opens (30.0s)',
  '  ✓  5 settings.spec.ts:7:3 › opens settings (1.9s)',
  '',
  '  1) composer.spec.ts:41:5 › background command status opens',
  '',
  '    Error: Timed out 30000ms waiting for expect(locator).toBeVisible()',
  "    Locator: getByRole('dialog')",
  '',
  '  1 failed',
  '  7 passed (1.4m)',
  '',
].join('\n');

const ok = (text, ageMs, size = text.length, truncated = false) => ({ ok: true, text, size, ageMs, truncated });
const bash = (taskId, toolUseId, title, patch = {}) => ({
  provider: 'claude-code',
  taskId,
  parentToolUseId: toolUseId,
  status: 'running',
  taskType: 'local_bash',
  title,
  ...patch,
});
const calls = {
  'tu-unit': { command: 'pnpm --filter desktop test:unit -- --reporter=dot', startedAgoMs: 192_000 },
  'tu-build': { command: 'pnpm --filter desktop build:mac --arm64', startedAgoMs: 580_000 },
  'tu-site': { command: 'pnpm --filter cindy-site dev', startedAgoMs: 1_080_000 },
  'tu-e2e': { command: 'pnpm --filter desktop test:e2e:smoke', startedAgoMs: 900_000 },
};
const unitTask = { taskId: 'unit', title: 'Run desktop unit tests', toolUseId: 'tu-unit' };
const buildTask = { taskId: 'build', title: 'Build the macOS package', toolUseId: 'tu-build' };
const siteTask = { taskId: 'site', title: 'Start the site preview', toolUseId: 'tu-site', service: true };
const updates = {
  unit: bash('unit', 'tu-unit', unitTask.title),
  build: bash('build', 'tu-build', buildTask.title),
  site: bash('site', 'tu-site', siteTask.title, { backgroundCommandKind: 'service' }),
};
const outputs = {
  unit: ok(UNIT_OUTPUT, 2_000, 1_258_291, true),
  build: ok(BUILD_OUTPUT, 6 * 60_000),
  site: ok(SITE_OUTPUT, 60_000),
};
const detailItem = (update, patch = {}) => ({
  key: update.taskId,
  taskId: update.taskId,
  kind: 'bash',
  title: update.title,
  status: update.status,
  provider: 'claude-code',
  toolUseId: update.parentToolUseId,
  toolCallClientId: `c-${update.parentToolUseId}`,
  orderIndex: 0,
  update,
  ...patch,
});
const failedE2e = bash('e2e', 'tu-e2e', 'Run the e2e smoke tests', {
  status: 'failed',
  summary: 'Background command "Run the e2e smoke tests" failed with exit code 1',
  outputFile: '/tmp/claude-501/tasks/e2e.output',
});

/** Background commands: the status text opens a popover; the tasks panel shows one command in detail. */
export default {
  name: 'background-commands',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 640 },
  real: 'BackgroundCommandsPopover, BashCommandDetail, BackgroundCommandParts, backgroundCommands helpers, output tail polling, Popover, Button, Tip, themes and translations',
  notCovered:
    'The status bar around the trigger and the tasks list around the detail are layout stand-ins; the chat store, output reads, stopping and opening the panel or sidebar browser are scenario stubs.',
  stubs: {
    'src/renderer/lib/makerTransport': `export const isRemoteSessionSticky = () => Boolean(${data}.remote);
export const readBackgroundTaskOutputTailFor = async (_sessionId, taskId) =>
  (${data}.outputs ?? {})[taskId] ?? { ok: false, reason: 'unavailable' };`,
    'src/renderer/hooks/useSessionTaskInputs': `let __inputs;
export const useSessionTaskInputs = () => (__inputs ??= {
  messages: Object.entries(${data}.calls ?? {}).map(([toolUseId, call]) => ({
    clientId: 'c-' + toolUseId, role: 'tool_use', content: '', toolUseId, toolName: 'Bash',
    toolInput: { command: call.command, run_in_background: true },
    createdAt: new Date(Date.now() - call.startedAgoMs).toISOString(),
  })),
  taskUpdates: new Map(Object.entries(${data}.updates ?? {})),
  isStreaming: false,
});`,
    'src/renderer/lib/backgroundTaskStop':
      'export const canManageBackgroundTasks = () => true;\nexport const stopBackgroundTask = async () => {};',
    'src/renderer/lib/backgroundTaskStopFailure': 'export const reportBackgroundTaskStopFailure = () => {};',
    'src/renderer/features/right-sidebar/lib/openBackgroundTasksTab':
      'export const openBackgroundTasksTab = async () => {};',
    'src/renderer/features/right-sidebar/lib/openInSidebarBrowser':
      'export const openUrlInSidebarBrowser = async () => {};',
    'src/renderer/lib/sidebarWindow': 'export const isSidebarWindow = () => false;',
  },
  cases: {
    default: {
      about: 'One command: the popover opens expanded with the full command and its recent output',
      data: { tasks: [unitTask], calls, updates: { unit: updates.unit }, outputs },
    },
    several: {
      about: 'Two work commands and a service: grouped, a quiet build flagged, the preview address offered',
      data: { tasks: [unitTask, buildTask, siteTask], calls, updates, outputs },
    },
    'service-only': {
      about: 'Only a service is left: the status text is static and the popover suggests stopping it',
      data: { tasks: [siteTask], calls, updates: { site: updates.site }, outputs },
    },
    'detail-running': {
      about: 'Tasks panel detail of a running command: status, facts, command and live output',
      data: { view: 'detail', calls, item: detailItem(updates.unit), outputs },
    },
    'detail-failed': {
      about: 'A failed command keeps its exit code and final output',
      data: { view: 'detail', calls, item: detailItem(failedE2e), endedAgoMs: 650_000, outputs: { e2e: ok(E2E_OUTPUT, 650_000, 217_088, true) } },
    },
    'detail-service': {
      about: 'A running service shows the address found in its output',
      data: { view: 'detail', calls, item: detailItem(updates.site), outputs },
    },
    'detail-remote-service': {
      about: 'A service on another computer: its address is shown but cannot be opened here',
      data: { view: 'detail', remote: true, deviceName: 'bobo-workbook', calls, item: detailItem(updates.site), outputs },
    },
    'detail-remote': {
      about: 'A command on another computer whose output cannot be read here',
      data: { view: 'detail', remote: true, deviceName: 'bobo-workbook', calls, item: detailItem(updates.unit), outputs: {} },
    },
  },
  async check(page, ui) {
    if (ui.data.view === 'detail') {
      const detail = page.locator('[data-bash-command-detail]');
      await detail.waitFor();
      if (ui.case === 'detail-failed') {
        await detail.getByText(await ui.t('rightSidebar.backgroundTasks.exitCode', { code: 1 })).waitFor();
        await detail.getByText('1 failed', { exact: false }).waitFor();
        assert.equal(
          await detail.getByRole('button', { name: await ui.t('rightSidebar.backgroundTasks.stop') }).count(),
          0,
          'an ended command has no stop button',
        );
      } else if (ui.case === 'detail-service') {
        // The address card and the output both show it.
        await detail.getByRole('button', { name: await ui.t('rightSidebar.backgroundTasks.openInSidebar') }).waitFor();
        await detail.getByText('http://localhost:5173/').first().waitFor();
      } else if (ui.case === 'detail-remote-service') {
        await detail.getByText(await ui.t('chat.backgroundCommands.serviceOnOtherComputer')).waitFor();
        assert.equal(
          await detail.getByRole('button', { name: await ui.t('rightSidebar.backgroundTasks.openInSidebar') }).count(),
          0,
          'an address on another computer has no open action',
        );
      } else if (ui.case === 'detail-remote') {
        await detail.getByText(await ui.t('rightSidebar.backgroundTasks.outputUnavailableTitle')).waitFor();
        await detail.getByText(await ui.t('rightSidebar.backgroundTasks.runsOn', { name: 'bobo-workbook' })).waitFor();
      } else {
        await detail.getByText('❯ src/main/__tests__/worktreeManagerCreate.test.ts 18/36', { exact: false }).waitFor();
        // The output follows the newest line.
        const atBottom = await page.locator('[data-background-command-full-output]').evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight <= 24,
        );
        assert.ok(atBottom, 'output follows the newest line');
      }
      return;
    }
    const trigger = page.getByRole('button', { name: await ui.t('chat.backgroundCommands.viewTooltip') });
    await trigger.click();
    const popover = page.locator('[data-background-commands-popover]');
    await popover.waitFor();
    const box = await popover.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= ui.viewport.width && box.y >= 0, 'popover stays inside the window');
    if (ui.case === 'default') {
      await popover.getByText('pnpm --filter desktop test:unit -- --reporter=dot').waitFor();
      await popover.getByText('❯ src/main/__tests__/worktreeManagerCreate.test.ts 18/36').waitFor();
    } else if (ui.case === 'several') {
      // 「长驻服务」is both the group header and the service row's kind label.
      await popover.getByText(await ui.t('chat.backgroundCommands.groupService')).first().waitFor();
      await popover.getByText('localhost:5173').waitFor();
      await popover.getByText('• notarizing      file=release/mac-arm64/Cindy.app').waitFor();
      // Rows stay collapsed with several commands: the full command appears only when expanded.
      assert.equal(await popover.getByText('pnpm --filter desktop build:mac --arm64').count(), 0);
    } else {
      await popover.getByText(await ui.t('chat.backgroundCommands.footerService')).waitFor();
    }
    await ui.capture('popover');
  },
};
