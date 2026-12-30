import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __resetInputDeviceActionsForTests,
  dispatchInputDeviceAction,
  subscribeInputDeviceAction,
} from '../inputDeviceActions';

describe('inputDeviceActions', () => {
  afterEach(() => {
    __resetInputDeviceActionsForTests();
  });

  it('lets the newest subscriber consume a command first', () => {
    const older = vi.fn(() => true);
    const newer = vi.fn(() => true);
    subscribeInputDeviceAction(older);
    subscribeInputDeviceAction(newer);

    dispatchInputDeviceAction({ type: 'command', commandId: 'forkTask' });

    expect(newer).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
  });

  it('lets a card consume a command before subscribers registered later', () => {
    const card = vi.fn(() => true);
    const composer = vi.fn(() => true);
    const unsubscribe = subscribeInputDeviceAction(card, { card: true });
    subscribeInputDeviceAction(composer);

    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.submit' });
    expect(card).toHaveBeenCalledOnce();
    expect(composer).not.toHaveBeenCalled();

    unsubscribe();
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.submit' });
    expect(card).toHaveBeenCalledOnce();
    expect(composer).toHaveBeenCalledOnce();
  });

  it('continues to older subscribers when the newer one declines', () => {
    const older = vi.fn(() => true);
    const newer = vi.fn(() => false);
    subscribeInputDeviceAction(older);
    subscribeInputDeviceAction(newer);

    dispatchInputDeviceAction({ type: 'command', commandId: 'copyConversationMarkdown' });

    expect(newer).toHaveBeenCalledOnce();
    expect(older).toHaveBeenCalledOnce();
  });
});
