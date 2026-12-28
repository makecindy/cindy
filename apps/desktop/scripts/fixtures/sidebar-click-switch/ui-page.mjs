import assert from 'node:assert/strict';

export default {
  name: 'sidebar-click-switch',
  entry: './fixture.tsx',
  viewport: { width: 1200, height: 760 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/hooks/useProviders': `const providers = [{ id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, agents: ['claude-code'], auth: { method: 'apiKey' }, routing: { 'claude-code': { upstream: 'https://example.test', authStrategy: 'api-key' } }, models: { 'claude-code': [{ id: 'fixture-claude', name: 'Fixture Claude', contextWindow: 200000, efforts: [], defaultEffort: null }] } }]; export const useProviders = () => ({ providers, loading: false });`,
    'src/renderer/hooks/useDeviceProviders': {
      partial: `export const useDeviceProviders = () => ({ providers: [], loading: false, unsupported: false });`,
    },
    'src/renderer/hooks/useConnectedSource': `export const useConnectedSource = () => ({ hasConnectedSource: true, loading: false });`,
    'src/renderer/hooks/useAvailableAgents': {
      partial: `export const useAvailableAgents = () => ({ agents: [], loading: false });`,
    },
    'src/renderer/hooks/useAgentCapabilities': {
      partial: `export const useAgentCapabilities = () => ({ capabilities: { planMode: { supported: true } }, loading: false });`,
    },
    'src/renderer/components/new-chat/ExtraDirsButton': `export const ExtraDirsButton = () => null;`,
    'src/renderer/components/new-chat/PermissionSelector': `export const PermissionSelector = () => null;`,
    'src/renderer/components/new-chat/NewGoalDialog': `export const NewGoalDialog = () => null;`,
    'src/renderer/components/new-chat/AtMentionPanel': `export const AtMentionPanel = () => null;`,
    'src/renderer/voice-input/useVoiceInput': `export function useVoiceInput() { return { state: 'idle', getState: () => 'idle', getLastSubmittedText: () => '', getLastRefinement: () => null, isListening: false, isBusy: false, draftText: '', draftSource: null, draftRange: null, prepare: () => {}, start: () => false, stop: async () => {}, cancel: async () => {} }; }`,
  },
  real: '120-row SidebarScrollAnchor, ref-backed selectionAnchorSessionId, resolveSidebarSessionClickAction (darwin/win32 modifiers), real ChatInput + TipTap + SlashCommandPalette + slashCommands local cache',
  notCovered: 'Full SQLite IPC, MessageStream remount and OS native Windows IME daemon',
  cases: {
    default: { about: 'Warm session switches hit cache with zero IPC, preserve scroll anchoring, honor platform modifiers, SWR disk edits, and IME composing safety' },
  },
  async check(page, ui) {
    const platform = await page.evaluate(() => window.electronAPI.platform);
    const primaryModifier = platform === 'darwin' ? 'Meta' : 'Control';
    const nonPrimaryModifier = platform === 'darwin' ? 'Control' : 'Meta';

    const list = page.locator('[data-testid="sidebar-scroll-list"]');
    await list.waitFor();
    await page.locator('.tiptap[contenteditable="true"]').first().waitFor();

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidebar-scroll-list"]');
      el.scrollTop = 1400;
    });
    await page.waitForTimeout(220);
    const initialScrollTop = await page.evaluate(() => document.querySelector('[data-testid="sidebar-scroll-list"]').scrollTop);
    assert.ok(initialScrollTop >= 1000, `sidebar list must actually scroll (got ${initialScrollTop})`);
    await page.waitForFunction(() => window.__switchTelemetry.ipcCalls.skills >= 1);

    await page.locator('[data-session-id="task-46"]').click();
    await page.waitForTimeout(220);
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="active-session-banner"]')?.textContent?.includes('task-46')
      && window.__switchTelemetry.ipcCalls.skills >= 2,
    );

    const beforeWarm = await page.evaluate(() => ({
      ipc: { ...window.__switchTelemetry.ipcCalls },
      scrollTop: document.querySelector('[data-testid="sidebar-scroll-list"]').scrollTop,
      renders: { ...window.__switchTelemetry.rowRenders },
    }));

    const warmMetrics = await page.evaluate(async () => {
      const longTasks = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push(entry.duration);
      });
      observer.observe({ entryTypes: ['longtask'] });
      const clickDurations = [];
      for (const id of ['task-45', 'task-46', 'task-45', 'task-46']) {
        const row = document.querySelector(`[data-session-id="${id}"]`);
        const t0 = performance.now();
        row.click();
        clickDurations.push(performance.now() - t0);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      observer.disconnect();
      return { clickDurations, longTasks };
    });

    const afterWarm = await page.evaluate(() => ({
      ipc: { ...window.__switchTelemetry.ipcCalls },
      scrollTop: document.querySelector('[data-testid="sidebar-scroll-list"]').scrollTop,
      renders: { ...window.__switchTelemetry.rowRenders },
    }));

    assert.deepEqual(afterWarm.ipc, beforeWarm.ipc, 'warm switches must trigger 0 slash IPC calls');
    assert.equal(afterWarm.scrollTop, beforeWarm.scrollTop, 'pure active switches must not shift scrollTop');
    assert.equal(afterWarm.renders['task-40'], beforeWarm.renders['task-40'], 'non-target rows must not re-render');
    assert.ok(Math.max(...warmMetrics.clickDurations) < 50, `clickToReturn spike: ${warmMetrics.clickDurations}`);
    assert.equal(warmMetrics.longTasks.length, 0, `unexpected long tasks: ${warmMetrics.longTasks}`);

    const scrollBeforePromote = await page.evaluate(() => document.querySelector('[data-testid="sidebar-scroll-list"]').scrollTop);
    await page.locator('[data-testid="promote-bottom"]').click();
    const scrollAfterPromote = await page.evaluate(() => document.querySelector('[data-testid="sidebar-scroll-list"]').scrollTop);
    assert.ok(scrollAfterPromote > scrollBeforePromote, 'SidebarScrollAnchor must still compensate when a row promotes above viewport');

    await page.locator('[data-session-id="task-45"]').click();
    await page.locator('[data-session-id="task-47"]').click({ modifiers: ['Shift'] });
    const shiftCount = await page.evaluate(() => document.querySelectorAll('[data-session-id][aria-pressed="true"]').length);
    assert.equal(shiftCount, 3, 'Shift range selection across task-45..47 must select 3 rows');
    await page.keyboard.press('Escape');
    const afterEscapeCount = await page.evaluate(() => document.querySelectorAll('[data-session-id][aria-pressed="true"]').length);
    assert.equal(afterEscapeCount, 0, 'Escape must clear selection');

    if (process.platform === 'darwin' && primaryModifier === 'Control') {
      await page.evaluate(() => {
        const row = document.querySelector('[data-session-id="task-48"]');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
      });
    } else {
      await page.locator('[data-session-id="task-48"]').click({ modifiers: [primaryModifier] });
    }
    const openedPrimary = await page.evaluate(() => [...window.__switchTelemetry.openedNewWindows]);
    assert.deepEqual(openedPrimary, ['task-48'], `${primaryModifier}+click on ${platform} must open new window`);

    if (process.platform === 'darwin' && nonPrimaryModifier === 'Control') {
      await page.evaluate(() => {
        const row = document.querySelector('[data-session-id="task-45"]');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
      });
    } else {
      await page.locator('[data-session-id="task-45"]').click({ modifiers: [nonPrimaryModifier] });
    }
    const openedNonPrimary = await page.evaluate(() => [...window.__switchTelemetry.openedNewWindows]);
    assert.deepEqual(openedNonPrimary, ['task-48'], `${nonPrimaryModifier}+click on ${platform} must not open new window`);

    await page.evaluate(() => {
      window.__switchTelemetry.diskHotSkillEnabled = true;
    });
    const editor = page.locator('.tiptap[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type('/alpha-hot-disk');
    const hotRow = page.locator('[data-menu-panel] [data-menu-row]').filter({ hasText: 'alpha-hot-disk' });
    await hotRow.waitFor({ timeout: 5000 });
    await ui.capture(`slash-swr-${platform}`);

    await page.keyboard.press('Escape');
    await page.keyboard.press(platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.press('Backspace');

    await page.evaluate(() => {
      const box = document.querySelector('.tiptap[contenteditable="true"]');
      box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      box.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '/clear' }));
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, isComposing: true }));
      box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '/clear' }));
    });
    const sentAfterIme = await page.evaluate(() => window.__switchTelemetry.sentMessages.length);
    assert.equal(sentAfterIme, 0, 'IME composing Enter must not prematurely send message');
  },
};
