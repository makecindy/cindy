import { describe, expect, it, vi } from 'vitest';
import type { InputHandoffSnapshot } from '@cindy/device-link';
import { InputHandoffSession, type HandoffResult } from '../session.js';
import type { HandoffDriver } from '../macDriver.js';
import { fakeDesktop } from './fakeDesktop.js';

function harness(driver: HandoffDriver, extra: Partial<ConstructorParameters<typeof InputHandoffSession>[0]> = {}) {
  const published: InputHandoffSnapshot[] = [];
  const finished: HandoffResult[] = [];
  let clock = 0;
  const session = new InputHandoffSession({
    requestId: 'req1',
    purpose: 'Sign in to Example',
    target: { app: 'Example' },
    timeoutMs: 600_000,
    hostPid: 1,
    remoteInput: true,
    driver,
    publish: (snapshot) => published.push(snapshot),
    finish: (result) => finished.push(result),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    finishingDelayMs: 5,
    ...extra,
  });
  const latest = () => published[published.length - 1];
  return { session, published, finished, latest };
}

const field = (step: InputHandoffSnapshot) => step.controls.find((control) => control.kind === 'text')!;

describe('InputHandoffSession', () => {
  type PayLayout = 'focus' | 'insert' | 'trap' | 'frame' | 'fragment' | 'twoSteps' | 'sameFp' | 'twinFrames' | 'twinDrop' |
    'twinSwap' | 'twinDropOther' | 'twinIds' | 'splitCode' | 'dupId' | 'dupIdDrop' | 'dupIdLate';
  function payPage(options: { layout?: PayLayout; staleOnce?: boolean; stalePhone?: boolean; rejects?: boolean; errorAbove?: boolean; noIds?: boolean } = {}) {
    const layout = options.layout ?? 'focus';
    const state = { focus: 'code', phoneTyped: false, stale: !!options.staleOnce, secondStep: false, rejected: false, lateTwin: false, paid: false, phoneStatic: false, stalePhone: !!options.stalePhone };
    const acts: Array<{ kind: string; ref?: string }> = [];
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const nodes = () => {
      const out = [n('0', 'AXWebArea', { url: 'https://secure.example.test/pay', frame: [0, 60, 1200, 840] })];
      let i = 0;
      const next = () => `0.${++i}`;
      if (state.secondStep) {
        out.push(n(next(), 'AXTextField', { title: 'Password', secure: true, frame: [460, 300, 260, 30], focused: state.focus === 'password' }));
        out.push(n(next(), 'AXTextField', { domId: 'sms-code', frame: [460, 440, 1, 1] }));
        out.push(n(next(), 'AXButton', { title: '确定', frame: [460, 500, 290, 36] }));
        return out;
      }
      if (layout === 'dupId') {
      } else if (layout === 'splitCode') {
        out.push(n(next(), 'AXTextField', { title: 'Code 1', frame: [460, 300, 40, 30], focused: state.focus === 'phone' }));
      } else if (layout === 'sameFp') {
        out.push(n(next(), 'AXStaticText', { value: 'Phone', frame: [460, 280, 60, 16] }));
        out.push(n(next(), 'AXTextField', { frame: [460, 300, 260, 30], focused: state.focus === 'phone' }));
      } else if (state.phoneStatic) out.push(n(next(), 'AXStaticText', { value: '186****0000', frame: [460, 300, 260, 30] }));
      else out.push(n(next(), 'AXTextField', { title: 'Phone', frame: [460, 300, 260, 30], focused: state.focus === 'phone' }));
      const note = layout === 'trap' ? !state.phoneTyped : ['insert', 'frame'].includes(layout) && state.phoneTyped;
      if (note) out.push(n(next(), 'AXStaticText', { value: 'Check the phone number', frame: [460, 340, 200, 16] }));
      out.push(n(next(), 'AXStaticText', { value: '验证码已发送至186****0000', frame: [460, 410, 260, 18] }));
      const code = { ...(options.noIds ? {} : { domId: 'sms-code' }), frame: [460, 440, 1, 1], focused: state.focus === 'code', ...(layout === 'splitCode' ? { title: 'Code 2' } : {}) };
      if (state.rejected) out.push(n(next(), 'AXStaticText', { value: '验证码错误', frame: [460, options.errorAbove ? 425 : 470, 200, 12] }));
      const twins = ['twinFrames', 'twinDrop', 'twinSwap', 'twinDropOther', 'twinIds'].includes(layout);
      if (layout === 'frame' || layout === 'fragment' || twins) {
        const address = layout === 'fragment' && state.phoneTyped ? 'https://secure.example.test/sms#sent' : 'https://secure.example.test/sms';
        const named = twins && layout !== 'twinFrames';
        const frameA = () => {
          const frameRef = next();
          out.push(n(frameRef, 'AXWebArea', { url: address, frame: [440, 400, 320, 120] }));
          if (named) out.push(n(`${frameRef}.0`, 'AXStaticText', { value: '验证码', frame: [460, 420, 60, 16] }));
          out.push(n(`${frameRef}.1`, 'AXTextField', code));
        };
        const frameB = () => {
          if (!twins) return;
          const twin = next();
          out.push(n(twin, 'AXWebArea', { url: options.noIds && layout === 'twinDrop' ? 'https://secure.example.test/sms-b' : address, frame: [440, 600, 320, 120] }));
          if (named) out.push(n(`${twin}.0`, 'AXStaticText', { value: '验证码', frame: [460, 620, 60, 16] }));
          out.push(n(`${twin}.1`, 'AXTextField', { ...(options.noIds ? {} : { domId: layout === 'twinIds' ? 'sms-code-b' : 'sms-code' }), frame: [460, 640, 1, 1] }));
        };
        if (layout === 'twinSwap' && state.phoneTyped) {
          frameB();
          frameA();
        } else {
          if (!(layout === 'twinDrop' && state.phoneTyped)) frameA();
          if (!(layout === 'twinDropOther' && state.focus !== 'code') && !(layout === 'twinIds' && state.rejected)) frameB();
        }
      } else if (state.paid) {
        out.push(n(next(), 'AXStaticText', { value: 'Payment complete', frame: [460, 440, 200, 16] }));
        out.push(n(next(), 'AXTextField', { domId: 'bot-trap', frame: [460, 460, 1, 1] }));
      } else if (!(['dupIdDrop', 'dupIdLate'].includes(layout) && state.phoneTyped)) out.push(n(next(), 'AXTextField', code));
      if (layout === 'trap') out.push(n(next(), 'AXTextField', { domId: 'bot-trap', frame: [460, 460, 1, 1] }));
      if (layout === 'dupId' || layout === 'dupIdDrop' || (layout === 'dupIdLate' && state.lateTwin)) {
        out.push(n(next(), 'AXTextField', { domId: 'sms-code', frame: [460, 460, 1, 1] }));
      }
      out.push(n(next(), 'AXButton', { title: '确定', frame: [460, 500, 290, 36] }));
      return out;
    };
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({ frontmost: 20, apps: [{ ...chrome, windows: [{ index: 0, title: 'Pay', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }] }),
      snapshot: async () => ({ ...chrome, frontmost: true, window: { index: 0, title: 'Pay', frame: [0, 0, 1200, 900] }, nodes: nodes() }),
      commandLine: async () => '',
      act: async (request) => {
        const ref = (request as { ref?: string }).ref;
        acts.push({ kind: request.kind, ref });
        if (request.kind === 'text') {
          if (state.secondStep) state.focus = 'password';
          else if (ref === '0.1' && state.stalePhone) { state.stalePhone = false; state.lateTwin = true; return { error: 'stale' }; }
          else if (ref === '0.1') { state.focus = 'phone'; state.phoneTyped = true; } else if (state.stale) { state.stale = false; return { error: 'stale' }; } else state.focus = 'code';
        } else if (layout === 'twoSteps' && !state.secondStep) {
          state.secondStep = true;
          state.focus = 'none';
        } else if (options.rejects) {
          state.rejected = true;
          state.focus = 'none';
        }
        return { ok: true };
      },
    };
    return { driver, state, acts };
  }

  it.each([
    { name: 'focus moves', layout: 'focus' as const, typed: ['0.1', '0.3'] },
    { name: 'the page inserts a line and tree positions shift', layout: 'insert' as const, typed: ['0.1', '0.4'] },
    { name: 'another hidden field takes its old place', layout: 'trap' as const, typed: ['0.1', '0.3'] },
    { name: 'its frame moves down the tree', layout: 'frame' as const, typed: ['0.1', '0.4.1'] },
    { name: 'the fill finds it stale once', layout: 'focus' as const, staleOnce: true, typed: ['0.1', '0.3', '0.3'] },
    { name: 'its frame rewrites the address fragment', layout: 'fragment' as const, typed: ['0.1', '0.3.1'] },
    { name: 'the phone shares its fingerprint', layout: 'sameFp' as const, typed: ['0.2', '0.4'] },
  ])('types a hidden code field found focused after an earlier field ($name)', async ({ layout, staleOnce, typed }) => {
    const page = payPage({ layout, staleOnce });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(2);
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.acts.filter((act) => act.kind === 'text').map((act) => act.ref)).toEqual(typed);
    expect(page.acts.at(-1)?.kind).toBe('press');
    session.cancel();
  });

  it('does not carry a hidden code field over to the next form on the same address', async () => {
    const page = payPage({ layout: 'twoSteps' });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const first = latest();
    const texts = first.controls.filter((control) => control.kind === 'text');
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: first.revision, values, action: { kind: 'submit' } });
    expect(page.state.secondStep).toBe(true);
    const second = latest();
    expect(second.controls.filter((control) => control.kind === 'text').map((control) => control.kind === 'text' && control.contentType)).toEqual(['password']);
    session.cancel();
  });

  it.each(['focus', 'sameFp', 'twinDropOther'] as const)('keeps waiting when the owner moves the focus off a hidden code field on the window (%s)', async (layout) => {
    const page = payPage({ layout });
    const { session, latest, finished } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' }, windowWatchMs: 2 });
    await session.start();
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    page.state.focus = 'phone';
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(finished).toEqual([]);
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    session.cancel();
  });

  it.each([
    { layout: 'twinFrames' as const, noIds: false },
    { layout: 'twinDrop' as const, noIds: false },
    { layout: 'twinDrop' as const, noIds: true },
    { layout: 'twinSwap' as const, noIds: false },
    { layout: 'twinSwap' as const, noIds: true },
    { layout: 'dupIdDrop' as const, noIds: false },
  ])('does not hand a hidden code field over to another frame once its own moves or goes away (%o)', async ({ layout, noIds }) => {
    const page = payPage({ layout, noIds });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(2);
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.acts.map((act) => act.ref ?? act.kind)).toEqual(['0.1']);
    session.cancel();
  });

  it('types a hidden code field when another field reads with the same cut-off id', async () => {
    const page = payPage({ layout: 'dupId' });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(1);
    await session.submit({ expectedRevision: step.revision, values: { [texts[0].id]: '123456' }, action: { kind: 'submit' } });
    expect(page.acts.filter((act) => act.kind === 'text').map((act) => act.ref)).toEqual(['0.2']);
    expect(page.acts.at(-1)?.kind).toBe('press');
    session.cancel();
  });

  it('keeps a hidden code field a field plan joined with another box when the page rejects the code', async () => {
    const page = payPage({ layout: 'splitCode', rejects: true });
    const { session, latest, finished } = harness(page.driver, {
      target: { app: 'Google Chrome', windowTitle: 'Pay' },
      fields: [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Code 1', length: 3 }, { label: 'Code 2', length: 3 }] }],
    });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(1);
    await session.submit({ expectedRevision: step.revision, values: { [texts[0].id]: '123456' }, action: { kind: 'submit' } });
    expect(page.acts.filter((act) => act.kind === 'text').map((act) => act.ref)).toEqual(['0.1', '0.3']);
    expect(page.state.rejected).toBe(true);
    expect(finished).toEqual([]);
    expect(latest().phase).toBe('ready');
    expect(latest().controls.filter((control) => control.kind === 'text').map((control) => control.label)).toEqual(['Code']);
    session.cancel();
  });

  it('drops a hidden code key that turned ambiguous before the fill', async () => {
    const page = payPage({ layout: 'dupIdLate' });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(2);
    page.state.lateTwin = true;
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.acts.map((act) => act.ref ?? act.kind)).toEqual(['0.1']);
    session.cancel();
  });

  it('drops a hidden code key that the stale retry found ambiguous', async () => {
    const page = payPage({ layout: 'dupIdLate', stalePhone: true });
    const { session, latest } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(2);
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.acts.map((act) => act.ref ?? act.kind)).toEqual(['0.1', '0.1']);
    session.cancel();
  });

  it('shows the code alone once the page turns the field before it into text', async () => {
    const page = payPage();
    const { session, latest, finished } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' }, windowWatchMs: 2 });
    await session.start();
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    page.state.phoneStatic = true;
    await vi.waitFor(() => expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(1));
    expect(finished).toEqual([]);
    session.cancel();
  });

  it('hands back on the agent\'s completion text even while a hidden field remains', async () => {
    const page = payPage();
    const { session, finished } = harness(page.driver, {
      target: { app: 'Google Chrome', windowTitle: 'Pay' }, windowWatchMs: 2, completeWhen: { textAppears: 'Payment complete' },
    });
    await session.start();
    page.state.focus = 'phone';
    page.state.paid = true;
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('stays on the card when a rejected code also removes another frame at its address', async () => {
    const page = payPage({ layout: 'twinIds', rejects: true });
    const { session, latest, finished } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toHaveLength(2);
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.acts.filter((act) => act.kind === 'text').map((act) => act.ref)).toEqual(['0.1', '0.3.1']);
    expect(page.state.rejected).toBe(true);
    expect(finished).toEqual([]);
    expect(latest().phase).toBe('ready');
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    session.cancel();
  });

  it('shows the next form the owner reached on the window even when it lays out a hidden field', async () => {
    const page = payPage({ layout: 'twoSteps' });
    const { session, latest, finished } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' }, windowWatchMs: 2 });
    await session.start();
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    page.state.secondStep = true;
    page.state.focus = 'password';
    await vi.waitFor(() => expect(latest().controls.filter((control) => control.kind === 'text')
      .map((control) => control.kind === 'text' && control.contentType)).toEqual(['password']));
    expect(finished).toEqual([]);
    session.cancel();
  });

  it.each([{ errorAbove: false }, { errorAbove: true }])('stays on the card when the page rejects a hidden code field whose tree place moved (%o)', async ({ errorAbove }) => {
    const page = payPage({ layout: 'insert', rejects: true, errorAbove });
    const { session, latest, finished } = harness(page.driver, { target: { app: 'Google Chrome', windowTitle: 'Pay' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    const values = Object.fromEntries(texts.map((control, i) => [control.id, i === 0 ? '18600000000' : '123456']));
    await session.submit({ expectedRevision: step.revision, values, action: { kind: 'submit' } });
    expect(page.state.rejected).toBe(true);
    expect(finished).toEqual([]);
    expect(latest().phase).toBe('ready');
    expect(latest().controls.filter((control) => control.kind === 'text')).toHaveLength(2);
    session.cancel();
  });

  it('asks only for the fields to type, confirms with the page button and follows the flow across apps', async () => {
    const desktop = fakeDesktop();
    const windows = desktop.driver.windows;
    desktop.driver.windows = async () => {
      const list = await windows();
      return { ...list, apps: list.apps.map((app) => ({
        ...app, windows: app.windows.map((window) => ({ ...window, windowId: 900 + app.pid })),
      })) };
    };
    const { session, finished, latest } = harness(desktop.driver);
    await session.start();
    let step = latest();
    expect(step.phase).toBe('ready');
    expect(step.controls).toEqual([{ id: expect.any(String), kind: 'text', label: 'Email', contentType: 'email' }]);
    expect(await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } })).toBe(true);
    expect(desktop.acts.map((act) => act.kind)).toEqual(['text', 'press']);

    step = latest();
    expect(step.stepNumber).toBe(2);
    expect(step.source).toMatchObject({ app: 'Google Chrome', origin: 'https://auth.example.com' });
    expect(step.controls.map((control) => control.kind)).toEqual(['text']);
    await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'synthetic-secret' }, action: { kind: 'submit' } });

    expect(latest().phase).toBe('finishing');
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 2, finalApp: 'Google Chrome' });
    expect(desktop.stage()).toBe('consent');
    expect(desktop.acts.map((act) => act.window.windowId)).toEqual([910, 910, 920, 920]);
    expect(latest()).toMatchObject({ phase: 'succeeded', terminal: true });
    expect(JSON.stringify([finished, latest()])).not.toMatch(/owner@example|synthetic-secret/);
  });

  it.each([true, false])('updates a submitted flow only when the next reused window is identified (%s)', async (identified) => {
    const desktop = fakeDesktop();
    const identity = () => desktop.stage() === 'account' ? 71 : 99;
    const driver: HandoffDriver = {
      ...desktop.driver,
      windows: async () => {
        const list = await desktop.driver.windows();
        list.frontmost = 10;
        list.apps = list.apps.filter((app) => app.pid === 10).map((app) => ({
          ...app, windows: app.windows.map((window) => ({
            ...window, ...(identified || desktop.stage() === 'account' ? { windowId: identity() } : {}),
          })),
        }));
        return list;
      },
      snapshot: async (pid, window) => {
        if (pid !== 10 || (window?.windowId !== undefined && window.windowId !== identity())) return { error: 'target_gone' };
        const raw = await desktop.driver.snapshot(desktop.stage() === 'account' ? 10 : 20);
        return 'error' in raw ? raw : {
          ...raw, pid: 10, app: 'Example', bundleId: 'com.example.app',
          window: { ...raw.window, title: 'Sign in', windowId: identity() },
        };
      },
    };
    const { session, finished, latest } = harness(driver);
    try {
      await session.start();
      const step = latest();
      expect(await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } })).toBe(true);
      expect(latest()).toMatchObject({ phase: 'ready', stepNumber: identified ? 2 : 1 });
      if (identified) expect(field(latest())).toMatchObject({ contentType: 'password' });
      else expect(latest().controls).toEqual([]);
      expect(finished).toEqual([]);
      expect(desktop.acts.map((act) => act.window.windowId)).toEqual([71, 71]);
    } finally {
      session.cancel();
    }
  });

  it('does not read a pre-existing focused window after the submitted target loses its ID', async () => {
    const desktop = fakeDesktop({ rejects: true });
    const windows = desktop.driver.windows;
    const snapshot = desktop.driver.snapshot;
    const act = desktop.driver.act;
    let submitted = false;
    let readOtherWindow = false;
    desktop.driver.windows = async (options) => {
      const list = await windows(options);
      const app = list.apps.find((entry) => entry.pid === 10)!;
      const original = app.windows[0];
      app.windows = [
        { ...original, focused: !submitted, windowId: submitted ? undefined : 71 },
        { ...original, title: 'Unrelated', index: 1, focused: submitted, windowId: 72 },
      ];
      return list;
    };
    desktop.driver.snapshot = async (pid, window) => {
      if (window?.windowId === 72) readOtherWindow = true;
      if (submitted && window?.windowId === 71) return { error: 'target_gone' };
      const raw = await snapshot(pid, window);
      return 'error' in raw ? raw : { ...raw, window: { ...raw.window, windowId: 71 } };
    };
    desktop.driver.act = async (request) => {
      const result = await act(request);
      if (request.kind === 'press') submitted = true;
      return result;
    };
    const { session, finished, latest } = harness(desktop.driver, { target: { app: 'Example', windowTitle: 'Sign in' } });
    try {
      await session.start();
      const step = latest();
      await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } });
      expect(submitted).toBe(true);
      expect(readOtherWindow).toBe(false);
      expect(finished).toEqual([]);
      expect(latest()).toMatchObject({ phase: 'ready', stepNumber: 1 });
    } finally {
      session.cancel();
    }
  });

  it.each([true, false])('stays on a form when the owner switches to an unchanged app (previous identity known: %s)', async (knownBefore) => {
    const desktop = fakeDesktop({ rejects: true });
    let switched = false;
    const windows = desktop.driver.windows;
    desktop.driver.windows = async () => {
      const list = await windows();
      return { ...list, apps: list.apps.map((app) => ({
        ...app, windows: app.windows.map((window) => ({
          ...window, ...(app.pid === 10 || knownBefore || switched ? { windowId: 900 + app.pid } : {}),
        })),
      })) };
    };
    const { session, finished, latest } = harness(desktop.driver);
    await session.start();
    const step = latest();
    const press = desktop.driver.act;
    desktop.driver.act = async (request) => {
      const result = await press(request);
      if (request.kind === 'press') {
        switched = true;
        desktop.switchToBrowser();
      }
      return result;
    };
    await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } });
    expect(finished).toHaveLength(0);
    expect(latest()).toMatchObject({ phase: 'ready', source: { app: 'Example' } });
    expect(latest().controls.map((control) => control.kind)).toEqual(['text']);
  });

  it('never types for a request that ended while it waited for the desktop', async () => {
    const first = fakeDesktop();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const act = first.driver.act;
    first.driver.act = async (request) => {
      await held;
      return act(request);
    };
    const a = harness(first.driver);
    const second = fakeDesktop();
    const b = harness(second.driver, { requestId: 'req2' });
    await a.session.start();
    await b.session.start();
    const stepA = a.latest();
    const stepB = b.latest();
    const runningA = a.session.submit({ expectedRevision: stepA.revision, values: { [field(stepA).id]: 'owner@example.test' }, action: { kind: 'submit' } });
    const values = { [field(stepB).id]: 'other@example.test' };
    const queuedB = b.session.submit({ expectedRevision: stepB.revision, values, action: { kind: 'submit' } });
    await vi.waitFor(() => expect(b.latest().phase).toBe('working'));
    b.session.cancel();
    release();
    await Promise.all([runningA, queuedB]);
    expect(second.acts).toEqual([]);
    expect(b.finished[0]).toMatchObject({ status: 'cancelled' });
    expect(values).toEqual({});
  });

  it('ends as screen_locked when the screen locks after the card opened', async () => {
    const desktop = fakeDesktop();
    const { session, finished, latest } = harness(desktop.driver);
    await session.start();
    const step = latest();
    const act = desktop.driver.act;
    let locked = false;
    desktop.driver.act = async (request) => {
      const result = await act(request);
      if (request.kind === 'press') locked = true;
      return result;
    };
    const windows = desktop.driver.windows;
    desktop.driver.windows = async () => {
      if (locked) throw new Error('locked');
      return windows();
    };
    const snapshot = desktop.driver.snapshot;
    desktop.driver.snapshot = async (pid, window) => (locked ? { error: 'locked' } : snapshot(pid, window));
    await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } });
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ status: 'failed', failure: 'screen_locked' });
    expect(latest()).toMatchObject({ terminal: true });
  });

  it('ends at once when the screen has nothing to type', async () => {
    const desktop = fakeDesktop({ start: 'choose' });
    const { session, finished, published } = harness(desktop.driver);
    await session.start();
    expect(finished[0]).toMatchObject({ status: 'cancelled', reason: 'detected', failure: 'nothing_to_fill', steps: 0 });
    expect(published.every((snapshot) => snapshot.controls.length === 0)).toBe(true);
    expect(desktop.acts).toEqual([]);
  });

  it('presses Return in the last field when the page has no main button', async () => {
    const desktop = fakeDesktop();
    const driver: HandoffDriver = {
      ...desktop.driver,
      snapshot: async (pid, window) => {
        const raw = await desktop.driver.snapshot(pid, window);
        return 'nodes' in raw ? { ...raw, nodes: raw.nodes.filter((n) => n.role !== 'AXButton') } : raw;
      },
    };
    const { session, latest } = harness(driver);
    await session.start();
    const step = latest();
    await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'owner@example.test' }, action: { kind: 'submit' } });
    expect(desktop.acts.map((act) => [act.kind, act.value === 'return' ? 'return' : undefined])).toEqual([['text', undefined], ['key', 'return']]);
  });

  it('presses a Chinese submit button instead of falling back to Return', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let signedIn = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '登录', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '登录', frame: [0, 0, 1200, 900] },
        nodes: signedIn
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '登录成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXTextField', { title: '密码', secure: true, frame: [100, 250, 300, 30] }),
              n('0.3', 'AXButton', { title: '登录', frame: [100, 300, 120, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') signedIn = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '登录' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['手机号', '密码']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '18600000000', [texts[1].id]: 'synthetic-secret' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.3']]);
    expect(signedIn).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses the final Chinese submit button instead of an earlier send-code button', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let signedIn = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '登录', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '登录', frame: [0, 0, 1200, 900] },
        nodes: signedIn
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '登录成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXTextField', { title: '验证码', frame: [100, 250, 300, 30] }),
              n('0.3', 'AXButton', { title: '发送验证码', frame: [420, 250, 120, 30] }),
              n('0.4', 'AXButton', { title: '登录账号', frame: [100, 310, 200, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') resent = true;
        if (request.kind === 'press' && request.ref === '0.4') signedIn = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '登录' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['手机号', '验证码']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '18600000000', [texts[1].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.4']]);
    expect(resent).toBe(false);
    expect(signedIn).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses a Chinese consent-and-login button instead of resending the OTP', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let signedIn = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '登录', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '登录', frame: [0, 0, 1200, 900] },
        nodes: signedIn
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '登录成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXTextField', { title: '验证码', frame: [100, 250, 300, 30] }),
              n('0.3', 'AXButton', { title: '发送验证码', frame: [420, 250, 120, 30] }),
              n('0.4', 'AXButton', { title: '同意用户协议并登录', frame: [100, 310, 240, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') resent = true;
        if (request.kind === 'press' && request.ref === '0.4') signedIn = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '登录' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '18600000000', [texts[1].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.4']]);
    expect(resent).toBe(false);
    expect(signedIn).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('falls back to Return on an OTP step when only a send-code helper button exists', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '验证', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '验证', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '验证成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '验证码', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.2') resent = true;
        if (request.kind === 'key' && request.ref === '0.1' && request.value === 'return') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '验证' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref, act.kind === 'key' ? act.value : undefined])).toEqual([
      ['text', '0.1', undefined],
      ['key', '0.1', 'return'],
    ]);
    expect(resent).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses the next button instead of resend after an explicit OTP field plan joins split code boxes', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '验证', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '验证', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '验证成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: 'Code 1', frame: [100, 200, 60, 30] }),
              n('0.2', 'AXTextField', { title: 'Code 2', frame: [180, 200, 60, 30] }),
              n('0.3', 'AXButton', { title: '发送验证码', frame: [260, 200, 120, 30] }),
              n('0.4', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') resent = true;
        if (request.kind === 'press' && request.ref === '0.4') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, {
      target: { app: 'Google Chrome', windowTitle: '验证' },
      fields: [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Code 1', length: 3 }, { label: 'Code 2', length: 3 }] }],
    });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['Code']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.4']]);
    expect(resent).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses the next button instead of resend when the verification-code field is masked', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '验证', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '验证', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '验证成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXTextField', { title: '验证码', secure: true, frame: [100, 250, 300, 30] }),
              n('0.3', 'AXButton', { title: '发送验证码', frame: [420, 250, 120, 30] }),
              n('0.4', 'AXButton', { title: '下一步', frame: [100, 310, 140, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') resent = true;
        if (request.kind === 'press' && request.ref === '0.4') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '验证' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['手机号', '验证码']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '18600000000', [texts[1].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.4']]);
    expect(resent).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('fills an offscreen new password across an inline bare send button on a code-only recovery page', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let resetDone = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '重置密码', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '重置密码', frame: [0, 0, 1200, 900] },
        nodes: resetDone
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/done', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '重置成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
              n('0.0', 'AXStaticText', { value: '验证码已发送至 138****0000', frame: [100, 150, 320, 24] }),
              n('0.1', 'AXTextField', { title: '验证码', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXButton', { title: '发送', frame: [420, 200, 80, 30] }),
              n('0.3', 'AXTextField', { title: '新密码', secure: true, frame: [100, 900, 300, 0] }),
              n('0.4', 'AXButton', { title: '确认提交', frame: [100, 900, 140, 0] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.4') resetDone = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: '重置密码' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['验证码', '新密码']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456', [texts[1].id]: 'synthetic-new-pass' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.3'], ['press', '0.4']]);
    expect(resetDone).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses bare Send on a click-only standalone English OTP page', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: 'Verify', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: 'Verify', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: 'Verified', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 200, 300, 30] }),
              n('0.2', 'AXButton', { title: 'Send', frame: [100, 260, 100, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.2') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: 'Verify' } });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['press', '0.2']]);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses next instead of resend when an explicit field plan renames a standalone masked OTP box to Code', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '验证', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '验证', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '验证成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '验证码', secure: true, frame: [100, 200, 300, 30] }),
              n('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
              n('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.2') resent = true;
        if (request.kind === 'press' && request.ref === '0.3') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, {
      target: { app: 'Google Chrome', windowTitle: '验证' },
      fields: [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] }],
    });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toMatchObject([{ label: 'Code', contentType: 'password' }]);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['press', '0.3']]);
    expect(resent).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('falls back to Return instead of resend when an explicit field plan renames a standalone masked OTP box with only resend', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let resent = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ''}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: '验证', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: '验证', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: '验证成功', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: '验证码', secure: true, frame: [100, 200, 300, 30] }),
              n('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.2') resent = true;
        if (request.kind === 'key' && request.ref === '0.1' && request.value === 'return') verified = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, {
      target: { app: 'Google Chrome', windowTitle: '验证' },
      fields: [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] }],
    });
    await session.start();
    const step = latest();
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toMatchObject([{ label: 'Code', contentType: 'password' }]);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref, act.kind === 'key' ? act.value : undefined])).toEqual([
      ['text', '0.1', undefined],
      ['key', '0.1', 'return'],
    ]);
    expect(resent).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('does not press an offscreen second form submit button after applyFieldPlan on a crowded page and keeps internal step fields private', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let verified = false;
    let submittedOtherForm = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ref}`, enabled: true, ...extra });
    const navLinks = Array.from({ length: 37 }, (_, i) =>
      n(`0.${i + 1}`, 'AXLink', { title: `Nav ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: 'Verify', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: 'Verify', frame: [0, 0, 1200, 900] },
        nodes: verified
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/home', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: 'Verified', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
              ...navLinks,
              n('0.100', 'AXTextField', { title: 'Verification code', frame: [200, 300, 300, 30] }),
              n('0.101', 'AXButton', { title: 'Send', frame: [520, 300, 80, 30] }),
              n('0.102', 'AXTextField', { title: 'Newsletter', frame: [200, 2500, 300, 30] }),
              n('0.103', 'AXButton', { title: 'Submit', frame: [520, 2500, 80, 30] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.101') verified = true;
        if (request.kind === 'press' && request.ref === '0.103') submittedOtherForm = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, {
      target: { app: 'Google Chrome', windowTitle: 'Verify' },
      fields: [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Verification code' }] }],
    });
    await session.start();
    const step = latest();
    expect(Object.keys(step)).not.toContain('uncappedControls');
    expect(Object.keys(step)).not.toContain('awayFieldIds');
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts).toMatchObject([{ label: 'Code', contentType: 'one-time-code' }]);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: '123456' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.100'], ['press', '0.101']]);
    expect(submittedOtherForm).toBe(false);
    expect(verified).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('presses top-level Send instead of an offscreen nested AXWebArea Confirm and keeps controlAreas private', async () => {
    const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
    const acts: Array<{ kind: string; ref?: string; value?: string }> = [];
    let sent = false;
    let touchedIframe = false;
    const n = (ref: string, role: string, extra: Record<string, unknown> = {}) =>
      ({ ref, role, depth: 1, fp: `${role}|${(extra.title as string) ?? ref}`, enabled: true, ...extra });
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({
        frontmost: 20,
        apps: [{ ...chrome, windows: [{ index: 0, title: 'Contact', frame: [0, 0, 1200, 900], focused: true, minimized: false }] }],
      }),
      snapshot: async () => ({
        ...chrome,
        frontmost: true,
        window: { index: 0, title: 'Contact', frame: [0, 0, 1200, 900] },
        nodes: sent
          ? [
              n('0', 'AXWebArea', { url: 'https://example.test/sent', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXStaticText', { value: 'Sent', frame: [100, 120, 200, 24] }),
            ]
          : [
              n('0', 'AXWebArea', { url: 'https://example.test/contact', frame: [0, 60, 1200, 840] }),
              n('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
              n('0.2', 'AXTextArea', { title: 'Message', frame: [100, 150, 300, 60] }),
              n('0.3', 'AXButton', { title: 'Send', frame: [100, 230, 140, 36] }),
              n('0.4', 'AXWebArea', { url: 'https://example.test/otp', depth: 2, frame: [0, 2000, 600, 300] }),
              n('0.4.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [100, 2020, 300, 30] }),
              n('0.4.2', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 2070, 140, 36] }),
            ],
      }),
      commandLine: async () => '',
      act: async (request) => {
        acts.push({ kind: request.kind, ref: request.ref, value: request.value });
        if (request.kind === 'press' && request.ref === '0.3') sent = true;
        if (request.ref.startsWith('0.4.')) touchedIframe = true;
        return { ok: true };
      },
    };
    const { session, latest, finished } = harness(driver, { target: { app: 'Google Chrome', windowTitle: 'Contact' } });
    await session.start();
    const step = latest();
    expect(Object.keys(step)).not.toContain('controlAreas');
    const texts = step.controls.filter((control) => control.kind === 'text');
    expect(texts.map((control) => control.label)).toEqual(['Email', 'Message']);
    await session.submit({
      expectedRevision: step.revision,
      values: { [texts[0].id]: 'user@example.test', [texts[1].id]: 'hello' },
      action: { kind: 'submit' },
    });
    expect(acts.map((act) => [act.kind, act.ref])).toEqual([['text', '0.1'], ['text', '0.2'], ['press', '0.3']]);
    expect(touchedIframe).toBe(false);
    expect(sent).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveLength(1));
    expect(finished[0]).toMatchObject({ status: 'succeeded' });
  });

  it('rejects stale or foreign submissions', async () => {
    const { session, latest } = harness(fakeDesktop().driver);
    await session.start();
    const step = latest();
    const submit = { kind: 'submit' } as const;
    expect(await session.submit({ expectedRevision: step.revision - 1, values: {}, action: submit })).toBe(false);
    expect(await session.submit({ expectedRevision: step.revision, values: { nope: 'x' }, action: submit })).toBe(false);
    expect(await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'x' }, action: { kind: 'fill' } })).toBe(false);
  });

  it('lets the owner stay, hand back or cancel', async () => {
    const desktop = fakeDesktop({ start: 'password' });
    const { session, finished, latest } = harness(desktop.driver, { finishingDelayMs: 60_000, target: { app: 'Google Chrome' } });
    await session.start();
    const step = latest();
    await session.submit({ expectedRevision: step.revision, values: { [field(step).id]: 'synthetic-secret' }, action: { kind: 'submit' } });
    expect(latest().phase).toBe('finishing');
    expect(await session.decide({ kind: 'input_handoff', action: 'stay', expectedRevision: latest().revision })).toBe(true);
    expect(latest()).toMatchObject({ phase: 'ready', controls: [] });
    expect(await session.decide({ kind: 'input_handoff', action: 'done', expectedRevision: latest().revision })).toBe(true);
    expect(finished[0]).toMatchObject({ status: 'succeeded', reason: 'owner' });
    expect(await session.decide({ kind: 'input_handoff', action: 'cancel', expectedRevision: latest().revision })).toBe(false);
  });

  it('asks for a field with content on the page it was asked about, and hands back on a filled form after it', async () => {
    let saved = false;
    const field = (ref: string, title: string) => ({ ref, role: 'AXTextField', depth: 1, fp: `f|${title}`, title, hasValue: true, frame: [10, 10, 200, 30] });
    const button = { ref: '9', role: 'AXButton', depth: 1, fp: 'b|Save', title: 'Save', frame: [10, 60, 80, 30] };
    const app = { pid: 42, app: 'Example', bundleId: 'com.example.app' };
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({ frontmost: 42, apps: [{ ...app, windows: [{ index: 0, title: 'Settings', frame: [0, 0, 800, 600], focused: true, minimized: false }] }] }),
      snapshot: async () => ({
        ...app,
        frontmost: true,
        window: { index: 0, title: 'Settings', frame: [0, 0, 800, 600] },
        nodes: saved ? [field('0', 'Name'), field('1', 'Homepage URL'), button] : [field('0', 'API key'), button],
      }),
      commandLine: async () => '',
      act: async (request) => {
        if (request.kind !== 'text') saved = true;
        return { ok: true };
      },
      capture: async () => ({ error: 'unavailable' }),
    };
    const { session, finished, latest } = harness(driver, { finishingDelayMs: 60_000 });
    await session.start();
    const step = latest();
    expect(step.controls).toEqual([expect.objectContaining({ kind: 'text', label: 'API key', filled: true })]);
    await session.submit({ expectedRevision: step.revision, values: { [step.controls[0].id]: 'synthetic-key' }, action: { kind: 'submit' } });
    expect(latest()).toMatchObject({ phase: 'finishing', controls: [] });
    expect(finished).toHaveLength(0);
  });

  it.each(['submit', 'watch'] as const)('keeps the same filled key when navigation loads during %s', async (route) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let navigation = false;
    const app = { pid: 42, app: 'Example', bundleId: 'com.example.app' };
    const driver: HandoffDriver = {
      permission: async () => 'granted',
      requestPermission: async () => undefined,
      windows: async () => ({ frontmost: 42, apps: [{ ...app, windows: [{ index: 0, title: 'Settings', frame: [0, 0, 800, 600], focused: true, minimized: false }] }] }),
      snapshot: async () => ({
        ...app, frontmost: true,
        window: { index: 0, title: 'Settings', frame: [0, 0, 800, 600] },
        nodes: [
          ...(navigation ? [{ ref: '0', role: 'AXButton', depth: 1, fp: 'b|Help', title: 'Help', frame: [10, 100, 80, 30] }] : []),
          { ref: '1', role: 'AXTextField', depth: 1, fp: 'f|API key', title: 'API key', hasValue: true, frame: [10, 10, 200, 30] },
          { ref: '2', role: 'AXButton', depth: 1, fp: 'b|Save', title: 'Save', frame: [10, 60, 80, 30] },
        ],
      }),
      commandLine: async () => '',
      act: async () => { navigation = true; return { ok: true }; },
      capture: async () => ({ error: 'unavailable' }),
    };
    const { session, finished, latest } = harness(driver);
    try {
      await session.start();
      const step = latest();
      if (route === 'submit') {
        await session.submit({ expectedRevision: step.revision, values: {}, action: { kind: 'submit' } });
      } else {
        await vi.advanceTimersByTimeAsync(2000);
        navigation = true;
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(latest()).toMatchObject({ phase: 'ready', controls: [expect.objectContaining({ kind: 'text', label: 'API key', filled: true })] });
      expect(finished).toHaveLength(0);
    } finally {
      session.cancel();
      vi.useRealTimers();
    }
  });

  it('hands back once only a search box is left', async () => {
    const desktop = fakeDesktop({ start: 'done' });
    const { session, finished } = harness(desktop.driver);
    await session.start();
    expect(finished[0]).toMatchObject({ failure: 'nothing_to_fill' });
  });

  it('fails clearly without accessibility permission or target', async () => {
    const desktop = fakeDesktop();
    const noPermission = harness({ ...desktop.driver, permission: async () => 'missing' });
    await noPermission.session.start();
    expect(noPermission.finished[0]).toMatchObject({ status: 'failed', failure: 'permission' });
    const noTarget = harness(desktop.driver, { target: { app: 'Missing App' } });
    await noTarget.session.start();
    expect(noTarget.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
    const host = harness(desktop.driver, { target: { pid: 1 } });
    await host.session.start();
    expect(host.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
  });

  it('flags agent-controlled browsers', async () => {
    const desktop = fakeDesktop();
    const { session, latest } = harness({ ...desktop.driver, commandLine: async () => 'Chromium --remote-debugging-port=9222' });
    await session.start();
    expect(latest().agentControlled).toBe(true);
  });
});
