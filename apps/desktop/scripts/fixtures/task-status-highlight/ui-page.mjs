import assert from 'node:assert/strict';

const statuses = `
import { useSyncExternalStore } from 'react';
const phases = new Map();
const listeners = new Set();
window.__setFixturePhase = (id, phase) => {
  if (phase) phases.set(id, { sessionId: id, phase, attention: false });
  else phases.delete(id);
  for (const listener of listeners) listener();
};
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
export const useAgentIslandActivity = (id) => useSyncExternalStore(subscribe, () => phases.get(id) ?? null);
`;

const schedules = `
import { useSyncExternalStore } from 'react';
let index = new Map();
const listeners = new Set();
window.__setFixtureRun = (id, runId, failed) => {
  index = new Map(runId ? [[id, {
    hasUnreadRun: true,
    unreadRunIds: [runId],
    hasUnreadFailedRun: failed,
    unreadFailedRunIds: failed ? [runId] : [],
  }]] : []);
  for (const listener of listeners) listener();
};
export const subscribePublishedAutomationScheduleSessionIndex = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const getPublishedAutomationScheduleSessionIndex = () => index;
export const usePublishedAutomationScheduleSessionIndex = () =>
  useSyncExternalStore(subscribePublishedAutomationScheduleSessionIndex, () => index);
export const useAutomationScheduleSessionInfo = (id) =>
  useSyncExternalStore(subscribePublishedAutomationScheduleSessionIndex, () => index.get(id));
`;

export default {
  name: 'task-status-highlight',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 560 },
  real: 'SessionItem, SessionCard, SplitGroup pane headers and reminder frames, NotificationSection, attention store, theme tokens',
  notCovered: 'Agent runtime events, the full desktop shell, background windows and remote devices',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });',
    },
    'src/renderer/state/agentIslandActivity': { partial: statuses },
    'src/renderer/features/cc-agent/hooks/useAutomationScheduleSessionIndex': { partial: schedules },
    'src/renderer/hooks/useCCSessions': {
      partial: 'export const useCCSessions = () => ({ sessions: window.__fixtureSessions, isLoading: false, error: null });',
    },
    'src/renderer/features/cc-agent/CCAgentSessionView': `
      export function CCAgentSessionView({ sessionIdProp }) {
        const lines = window.__fixtureMessages[sessionIdProp] ?? [];
        return (
          <div className="flex h-full flex-col gap-3 p-4 text-sm text-foreground">
            {lines.map((line) => <p key={line}>{line}</p>)}
          </div>
        );
      }
    `,
  },
  cases: {
    default: { about: 'Text rows and split panes in every state with strong reminders off' },
    strong: { about: 'Strong reminders on: rows and unfocused panes flash after a state change, then stay outlined' },
    viewed: { about: 'Strong reminders stay dismissed after a waiting and a failed task were opened and left' },
    list: { about: 'Two-line list rows in every state with strong reminders on' },
    settings: { about: 'Strong reminders switch in notification settings', viewport: { width: 760, height: 300 } },
  },
  async ready(page) {
    await page.locator('[data-fixture-ready]').waitFor();
  },
  async check(page, ui) {
    if (await page.locator('[data-fixture-settings]').count()) {
      const toggle = page.getByRole('switch').nth(1);
      assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'Strong reminders are off by default');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.equal(await page.evaluate(() => localStorage.getItem('notifications.strongReminderEnabled')), 'true');
      await ui.capture('enabled');
      return;
    }
    const row = (id) => page.locator(`aside [data-session-id="${id}"]`);
    const tint = (id) => row(id).getAttribute('data-session-tint');
    const reminder = (id) => row(id).getAttribute('data-session-reminder');
    const strong = await page.evaluate(() => localStorage.getItem('notifications.strongReminderEnabled') === 'true');
    assert.equal(await tint('running-a'), 'running');
    assert.equal(await tint('selected'), null, 'The selected row keeps only its selected background');
    assert.equal(await tint('review'), 'running');
    await page.evaluate(() => window.__finishFixtureTasks());
    await page.waitForFunction(() =>
      document.querySelector('aside [data-session-id="review"]')?.getAttribute('data-session-tint') === 'awaiting');
    assert.equal(await tint('export'), 'error');
    assert.equal(await tint('report'), strong ? 'done' : null, 'Completed rows are tinted only by strong reminders');
    assert.equal(await tint('idle-a'), null);
    assert.equal(await reminder('review'), strong ? 'flash' : null);
    assert.equal(await reminder('running-a'), null, 'Running rows never flash');
    const frames = page.locator('.session-reminder-frame');
    if (await page.locator('[data-split-pane-key]').count()) {
      assert.equal(await frames.count(), strong ? 2 : 0, 'Only unfocused panes are outlined');
    }
    if (strong) {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const motion = await row('review').evaluate((element) => {
        const style = getComputedStyle(element, '::before');
        return { name: style.animationName, count: style.animationIterationCount };
      });
      assert.deepEqual(motion, { name: 'session-reminder-flash-awaiting', count: '3' }, 'The flash is finite');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const reduced = await row('review').evaluate((element) => getComputedStyle(element, '::before').animationName);
      assert.equal(reduced, 'none', 'Reduced motion keeps a static outline');
    }
    await ui.capture('finished');
    if (strong && ui.case !== 'viewed') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const flashing = (id, name) => page.waitForFunction(([session, animation]) => {
        const playing = document.getAnimations()
          .filter((item) => item.playState === 'running' && item.animationName?.startsWith('session-reminder-flash'));
        const element = document.querySelector(`aside [data-session-id="${session}"]`);
        if (animation === null) return playing.length === 0;
        return playing.some((item) => item.effect.target === element && item.animationName === animation);
      }, [id, name]);
      await flashing('review', null);
      await page.evaluate(() => window.__failFixtureTask('review'));
      await flashing('review', 'session-reminder-flash-error');
      if (await frames.count()) {
        const frame = page.locator('.session-reminder-frame[data-session-tint="error"]');
        assert.equal(await frame.evaluate((element) => element.getAnimations()[0]?.playState), 'running',
          'A pane flashes again when its reminder kind changes');
      }
    }
    if (ui.case === 'viewed') {
      await page.bringToFront();
      const open = async (id) => {
        await page.evaluate((next) => window.__openFixtureTask(next), id);
        await page.waitForFunction((next) => {
          const active = document.querySelector('aside [aria-current="page"]');
          return (active?.getAttribute('data-session-id') ?? null) === next;
        }, id);
      };
      for (const id of ['review', 'export', 'selected', null, 'selected']) await open(id);
      for (const [id, kind] of [['review', 'awaiting'], ['export', 'error']]) {
        assert.equal(await tint(id), kind, 'A viewed task keeps its status tint');
        assert.equal(await reminder(id), null, 'A viewed reminder stays dismissed');
      }
      assert.notEqual(await reminder('report'), null, 'Other reminders are untouched');
      assert.equal(await frames.count(), 1, 'Only the pane that was not viewed is outlined');
      const failedFrame = page.locator('.session-reminder-frame[data-session-tint="error"]');
      const failRun = (runId) => page.evaluate((next) => window.__setFixtureRun('report', next, true), runId);
      await failRun('run-1');
      await failedFrame.waitFor();
      await open('report');
      await failRun(null);
      await open('selected');
      assert.equal(await failedFrame.count(), 0, 'A viewed scheduled failure stays dismissed');
      await failRun('run-2');
      await failedFrame.waitFor();
      assert.equal(await failedFrame.getAttribute('data-session-reminder'), 'flash', 'The next failed run flashes again');
      await open('report');
      await failRun(null);
      await page.evaluate(() => window.__clearFixtureAttention('report'));
      await open('selected');
      const reportPane = page.locator('[data-split-pane-key]').filter({ hasText: '周报初稿已完成' });
      const paneStatus = (kind) => reportPane.locator(`[data-sidebar-right-status="${kind}"]`);
      assert.equal(await paneStatus('done').count(), 0);
      await page.evaluate(() => window.__setFixtureRun('report', 'run-3', false));
      await paneStatus('done').waitFor();
      await page.locator('.session-reminder-frame[data-session-tint="done"]').waitFor();
      await page.evaluate(() => window.__startFixtureTask('report'));
      await paneStatus('running').waitFor();
      assert.equal(await page.locator('.session-reminder-frame[data-session-tint="done"]').count(), 0);
      const ask = (id, pending) =>
        page.evaluate(([worker, next]) => window.__setFixtureWorkerQuestion(worker, next), [id, pending]);
      const reminding = page.locator('aside [data-session-id="remote-lead"][data-session-reminder="flash"]');
      await ask('worker-a', true);
      await reminding.waitFor();
      await open('remote-lead');
      await open('selected');
      assert.equal(await tint('remote-lead'), 'awaiting');
      assert.equal(await reminder('remote-lead'), null, 'A viewed worker question stays dismissed');
      await ask('worker-b', true);
      await reminding.waitFor();
      await open('remote-lead');
      await ask('worker-a', false);
      await open('selected');
      assert.equal(await tint('remote-lead'), 'awaiting');
      assert.equal(await reminder('remote-lead'), null, 'Answering one of two questions is not a new reminder');
      assert.equal(await paneStatus('running').count(), 1);
      const localTint = await tint('report');
      assert.notEqual(localTint, 'error');
      await page.evaluate(() => window.__openRemoteCopy('report', 'error'));
      await paneStatus('error').waitFor();
      await failedFrame.waitFor();
      assert.equal(await tint('report'), localTint, 'The local copy keeps its own status');
      await page.evaluate(() => window.__failFixtureTask('report'));
      await page.waitForFunction(() =>
        document.querySelector('aside [data-session-id="report"]')?.getAttribute('data-session-tint') === 'error');
      await open('report');
      await open('selected');
      assert.equal(await failedFrame.count(), 0, 'The opened remote copy was viewed');
      assert.notEqual(await reminder('report'), null, 'Opening the remote copy leaves the local reminder');
      await page.evaluate(() => window.__openRemoteCopy('report', 'running'));
      await paneStatus('running').waitFor();
      await failRun('run-4');
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await paneStatus('running').count(), 1, 'A local scheduled failure does not mark the remote pane');
      assert.equal(await failedFrame.count(), 0);
      await page.evaluate(() => {
        document.hasFocus = () => false;
        window.dispatchEvent(new Event('blur'));
        window.__failFixtureTask('idle-b');
      });
      const failedRow = page.locator('aside [data-session-id="idle-b"][data-session-reminder]');
      await failedRow.waitFor();
      const viewInOtherWindow = (id) => page.evaluate((next) => {
        window.dispatchEvent(new StorageEvent('storage', {
          key: 'notifications.reminderViewing',
          newValue: JSON.stringify({ windowId: 'detached', session: next && { id: next }, kind: next && 'time' }),
        }));
      }, id);
      await viewInOtherWindow('selected');
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await failedRow.count(), 1, 'Another window showing a different task leaves the reminder');
      await viewInOtherWindow('idle-b');
      await failedRow.waitFor({ state: 'detached' });
      await viewInOtherWindow(null);
      assert.equal(await tint('idle-b'), 'error');
      assert.equal(await reminder('idle-b'), null, 'A reminder viewed in another window stays dismissed');
    }
  },
};
