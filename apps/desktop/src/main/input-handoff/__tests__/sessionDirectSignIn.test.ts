import { describe, expect, it, vi } from 'vitest';
import type { InputHandoffSnapshot } from '@cindy/device-link';
import type { HandoffDriver } from '../macDriver.js';
import { InputHandoffSession, type HandoffCompletionHints, type HandoffResult, type HandoffTargetSpec } from '../session.js';
import type { HandoffFieldPlan, NativeAxNode } from '../types.js';
import { desktopInputRevision } from '../../remote-desktop/inputOwnership.js';

const node = (ref: string, role: string, extra: Partial<NativeAxNode> = {}): NativeAxNode => ({
  ref,
  role,
  depth: 1,
  fp: `${role}|${extra.title ?? ''}`,
  enabled: true,
  frame: [10, 10, 100, 20],
  ...extra,
});
const frame = [0, 0, 800, 600];
const chrome = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
const page = (url: string, nodes: NativeAxNode[]) => [
  node('0', 'AXTextField', { desc: '地址和搜索栏', hasValue: true }),
  node('1', 'AXWebArea', { url, frame }),
  ...nodes,
];
const screens = {
  email: page('https://login.example.com/', [
    node('1.0', 'AXTextField', { title: 'Email' }),
    node('1.1', 'AXButton', { title: 'Continue' }),
  ]),
  password: page('https://login.example.com/', [
    node('1.0', 'AXTextField', { title: 'Password', secure: true }),
  ]),
  code: page('https://login.example.com/', [
    node('1.0', 'AXTextField', { title: 'Verification code' }),
  ]),
  blank: page('https://login.example.com/', []),
  signedIn: page('https://app.example.com/inbox', [node('1.0', 'AXTextArea', { title: 'Reply' })]),
  noAddress: [
    node('0', 'AXTextField', { desc: '地址和搜索栏', hasValue: true }),
    node('1', 'AXWebArea', { frame }),
    node('1.0', 'AXTextField', { title: 'Password', secure: true }),
  ],
  noPage: [node('0', 'AXTextField', { desc: '地址和搜索栏', hasValue: true })],
  noAddressEmail: [
    node('0', 'AXTextField', { desc: '地址和搜索栏', hasValue: true }),
    node('1', 'AXWebArea', { frame }),
    node('1.0', 'AXTextField', { title: 'Email' }),
  ],
  address: page('https://shop.example.com/', [node('1.0', 'AXTextField', { title: 'Street' })]),
};

function desktop(first: keyof typeof screens = 'email') {
  const state = {
    screen: first as keyof typeof screens,
    windowTitle: 'Sign in',
    closed: false,
    minimized: false,
    frontmost: 20,
    running: true,
    raised: 0,
  };
  const driver: HandoffDriver = {
    permission: async () => 'granted',
    requestPermission: async () => undefined,
    windows: async () => ({
      frontmost: state.frontmost,
      apps: state.running
        ? [
            {
              ...chrome,
              windows: [
                { index: 0, title: 'X', frame, focused: true, minimized: false },
                ...(state.closed
                  ? []
                  : [
                      {
                        index: 1,
                        title: state.windowTitle,
                        frame,
                        focused: false,
                        minimized: state.minimized,
                      },
                    ]),
              ],
            },
          ]
        : [],
    }),
    snapshot: async (_pid, window) =>
      window?.title === state.windowTitle && !state.closed
        ? {
            ...chrome,
            frontmost: true,
            window: { index: 1, title: state.windowTitle, frame },
            nodes: screens[state.screen],
          }
        : { error: 'target_gone' },
    commandLine: async () => (state.running ? 'Google Chrome' : ''),
    act: async () => ({ ok: true }),
    raise: async () => {
      state.raised++;
      return { frame, windowId: 7 };
    },
  };
  return { driver, state };
}

function start(
  driver: HandoffDriver,
  target: HandoffTargetSpec = { app: 'Google Chrome', windowTitle: 'Sign in' },
  fields?: HandoffFieldPlan[],
  completeWhen?: HandoffCompletionHints,
) {
  const published: InputHandoffSnapshot[] = [];
  const finished: HandoffResult[] = [];
  const guarded: Array<string | undefined> = [];
  let clock = 0;
  const session = new InputHandoffSession({
    requestId: 'req1',
    purpose: 'Sign in',
    target,
    fields,
    completeWhen,
    timeoutMs: 600_000,
    hostPid: 1,
    remoteInput: true,
    driver,
    publish: (snapshot) => published.push(snapshot),
    finish: (result) => finished.push(result),
    onSecretEntered: ({ url }) => guarded.push(url),
    now: () => clock,
    liveView: () => true,
    sleep: async (ms) => {
      clock += ms;
    },

    finishingDelayMs: 1,
    settleTimeoutMs: 50,
    windowWatchMs: 2,
  });
  return {
    session,
    finished,
    guarded,
    published,
    latest: () => published[published.length - 1],
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe('a sign-in step', () => {
  // Regression: a validated field plan must not force a local sign-in into a form,
  // or stop observing completion just because the owner never submitted that form.
  it.each(['email', 'password', 'code'] as const)('keeps planned %s sign-in on the original window and observes completion', async (screen) => {
    const { driver, state } = desktop(screen);
    const label = screen === 'email' ? 'Email' : screen === 'password' ? 'Password' : 'Verification code';
    const run = start(driver, undefined, [{
      label, contentType: screen === 'email' ? 'username' : screen === 'password' ? 'password' : 'one-time-code', targets: [{ label }],
    }]);
    try {
      await run.session.start();
      expect(run.latest()).toMatchObject({ phase: 'ready', directSignIn: true, preferRemoteForm: true });
      expect(await run.session.bringToFront()).toBe(true);
      await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { local: true });
      state.screen = 'signedIn';
      state.windowTitle = 'Inbox';
      await vi.waitFor(() => expect(run.finished).toHaveLength(1));
      expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0, finalWindow: 'Inbox' });
    } finally {
      run.session.cancel();
    }
  });

  // #8640, unit: the existing rename/close cases had no concurrent auxiliary window.
  // Exercise the full session and observed result, with native window-server identity;
  // index/title/frame alone can all be reused after a window actually closes.
  it('follows the same native window through a rename, reindex and auxiliary window, then hands back', async () => {
    const { driver, state } = desktop();
    let navigated = false;
    const windows = driver.windows;
    driver.windows = async () => {
      const list = await windows();
      list.apps[0].windows = list.apps[0].windows.map((w) => ({ ...w, windowId: w.index === 1 ? 71 : 70 }));
      if (navigated) {
        list.apps[0].windows = [
          { index: 0, title: 'Save password', frame: [30, 30, 250, 100], focused: true, minimized: false, windowId: 72 },
          ...list.apps[0].windows.map((w) => ({ ...w, index: w.index + 1 })),
        ];
      }
      return list;
    };
    const run = start(driver);
    try {
      await run.session.start();
      navigated = true;
      state.screen = 'signedIn';
      state.windowTitle = 'Inbox';
      await vi.waitFor(() => expect(run.finished).toHaveLength(1));
      expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0, finalWindow: 'Inbox' });
      expect(run.guarded).toContain('https://login.example.com/');
    } finally {
      run.session.cancel();
    }
  });

  it.each(['replacement', 'duplicate identity', 'missing identity'] as const)('does not follow a %s even with the same index, title and frame', async (change) => {
    const { driver } = desktop();
    const windows = driver.windows;
    let changed = false;
    driver.windows = async () => {
      const list = await windows();
      list.apps[0].windows = list.apps[0].windows.map((w) => ({ ...w, windowId: w.index === 1 ? (changed && change === 'replacement' ? 99 : 71) : 70 }));
      if (changed && change === 'duplicate identity') {
        list.apps[0].windows.push({ ...list.apps[0].windows[1], index: 2 });
      }
      if (changed && change === 'missing identity') {
        list.apps[0].windows = list.apps[0].windows.map(({ windowId: _id, ...w }) => w);
      }
      return list;
    };
    const snapshot = vi.spyOn(driver, 'snapshot');
    const run = start(driver);
    try {
      await run.session.start();
      const reads = snapshot.mock.calls.length;
      changed = true;
      if (change === 'replacement') {
        await vi.waitFor(() => expect(run.finished).toHaveLength(1));
        expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone', steps: 0 });
      } else {
        await settle();
        expect(run.finished).toEqual([]);
        expect(run.latest().phase).toBe('ready');
      }
      expect(snapshot).toHaveBeenCalledTimes(reads);
    } finally {
      run.session.cancel();
    }
  });

  it('is done on the window: it comes forward, and the form stays for clients without a live view', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    expect(state.raised).toBe(1);
    expect(run.latest()).toMatchObject({ phase: 'ready', directSignIn: true });
    expect(
      run.latest().controls.map((control) => control.kind === 'text' && control.contentType),
    ).toEqual(['email']);
    run.session.cancel();
  });

  it('leaves other forms as forms, without taking the screen', async () => {
    const { driver, state } = desktop('address');
    const run = start(driver);
    await run.session.start();
    expect(state.raised).toBe(0);
    expect(run.latest().directSignIn).toBeUndefined();
    run.session.cancel();
  });

  it('brings a restored window forward again when macOS refused its first activation', async () => {
    const { driver, state } = desktop('password');
    state.minimized = true;
    let calls = 0;
    const raise = driver.raise!.bind(driver);
    driver.raise = async (target) => {
      calls++;
      const raised = await raise(target);
      state.minimized = false;
      return calls === 1 ? { ...raised, activated: false } : raised;
    };
    const run = start(driver, { app: 'Google Chrome', windowTitle: 'Sign in' });
    await run.session.start();
    expect(calls).toBeGreaterThanOrEqual(2);
    run.session.cancel();
  });

  it('says so when macOS refused to bring the window forward', async () => {
    const { driver } = desktop();
    const run = start(driver);
    await run.session.start();
    driver.raise = async () => ({ frame, windowId: 7, activated: false });
    expect(await run.session.bringToFront()).toBe(false);
    run.session.cancel();
  });

  it('brings the window forward again when the owner asks', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    expect(await run.session.bringToFront()).toBe(true);
    expect(state.raised).toBe(2);
    run.session.cancel();
    expect(await run.session.bringToFront()).toBe(false);
  });

  it('follows the owner to the next step and guards the page once a password shows', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    // The account step is covered too: whatever is typed on a sign-in page is the owner's alone.
    expect(new Set(run.guarded)).toEqual(new Set(['https://login.example.com/']));
    state.screen = 'password';
    await vi.waitFor(() =>
      expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toEqual([
        'password',
      ]),
    );
    expect(run.latest().directSignIn).toBe(true);
    expect(run.guarded).toContain('https://login.example.com/');
    run.session.cancel();
  });

  it('shows a step that can no longer be a sign-in on the window even when someone holds the card, and gives no live view of a window that stayed behind', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    state.screen = 'noAddress';
    await vi.waitFor(() => expect(run.latest().directSignIn).toBeUndefined());
    expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toContain('password');
    run.session.cancel();
  });

  it('gives no live view of a window macOS would not bring forward', async () => {
    const { driver } = desktop();
    const run = start(driver);
    await run.session.start();
    expect(await run.session.liveWindow()).not.toBeNull();
    driver.raise = async () => ({ frame, windowId: 7, activated: false });
    expect(await run.session.liveWindow()).toBeNull();
    run.session.cancel();
  });

  it('keeps a password step whose page address went missing as a step, instead of calling the sign-in done', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    // The next step still asks for a password, but the browser no longer reports the page's address.
    state.screen = 'noAddress';
    await settle();
    expect(run.finished).toEqual([]);
    expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toContain('password');
    run.session.cancel();
  });

  it('hands back when the owner finished on the window, even if the signed-in page has fields of its own', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({
      status: 'succeeded',
      reason: 'detected',
      steps: 0,
      finalWindow: 'Inbox',
    });
    expect(
      run.published.some((snapshot) =>
        snapshot.controls.some((c) => c.kind === 'text' && c.label === 'Reply'),
      ),
    ).toBe(false);
  });

  it('keeps covering the sign-in page while the browser shows no page to read', async () => {
    const { driver, state } = desktop('password');
    const run = start(driver);
    await run.session.start();
    state.screen = 'noPage';
    await settle();
    const before = run.guarded.length;
    await settle();
    // The protection expires after a while: it is renewed every watch, readable or not.
    expect(run.guarded.length).toBeGreaterThan(before);
    expect(run.guarded.at(-1)).toBe('https://login.example.com/');
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('does not call the sign-in done while the page address is missing', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    state.screen = 'noAddressEmail';
    await settle();
    expect(run.latest().phase).toBe('ready');
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('does not hand back on a page that only clears its form for a moment', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    // One read's worth of blank, then the form is back: fewer reads than it takes to conclude.
    const read = driver.snapshot.bind(driver);
    let blanks = 1;
    driver.snapshot = async (pid, window) => {
      const shot = await read(pid, window);
      if (blanks > 0 && 'nodes' in shot) {
        blanks--;
        return { ...shot, nodes: screens.blank };
      }
      return shot;
    };
    await settle();
    expect(run.finished).toEqual([]);
    expect(run.latest().directSignIn).toBe(true);
    state.screen = 'email';
    run.session.cancel();
  });
});

describe('a minimized window brought back for a sign-in', () => {
  it('is covered before it comes back', async () => {
    for (const readable of [true]) {
      const { driver, state } = desktop('password');
      state.minimized = true;
      const events: string[] = [];
      const read = driver.snapshot.bind(driver);
      driver.snapshot = async (pid, window) => {
        const shot = await read(pid, window);
        return readable || !('nodes' in shot) || !state.minimized
          ? shot
          : { ...shot, nodes: [screens.email[0]] };
      };
      const raise = driver.raise!.bind(driver);
      driver.raise = async (target) => {
        events.push('raise');
        state.minimized = false;
        return raise(target);
      };
      const session = new InputHandoffSession({
        requestId: 'req1',
        purpose: 'Sign in',
        target: { app: 'Google Chrome', windowTitle: 'Sign in' },
        timeoutMs: 600_000,
        hostPid: 1,
        remoteInput: true,
        driver,
        publish: () => undefined,
        finish: () => undefined,
        onSecretEntered: ({ url }) => events.push(`cover:${url}`),
        sleep: async () => undefined,
        windowWatchMs: 5000,
        settleTimeoutMs: 50,
      });
      await session.start();
      expect(events[0]).toMatch(/^cover:/);
      expect(events.indexOf('raise')).toBeGreaterThan(0);
      session.cancel();
    }
  });
});

describe('a browser page that cannot be read', () => {
  it('stays a screenshot step, not a sign-in on the window', async () => {
    const { driver } = unreadable();
    const run = start(driver);
    await run.session.start();
    expect(run.latest()).toMatchObject({ phase: 'ready', picture: true });
    expect(run.latest().directSignIn).toBeUndefined();
    run.session.cancel();
  });

  const unreadable = () => {
    const { driver, state } = desktop();
    const read = driver.snapshot.bind(driver);
    const seen = { readable: false };
    driver.snapshot = async (pid, window) => {
      const shot = await read(pid, window);
      return 'nodes' in shot && !seen.readable ? { ...shot, nodes: [screens.email[0]] } : shot;
    };
    driver.capture = async () => ({
      jpeg: Buffer.from('jpeg'),
      width: 8,
      height: 8,
      area: frame,
      windowFrame: frame,
    });
    return { driver, state, seen };
  };

  it('goes back to the form flow as soon as the page can be read', async () => {
    const { driver, seen } = unreadable();
    const run = start(driver);
    await run.session.start();
    seen.readable = true;
    await vi.waitFor(() => expect(run.latest().picture).toBeUndefined());
    expect(run.latest()).toMatchObject({ directSignIn: true });
    run.session.cancel();
  });

  it('ends when its window closes', async () => {
    const { driver, state } = unreadable();
    const run = start(driver);
    await run.session.start();
    state.closed = true;
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
  });
});

describe('a waiting card watching its window', () => {
  it('ends when a form that is not a sign-in goes away', async () => {
    const { driver, state } = desktop('address');
    const run = start(driver);
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0 });
  });

  it('ends when the window closes while its app is in front', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    state.closed = true;
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
  });

  it('follows the sign-in window to its new title while the browser shows a save-password bubble', async () => {
    const { driver, state } = desktop();
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      return state.windowTitle === 'Sign in'
        ? windows
        : {
            ...windows,
            apps: windows.apps.map((app) => ({
              ...app,
              windows: [
                ...app.windows,
                { index: 2, title: '', frame: [600, 80, 200, 120], focused: false, minimized: false },
              ],
            })),
          };
    };
    const run = start(driver);
    await run.session.start();
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0, finalWindow: 'Inbox' });
  });

  it('does not follow another window whose title changes as the target closes', async () => {
    const { driver, state } = desktop();
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      return state.closed
        ? {
            ...windows,
            apps: windows.apps.map((app) => ({
              ...app,
              windows: app.windows.map((w) => ({ ...w, title: '(5) X' })),
            })),
          }
        : windows;
    };
    const run = start(driver);
    await run.session.start();
    state.closed = true;
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
  });

  it('ends when the app keeps running with no window at all, but not while one is only minimized', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    const windows = driver.windows.bind(driver);
    // Closed: the plain list leaves the app out, the full one shows it with no window.
    state.running = true;
    driver.windows = async (options) =>
      options?.background
        ? { frontmost: 99, apps: [{ ...chrome, windows: [] }] }
        : { frontmost: 99, apps: [] };
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
    driver.windows = windows;

    const kept = desktop();
    const second = start(kept.driver);
    await second.session.start();
    kept.driver.windows = async (options) =>
      options?.background
        ? {
            frontmost: 99,
            apps: [
              {
                ...chrome,
                windows: [{ index: 0, title: 'Sign in', frame, focused: false, minimized: true }],
              },
            ],
          }
        : { frontmost: 99, apps: [] };
    await settle();
    expect(second.finished).toEqual([]);
    second.session.cancel();
  });

  // Production entry: InputHandoffSession watching the window, unit tier (fake driver). 2026-11-25 real run:
  // twice a Ctrip sign-in handoff with complete_when url_contains ended "succeeded" while the page was still the
  // sign-in page, because the owner switched to the scan tab / a slider check and the password fields went away.
  // Existing tests only cover a page without hints ("ends when a form that is not a sign-in goes away").
  // Minimal failing input: hint urlContains=app.example.com, password page -> blank page at the same address.
  it('keeps waiting while fields are gone but the agent\'s completion hint is not met yet', async () => {
    const { driver, state } = desktop('password');
    // PR #12766 review (codex, r4691679719 / r4692101054 / r4692101068): the repeated scan check while waiting
    // must not raise the window, must not take the desktop from other tasks, and looks only at the focused target.
    const qr = vi.fn(async (_target: unknown, _frame: number[] | null) => null);
    driver.qr = qr;
    let targetFocused = false;
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = targetFocused ? w.title === 'Sign in' : w.title !== 'Sign in';
      return windows;
    };
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    const raisedAtStart = state.raised;
    state.screen = 'blank';
    await settle();
    // Another window of the browser is the focused one: no look at all.
    expect(qr).not.toHaveBeenCalled();
    targetFocused = true;
    const inputRevision = desktopInputRevision();
    await settle();
    await settle();
    expect(run.finished).toEqual([]);
    expect(qr.mock.calls.length).toBeGreaterThan(1);
    expect(qr.mock.calls.every(([, frame]) => Array.isArray(frame))).toBe(true);
    expect(state.raised).toBe(raisedAtStart);
    expect(desktopInputRevision()).toBe(inputRevision);
    expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toContain('password');
    state.screen = 'password';
    await settle();
    expect(run.finished).toEqual([]);
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0 });
  });

  // PR #12766 review (greptile, r4691611648): closing the live view re-reads the window through decide(refresh),
  // which presented the fieldless page as done outside and bypassed the pending hint. Same entry, unit tier.
  // Minimal failing input: hint pending, password page -> blank page, then afterLiveView().
  it('does not hand back when the live view closes on a page that still misses the completion hint', async () => {
    const { driver, state } = desktop('password');
    // The sign-in window is the focused one, so the refresh re-reads it rather than following another window.
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    state.screen = 'blank';
    await run.session.afterLiveView();
    await settle();
    expect(run.finished).toEqual([]);
    expect(run.latest()).toMatchObject({ phase: 'ready' });
    expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toContain('password');
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0 });
  });

  // PR #12766 review (codex r4692318185): a phone holding a form that is not a sign-in closes its live view while
  // the fields are gone and the hint is pending. The card kept the asked step, but watching() stopped for a held
  // card, so the hint showing up later was never seen. Entry: claim -> afterLiveView -> window watch. Unit tier.
  it('keeps watching for the completion hint after a device holding a form closes its live view', async () => {
    const { driver, state } = desktop('address');
    // The form's window is the focused one, so the refresh re-reads it rather than following another window.
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    let done = false;
    const read = driver.snapshot.bind(driver);
    driver.snapshot = async (pid, window) => done
      ? { pid, app: chrome.app, bundleId: chrome.bundleId, frontmost: true, window: { index: 1, title: 'Sign in', frame }, nodes: page('https://app.example.com/done', []) }
      : read(pid, window);
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    state.screen = 'blank';
    await run.session.afterLiveView();
    await settle();
    expect(run.finished).toEqual([]);
    done = true;
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected', steps: 0 });
  });

  // PR #12766 review (codex r4692520499): the sign-in page turns into a device-code page before the hint shows.
  // The wait kept the password step, so the code and its link never reached the card. Entry: window watch. Unit tier.
  // PR #12766 review (codex r4692756395): past the sign-in the page shows its own reply box while the hint is pending.
  // The wait judged the raw read (a field, so not waiting) and looked for a code by raising the window, then
  // present() dropped the reply box and kept the asked step, so every third read raised it again.
  // Entry: window watch. Unit tier. Minimal failing input: password page -> page with only a Reply field.
  it('does not raise the window over a page whose only field is past the sign-in while the hint is pending', async () => {
    const { driver, state } = desktop('password');
    const qr = vi.fn(async (_target: unknown, _frame: number[] | null) => null);
    driver.qr = qr;
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com/done' });
    await run.session.start();
    const raisedAtStart = state.raised;
    const inputRevision = desktopInputRevision();
    state.screen = 'signedIn';
    await settle();
    await settle();
    expect(run.finished).toEqual([]);
    expect(qr.mock.calls.some(([, frame]) => frame === null)).toBe(false);
    expect(state.raised).toBe(raisedAtStart);
    expect(desktopInputRevision()).toBe(inputRevision);
    expect(run.latest().controls.map((c) => c.kind === 'text' && c.contentType)).toContain('password');
    run.session.cancel();
  });

  // PR #12766 review (codex r4692976207): during the passive look the card's step was the fieldless read, so an owner
  // claiming the card then was published an empty step, and restoring it afterwards published nothing.
  // Entry: window watch + claim while driver.qr is pending. Unit tier.
  it('keeps the asked step on the card while a passive look for a code is pending', async () => {
    const { driver, state } = desktop('password');
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    const releases: Array<() => void> = [];
    const qr = vi.fn(() => new Promise<null>((resolve) => { releases.push(() => resolve(null)); }));
    driver.qr = qr;
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(qr).toHaveBeenCalled());
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    const passwordShown = () => run.latest().controls.map((c) => c.kind === 'text' && c.contentType).includes('password');
    expect(passwordShown()).toBe(true);
    releases.splice(0).forEach((release) => release());
    await settle();
    expect(passwordShown()).toBe(true);
    expect(run.finished).toEqual([]);
    run.session.cancel();
    releases.splice(0).forEach((release) => release());
  });

  // PR #12766 review (codex r4693243900): the fields came back during a passive look for a code and the owner moved
  // on through the card; the late look then swapped the next step for the old code, clearing its draft.
  // Entry: window watch with session.submit. Unit tier.
  it('drops a passive look for a code that returns after the card moved to the next step', async () => {
    const { driver, state } = desktop('password');
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    driver.act = async (request) => {
      if (request.kind === 'text') state.screen = 'code';
      return { ok: true };
    };
    const releases: Array<() => void> = [];
    const qr = vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<HandoffDriver['qr']>>>>((resolve) => {
      releases.push(() => resolve({
        text: 'weixin://dl/login?x=1',
        capture: { jpeg: Buffer.from('jpeg'), width: 8, height: 8, area: frame, windowFrame: frame },
      }));
    }));
    driver.qr = qr;
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(qr).toHaveBeenCalled());
    state.screen = 'password';
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    const asked = run.latest();
    const password = asked.controls.find((c) => c.kind === 'text')!;
    await run.session.submit({ expectedRevision: asked.revision, values: { [password.id]: 'synthetic-secret' }, action: { kind: 'submit' } }, { deviceId: 'phone' });
    const labels = () => run.latest().controls.map((c) => c.kind === 'text' && c.label);
    await settle();
    expect(labels()).toEqual(['Verification code']);
    releases.splice(0).forEach((release) => release());
    await settle();
    expect(labels()).toEqual(['Verification code']);
    expect(run.latest().qr).toBeUndefined();
    run.session.cancel();
  });

  // PR #12766 review (codex r4693526385): the same race with a look that finds nothing: it set the wait back on for the
  // step the owner had already left, so the next form was swapped under the phone when the page added a field.
  // Entry: window watch with session.submit. Unit tier.
  // PR #12766 review (codex r4693769193): the owner switched to the window picture while a passive look was out; the
  // late code replaced the picture with the old scan, clearing what the phone had open.
  // Entry: window watch with session.decide('picture'). Unit tier.
  it('drops a passive look for a code once the owner switched to the window picture', async () => {
    const { driver, state } = desktop('password');
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    driver.capture = async () => ({ jpeg: Buffer.from('window'), width: 800, height: 1000, area: frame, windowFrame: frame });
    const releases: Array<() => void> = [];
    const qr = vi.fn(() => new Promise<Awaited<ReturnType<NonNullable<HandoffDriver['qr']>>>>((resolve) => {
      releases.push(() => resolve({
        text: 'weixin://dl/login?x=1',
        capture: { jpeg: Buffer.from('jpeg'), width: 8, height: 8, area: frame, windowFrame: frame },
      }));
    }));
    driver.qr = qr;
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(qr).toHaveBeenCalled());
    expect(await run.session.decide({ kind: 'input_handoff', action: 'picture', expectedRevision: run.latest().revision })).toBe(true);
    expect(run.latest().qr).toBeUndefined();
    const revision = run.latest().revision;
    releases.splice(0).forEach((release) => release());
    await settle();
    expect(run.latest().qr).toBeUndefined();
    expect(run.latest().revision).toBe(revision);
    run.session.cancel();
    releases.splice(0).forEach((release) => release());
  });

  it('does not wait over the next step after a passive look that started on the earlier one', async () => {
    const { driver, state } = desktop('address');
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    let next = false;
    let moreFields = false;
    driver.act = async (request) => {
      if (request.kind !== 'text') next = true;
      return { ok: true };
    };
    const read = driver.snapshot.bind(driver);
    // Confirming the address moves on to the next form of the same page.
    driver.snapshot = async (pid, window) => next
      ? { pid, app: chrome.app, bundleId: chrome.bundleId, frontmost: true, window: { index: 1, title: 'Sign in', frame },
        nodes: page('https://shop.example.com/', [node('1.0', 'AXTextField', { title: 'Workspace name' }),
          ...(moreFields ? [node('1.1', 'AXTextField', { title: 'Team size' })] : [])]) }
      : read(pid, window);
    const releases: Array<() => void> = [];
    const qr = vi.fn(() => new Promise<null>((resolve) => { releases.push(() => resolve(null)); }));
    driver.qr = qr;
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(qr).toHaveBeenCalled());
    state.screen = 'address';
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    const asked = run.latest();
    const street = asked.controls.find((c) => c.kind === 'text')!;
    await run.session.submit({ expectedRevision: asked.revision, values: { [street.id]: '1 Main St' }, action: { kind: 'submit' } }, { deviceId: 'phone' });
    await settle();
    const labels = () => run.latest().controls.map((c) => c.kind === 'text' && c.label);
    expect(labels()).toEqual(['Workspace name']);
    const revision = run.latest().revision;
    // The page adds a field as the late look returns.
    moreFields = true;
    releases.splice(0).forEach((release) => release());
    await settle();
    expect(run.latest().revision).toBe(revision);
    expect(labels()).toEqual(['Workspace name']);
    expect(run.finished).toEqual([]);
    run.session.cancel();
    releases.splice(0).forEach((release) => release());
  });

  it('shows a device code that replaces the sign-in fields while the completion hint is pending', async () => {
    const { driver, state } = desktop('password');
    let deviceCode = false;
    const read = driver.snapshot.bind(driver);
    driver.snapshot = async (pid, window) => deviceCode
      ? { pid, app: chrome.app, bundleId: chrome.bundleId, frontmost: true, window: { index: 1, title: 'Sign in', frame },
        nodes: page('https://login.example.com/device', [node('1.0', 'AXStaticText', { value: 'Open github.com/login/device and enter WDJB-MJHT' })]) }
      : read(pid, window);
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    deviceCode = true;
    await vi.waitFor(() => expect(run.latest().deviceCode).toMatchObject({ code: 'WDJB-MJHT' }));
    expect(run.finished).toEqual([]);
    expect(state.screen).toBe('password');
    run.session.cancel();
  });

  // PR #12766 review (codex r4692520509): after a held form's fields came back, the card kept watching for the hint
  // and a later change of the page swapped the holder's form. Fields back = the holder's form is protected again.
  it('stops watching a held form once its fields come back', async () => {
    const { driver, state } = desktop('address');
    const list = driver.windows.bind(driver);
    driver.windows = async (options) => {
      const windows = await list(options);
      for (const app of windows.apps) for (const w of app.windows) w.focused = w.title === 'Sign in';
      return windows;
    };
    let moreFields = false;
    const read = driver.snapshot.bind(driver);
    driver.snapshot = async (pid, window) => moreFields
      ? { pid, app: chrome.app, bundleId: chrome.bundleId, frontmost: true, window: { index: 1, title: 'Sign in', frame },
        nodes: page('https://shop.example.com/', [node('1.0', 'AXTextField', { title: 'Street' }), node('1.1', 'AXTextField', { title: 'City' })]) }
      : read(pid, window);
    const run = start(driver, undefined, undefined, { urlContains: 'app.example.com' });
    await run.session.start();
    await run.session.decide({ kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision }, { deviceId: 'phone' });
    state.screen = 'blank';
    await run.session.afterLiveView();
    state.screen = 'address';
    await settle();
    const revision = run.latest().revision;
    // The page adds a field while the phone is typing: the card must not swap the holder's form.
    moreFields = true;
    await settle();
    expect(run.latest().revision).toBe(revision);
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('shows a code to scan when the fields go away because a second factor needs scanning', async () => {
    const { driver, state } = desktop('password');
    driver.qr = async () => ({
      text: 'weixin://dl/login?x=1',
      capture: { jpeg: Buffer.from('jpeg'), width: 8, height: 8, area: frame, windowFrame: frame },
    });
    const run = start(driver);
    await run.session.start();
    state.screen = 'blank';
    await vi.waitFor(() => expect(run.latest()).toMatchObject({ phase: 'ready', qr: 'scan' }));
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('ends when the program quits', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    state.running = false;
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'failed', failure: 'target_gone' });
  });

  it('concludes nothing from a window out of reach', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    // Minimized again, with its form no longer readable.
    state.minimized = true;
    state.screen = 'blank';
    await settle();
    expect(run.finished).toEqual([]);
    // Not listed while another app is in front: it may be on another desktop.
    state.minimized = false;
    state.closed = true;
    state.frontmost = 99;
    await settle();
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('keeps following a sign-in on the window after another device took the card over', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    await run.session.decide(
      { kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision },
      { deviceId: 'phone' },
    );
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected' });
  });

  it('does not swap the fields under a form its holder is typing in, but still ends when they are gone', async () => {
    const { driver, state } = desktop();
    const run = start(driver);
    await run.session.start();
    await run.session.decide(
      { kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision },
      { local: true },
    );
    const revision = run.latest().revision;
    state.screen = 'password';
    await settle();
    expect(run.latest().revision).toBe(revision);
    expect(run.guarded.length).toBeGreaterThan(0);
    state.screen = 'signedIn';
    state.windowTitle = 'Inbox';
    await vi.waitFor(() => expect(run.finished).toHaveLength(1));
    expect(run.finished[0]).toMatchObject({ status: 'succeeded', reason: 'detected' });
  });

  it('stays out of the way while the owner is answering through the form', async () => {
    const { driver, state } = desktop('address');
    const run = start(driver);
    await run.session.start();
    await run.session.decide(
      { kind: 'input_handoff', action: 'claim', expectedRevision: run.latest().revision },
      { deviceId: 'phone' },
    );
    state.screen = 'blank';
    await settle();
    expect(run.finished).toEqual([]);
    run.session.cancel();
  });

  it('stops looking once the request has ended', async () => {
    const { driver } = desktop();
    const snapshot = vi.spyOn(driver, 'snapshot');
    const run = start(driver);
    await run.session.start();
    run.session.cancel();
    snapshot.mockClear();
    await settle();
    expect(snapshot).not.toHaveBeenCalled();
  });
});
