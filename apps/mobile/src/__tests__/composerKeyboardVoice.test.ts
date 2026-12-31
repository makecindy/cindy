import { describe, expect, it, vi } from 'vitest';
import { createComposerKeyboardVoice } from '@/session/composerKeyboardVoice';

function recorder() {
  let active = false;
  let generation = 0;
  let finishStartup = () => {};
  const actions = {
    active: () => active,
    start: vi.fn(() => new Promise<void>(resolve => {
      const startup = ++generation;
      finishStartup = () => { active = startup === generation; resolve(); };
    })),
    stop: vi.fn(() => { active = false; }),
    cancel: vi.fn(() => { generation++; active = false; }),
  };
  const handle = createComposerKeyboardVoice();
  return {
    actions, ready: async () => { finishStartup(); await Promise.resolve(); },
    down: () => handle({ phase: 'down' }, actions),
    up: (duration: number) => handle({ phase: 'up', duration }, actions),
    interrupt: () => handle({ phase: 'interrupt' }, actions),
    cancel: () => handle({ phase: 'cancel' }, actions),
  };
}

describe('external composer keyboard voice', () => {
  it('keeps a short tap recording and stops on the second tap', async () => {
    const voice = recorder();
    voice.down();
    voice.down();
    voice.up(449);
    await voice.ready();
    expect(voice.actions.start).toHaveBeenCalledTimes(1);
    expect(voice.actions.stop).not.toHaveBeenCalled();
    voice.down();
    voice.up(20);
    expect(voice.actions.stop).toHaveBeenCalledTimes(1);
  });

  it('cancels pending hands-free startup when the second press loses focus', async () => {
    const voice = recorder();
    voice.down();
    voice.up(50);
    voice.down();
    voice.cancel();
    await voice.ready();
    expect(voice.actions.cancel).toHaveBeenCalledTimes(1);
    expect(voice.actions.active()).toBe(false);
    expect(voice.actions.stop).not.toHaveBeenCalled();
  });

  it('finishes a hold released during startup once the recorder is ready', async () => {
    const voice = recorder();
    voice.down();
    voice.up(450);
    voice.up(500);
    await voice.ready();
    expect(voice.actions.stop).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('finishes once on an extra key even before the hold threshold (ready=%s)', async ready => {
    const voice = recorder();
    voice.down();
    if (ready) await voice.ready();
    voice.interrupt();
    voice.up(25);
    if (!ready) await voice.ready();
    expect(voice.actions.start).toHaveBeenCalledTimes(1);
    expect(voice.actions.stop).toHaveBeenCalledTimes(1);
    expect(voice.actions.cancel).not.toHaveBeenCalled();
    expect(voice.actions.active()).toBe(false);
  });

  it('stops an active hold immediately and cancels a pending start on focus loss', async () => {
    const voice = recorder();
    voice.down();
    await voice.ready();
    voice.up(450);
    expect(voice.actions.stop).toHaveBeenCalledTimes(1);
    voice.down();
    voice.cancel();
    await voice.ready();
    voice.up(800);
    expect(voice.actions.cancel).toHaveBeenCalledTimes(1);
    expect(voice.actions.stop).toHaveBeenCalledTimes(1);
  });
});
