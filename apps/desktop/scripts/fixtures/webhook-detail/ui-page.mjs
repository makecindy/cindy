export default {
  name: 'webhook-detail', entry: './detail-fixture.tsx', viewport: { width: 780, height: 620 },
  real: 'TaskListPane, RunHistoryPane, WebhookTriggerPanel, RunHistoryCard, account manager, buttons, translations and theme',
  notCovered: 'Fixture account/status/run data. No real authentication, receiving, model execution or server mutations.',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useOptionalDataOwnerGeneration = () => 0;',
    'src/renderer/hooks/useCCSessions': 'export const useCCSessions = () => ({ sessions: [] });',
    'src/renderer/features/scheduler/hooks/useSessionReferences': 'export const useSessionReferences = () => new Map();',
    'src/renderer/features/scheduler/hooks/useRuns': 'export const useRuns = id => ({ runs: window.__webhookFixtureRuns, runsItemKey: `local:${id}`, hasLoaded: true, error: null });',
    'src/renderer/lib/sessionAttentionStore': 'export const clearSessionAttentionMany = () => {};',
    'src/renderer/lib/sessionService': 'export const resolveReferences = async () => [];',
    'src/renderer/lib/errorDiagnosisPrompt': { partial: 'export const buildErrorDiagnosisPrompt = () => ""; export const prefillErrorDiagnosisDraft = () => {};' },
  },
  cases: {
    'cron-full': { about: '完整工作日列表显示本地化摘要', data: { cronExpr: '0 9 * * 1,2,3,4,5', weekdays: true } },
    'cron-range': { about: '工作日范围显示相同的本地化摘要', data: { cronExpr: '0 9 * * 1-5', weekdays: true } },
    'cron-partial': { about: '部分工作日保留原 Cron', data: { cronExpr: '0 9 * * 1,3,5' } },
    'expired-order': { about: '全部列表的同组已到期项排在近期暂停和活跃项之后', viewport: { width: 960, height: 640 }, data: {} },
    expired: { about: '已到期的一次性自动化显示保留期限与未读失败保护', data: {} },
    'feishu-delivery': { about: '官方飞书旧计划只在详情显示一个具名确认按钮', data: {} },
    'notification-failure': { about: '执行成功的运行记录保留成功状态，单独显示飞书通知失败原因', data: {} },
    'single-pr': { about: '特定 PR 的合并触发条件与运行记录', data: {} },
    'pr-polling': { about: '未配置脚本时，连续两次 PR 定时检查只显示跳过状态', data: {} },
    'app-editing': { about: '编辑时背景详情停止账号读取：返回窗口仅一次读取', data: {} },
    'app-source': { about: 'GitHub App 仓库和事件选择：无需独立地址或密钥', data: {} },
    'app-connected': { about: 'GitHub App 已连接的自动任务', data: {} },
    'app-unauthorized': { about: '账号已连接但仓库未授权：展示缺少权限及授权入口', data: {} },
    'app-disconnected': { about: 'GitHub App 尚未连接的操作提示', data: {} },
    default: { about: '已收到事件：默认简洁摘要，最近运行在首屏', data: {} },
    initial: { about: '首次缺少密钥：自动展开必要配置', data: {} },
    released: { about: '已释放：状态和重新连接始终可见', data: {} },
    offline: { about: '连接中断：异常提示不会藏进设置', data: {} },
    unsupported: { about: '发送方格式不支持：说清是版本不认这个格式，不是暂时不可用', data: {} },
  },
  async ready(page) {
    await page.locator('[role="status"], textarea, h2').first().waitFor();
  },
  async check(page, ui) {
    if (ui.data.cronExpr) {
      const summary = ui.data.weekdays
        ? await ui.t('scheduler.presentation.summary.weekdays', { time: '09:00' })
        : ui.data.cronExpr;
      const metadata = page.locator('header p[title]');
      await metadata.waitFor();
      const text = await metadata.innerText();
      const title = await metadata.getAttribute('title');
      if (!text.startsWith(`${summary} · `) || !title?.startsWith(`${summary} · `)) {
        throw new Error(`Expected run history summary "${summary}", got text "${text}" and title "${title}"`);
      }
      return;
    }
    if (ui.case === 'expired-order') {
      const rows = page.locator('aside [data-schedule-key]');
      await rows.nth(2).waitFor();
      await page.getByRole('tab', { name: await ui.t('scheduler.list.status.active'), exact: true }).click();
      await rows.nth(1).waitFor({ state: 'detached' });
      await page.getByRole('tab', { name: await ui.t('scheduler.list.status.all'), exact: true }).click();
      await rows.nth(2).waitFor();
      await ui.capture('dialogue-order');
      const keys = await rows.evaluateAll(nodes => nodes.map(node => node.dataset.scheduleKey));
      if (ui.role === 'after' && keys.join(',') !== 'local:paused,local:active,local:expired')
        throw new Error(`Unexpected dialogue order: ${keys.join(',')}`);
      return;
    }
    if (ui.case === 'expired') {
      await page.locator('aside').getByText(await ui.t('scheduler.deadline.expired'), { exact: false }).waitFor();
      await page.getByText(await ui.t('scheduler.deadline.retention'), { exact: true }).waitFor();
      return;
    }
    if (ui.case === 'notification-failure') {
      const card = page.locator('[data-run-id="run"]');
      await card.getByText(await ui.t('scheduler.runs.status.success'), { exact: true }).waitFor();
      if (ui.role !== 'before') {
        await card.getByText('飞书通知没有发出。机器人未连接。', { exact: true }).waitFor();
        if ((await card.innerText()).includes('检查完成')) throw new Error('Unexpected task output in the run card');
      }
      return;
    }
    if (ui.case === 'feishu-delivery') {
      const confirm = page.getByRole('button', { name: /测试项目群/ });
      await confirm.first().waitFor();
      if (await confirm.count() !== 1) throw new Error('Expected one confirmation button in the plan header');
      await page.keyboard.press('Tab');
      await confirm.focus();
      const ring = await confirm.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).boxShadow !== 'none');
      if (!ring) throw new Error('Missing keyboard focus ring');
      return;
    }
    if (ui.case === 'pr-polling') {
      const bars = page.getByRole('group', { name: await ui.t('scheduler.runs.sparkbarAria') }).getByRole('button');
      await bars.nth(1).waitFor();
      if (ui.role !== 'before' && await bars.evaluateAll(nodes =>
        nodes.some(node => getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)')
      )) throw new Error('Skipped runs must have a visible background');
      const group = page.getByRole('button').filter({ hasText: await ui.t('scheduler.runs.expandSkippedGroup') });
      await group.waitFor();
      const summary = await group.innerText();
      await group.click();
      const skipped = page.getByText(await ui.t('scheduler.runs.status.skipped'), { exact: true });
      await skipped.nth(1).waitFor();
      await ui.capture('poll-history');
      if (ui.role !== 'before') {
        if (/条件不满足|條件不符/.test(summary)) throw new Error('Group assumes a script condition');
        const reason = await ui.t('scheduler.runs.preRun.status.skipped');
        if (await page.getByText(reason, { exact: false }).count()) throw new Error('Unexpected script decision');
      }
      return;
    }
    if (ui.case === 'single-pr') {
      await page.getByText(/example\/project#42/).first().waitFor();
      await page.getByRole('button', { name: await ui.t('scheduler.editor.webhook.authorizeRepositories') }).waitFor();
      return;
    }
    if (ui.case === 'app-editing') {
      await page.getByRole('button', { name: await ui.t('scheduler.editor.webhook.authorizeRepositories'), exact: true }).waitFor();
      await page.getByRole('button', { name: await ui.t('scheduler.button.edit'), exact: true }).click();
      await page.getByRole('textbox', { name: await ui.t('scheduler.editor.webhook.repositoriesLabel'), exact: true }).waitFor();
      await page.waitForFunction(() => window.__githubAccountReads === 2);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForFunction(() => window.__githubAccountReads === 3);
      if (await page.getByRole('button', { name: await ui.t('scheduler.editor.webhook.authorizeRepositories'), exact: true }).count() !== 1) throw new Error('Only the editor may show account controls');
      await ui.capture('editor-owns-connection');
      return;
    }
    if (ui.case === 'app-source') {
      const repositories = page.getByRole('textbox', { name: await ui.t('scheduler.editor.webhook.repositoriesLabel'), exact: true });
      await repositories.fill('https://github.com/example/project');
      await page.getByText(await ui.t('scheduler.editor.webhook.repositoriesInvalid'), { exact: true }).waitFor();
      await ui.capture('invalid-repository');
      await repositories.fill('makecindy/cindy\nexample/project');
      await page.getByText(await ui.t('scheduler.editor.webhook.repositoriesInvalid'), { exact: true }).waitFor({ state: 'detached' });
      await ui.capture('repositories-and-events');
      await page.getByRole('radio', { name: await ui.t('scheduler.editor.webhook.manualConnection'), exact: true }).check();
      await page.getByText(await ui.t('scheduler.editor.webhook.manualSetupHint'), { exact: true }).waitFor();
      if (await repositories.count()) throw new Error('Manual Webhook must not ask for App repositories');
      await ui.capture('manual-connection');
      await page.getByRole('radio', { name: await ui.t('scheduler.editor.webhook.cindyConnection'), exact: true }).check();
      if (await repositories.inputValue() !== 'makecindy/cindy\nexample/project') throw new Error('Switching connection methods lost repository input');
      return;
    }
    if (ui.case === 'app-unauthorized') {
      await page.getByRole('button', { name: await ui.t('scheduler.editor.webhook.authorizeRepositories'), exact: true }).waitFor();
      await page.getByText(await ui.t('ccAgent.gitContext.pr.setup.app.missing', { repositories: 'example/project' }), { exact: true }).waitFor();
    }
    if (ui.case.startsWith('app-')) {
      await page.getByText(await ui.t('scheduler.editor.webhook.cindyConnectionTitle'), { exact: true }).waitFor();
      if (await page.getByText('https://webhook.example.test/hooks/fixture', { exact: true }).count()) throw new Error('Managed App must not show a task Webhook URL');
      return;
    }
    const toggle = page.getByRole('button', { name: await ui.t('scheduler.webhook.manageConnection'), exact: true });
    if (ui.case === 'initial') {
      if (await toggle.getAttribute('aria-expanded') !== 'true') throw new Error('First setup should open once');
      await toggle.click();
      await page.evaluate(() => window.dispatchEvent(new Event('webhook-fixture-revisit')));
      await page.getByRole('status').first().waitFor();
      if (await toggle.getAttribute('aria-expanded') !== 'false') throw new Error('Revisited setup must stay collapsed even without a secret');
      await toggle.click();
      await page.getByText('https://webhook.example.test/hooks/fixture', { exact: true }).waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('webhook-fixture-revisit')));
      await page.getByRole('status').first().waitFor();
      if (await toggle.getAttribute('aria-expanded') !== 'false') throw new Error('Leaving settings open must not persist the expanded state');
      await ui.capture('revisited-setup');
      return;
    }
    if (ui.case === 'unsupported') {
      await page.getByText(await ui.t('scheduler.webhook.unsupportedFormat'), { exact: true }).waitFor();
      await ui.capture('unsupported-format');
      return;
    }
    if (ui.case !== 'default') return;
    if (await toggle.getAttribute('aria-expanded') !== 'false') throw new Error('Saved connection should start collapsed');
    const runs = page.getByText(await ui.t('scheduler.detail.recentRuns', { count: 1 }), { exact: true });
    const bounds = await runs.boundingBox();
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    if (!bounds || bounds.y + bounds.height > viewportHeight) throw new Error('Recent runs must be visible without scrolling');
    await toggle.click();
    await page.getByRole('button', { name: await ui.t('scheduler.webhook.account.manage'), exact: true }).waitFor();
    await ui.capture('connection-settings');
    await toggle.click();
    await page.getByText('https://webhook.example.test/hooks/fixture', { exact: true }).waitFor({ state: 'detached' });
  },
};
