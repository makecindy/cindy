import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createProviderShareDesktopNotifier,
  type ProviderShareNotificationHandle,
  type ProviderShareNotificationPhase,
} from '../providerShareDesktopNotifyCore';

function setup(overrides: Partial<{
  foreground: boolean;
  supported: boolean;
  enabled: boolean | (() => Promise<boolean>);
  privacy: boolean | (() => Promise<boolean>);
}> = {}) {
  const state = {
    foreground: overrides.foreground ?? false,
    supported: overrides.supported ?? true,
  };
  const created: Array<{ title: string; body: string; emitter: EventEmitter }> = [];
  const shown: ProviderShareNotificationHandle[] = [];
  const events: string[] = [];
  const phases: Array<{ sequence: number; phase: ProviderShareNotificationPhase }> = [];

  const notify = createProviderShareDesktopNotifier({
    appInForeground: () => state.foreground,
    isSupported: () => state.supported,
    isNotificationsEnabled: () => (typeof overrides.enabled === 'function' ? overrides.enabled() : (overrides.enabled ?? true)),
    isPrivacyScreenActive: () => (typeof overrides.privacy === 'function' ? overrides.privacy() : (overrides.privacy ?? false)),
    createNotification: (title, body) => {
      const emitter = new EventEmitter();
      created.push({ title, body, emitter });
      return emitter;
    },
    focusMainWindow: () => { events.push('focus'); },
    showNotification: (notification) => {
      events.push('show-call');
      shown.push(notification);
    },
    logPhase: (sequence, phase) => {
      phases.push({ sequence, phase });
    },
  });

  return { state, created, shown, events, phases, notify };
}

describe('providerShareDesktopNotifyCore', () => {
  it('suppresses notification when app is in foreground or Notification is unsupported', async () => {
    const fg = setup({ foreground: true });
    await fg.notify('title', 'body', vi.fn());
    expect(fg.created).toHaveLength(0);

    const unsupported = setup({ supported: false });
    await unsupported.notify('title', 'body', vi.fn());
    expect(unsupported.created).toHaveLength(0);
  });

  it('suppresses notification when desktop notifications are disabled, privacy screen is active, or check throws', async () => {
    const disabled = setup({ enabled: false });
    await disabled.notify('title', 'body', vi.fn());
    expect(disabled.created).toHaveLength(0);

    const privacy = setup({ privacy: true });
    await privacy.notify('title', 'body', vi.fn());
    expect(privacy.created).toHaveLength(0);

    const broken = setup({ enabled: async () => { throw new Error('boom'); } });
    await broken.notify('title', 'body', vi.fn());
    expect(broken.created).toHaveLength(0);
  });

  it('suppresses notification if app moves to foreground while gating checks resolve', async () => {
    let release!: (value: boolean) => void;
    const f = setup({
      enabled: () => new Promise<boolean>((resolve) => { release = resolve; }),
    });
    const pending = f.notify('title', 'body', vi.fn());
    f.state.foreground = true;
    release(true);
    await pending;
    expect(f.created).toHaveLength(0);
  });

  it('shows notification, focuses main window before onClick, and traces lifecycle with incrementing sequences', async () => {
    const f = setup();
    const click = () => { f.events.push('click-cb'); };

    await f.notify('Request', 'Alice asked', click);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({ title: 'Request', body: 'Alice asked' });
    expect(f.shown).toHaveLength(1);

    f.created[0].emitter.emit('show');
    f.created[0].emitter.emit('click');
    f.created[0].emitter.emit('close');

    expect(f.events).toEqual(['show-call', 'focus', 'click-cb']);
    expect(f.phases).toEqual([
      { sequence: 1, phase: 'created' },
      { sequence: 1, phase: 'show' },
      { sequence: 1, phase: 'click' },
      { sequence: 1, phase: 'close' },
    ]);

    await f.notify('Second', 'Bob asked', vi.fn());
    f.created[1].emitter.emit('failed');
    expect(f.phases.slice(4)).toEqual([
      { sequence: 2, phase: 'created' },
      { sequence: 2, phase: 'failed' },
    ]);
  });
});
