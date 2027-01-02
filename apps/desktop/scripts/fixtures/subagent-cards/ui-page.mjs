import assert from 'node:assert/strict';

export default {
  name: 'subagent-cards',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 740 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream, messageWorkGroups (persistent subagent surfacing and threshold-3 batching), AgentTaskCard (running / completed / failed states and expandable ACP transcript), and SubagentBatchCard (collapsed summary with surfaced failed cards and full expansion)',
  notCovered: 'Live AGY / ACP subprocess transport, right-sidebar Subagents tab drawer navigation, and mobile native layout',
  cases: {
    default: {
      about: 'Up to 3 subagents stay surfaced outside the work group with elevated completed-card prominence',
    },
    'batch-collapsed': {
      about: 'More than 3 consecutive terminal subagents collapse into SubagentBatchCard while surfacing failed cards directly below',
      viewport: { width: 760, height: 640 },
    },
    'batch-expanded': {
      about: 'Clicking the batch summary card expands all completed and failed subagent cards inline',
      viewport: { width: 760, height: 780 },
    },
  },
  async check(page, ui) {
    if (ui.case === 'default') {
      await page.getByText('排查 ACP 工具映射').waitFor({ state: 'visible' });
      await page.getByText('校验本地持久化与断线重连').waitFor({ state: 'visible' });
      await page.getByText('拉取远端日志上下文').waitFor({ state: 'visible' });
      const summaryPreviews = page.locator('[data-agent-task-summary-preview="true"]');
      assert.equal(await summaryPreviews.count(), 2, 'completed and failed cards render inline summary preview');
      const inspectPills = page.locator('[data-agent-task-inspect-label="true"]');
      assert.ok((await inspectPills.count()) >= 3, 'all 3 surfaced cards expose the inspect pill');
      await ui.capture('flat-3-states');
      return;
    }

    const batchToggle = page.locator('[data-render-item-key^="subagent-batch-"] button[aria-expanded]').first();
    await batchToggle.waitFor({ state: 'visible' });
    assert.equal(await batchToggle.getAttribute('aria-expanded'), 'false', 'batch card starts collapsed');

    const surfacedFailure = page.getByText('HTTP 403: 远端区域策略拦截，已降级为本地回放验证。');
    await surfacedFailure.waitFor({ state: 'visible' });
    if (ui.case === 'batch-collapsed') {
      await ui.capture('collapsed-with-failure');
      return;
    }

    await batchToggle.click();
    assert.equal(await batchToggle.getAttribute('aria-expanded'), 'true', 'batch card expands on click');
    const expandedCard = page.getByText('ACP 协议桥接与子调用转录全部通过。');
    await expandedCard.waitFor({ state: 'visible' });
    await ui.capture('expanded-all');
  },
};
