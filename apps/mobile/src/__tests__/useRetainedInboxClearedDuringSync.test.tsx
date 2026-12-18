// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useRetainedInboxClearedDuringSync } from '@/session/useRetainedInboxClearedDuringSync';

const testEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
type Props = Parameters<typeof useRetainedInboxClearedDuringSync>[0];

function InboxClearedPreview(props: Props) {
  const retained = useRetainedInboxClearedDuringSync(props);
  return createElement('div', { 'data-testid': 'inbox-preview' }, retained ? 'retained' : 'not retained');
}

describe('useRetainedInboxClearedDuringSync', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const stable = { scope: 'device-a', eligible: true, syncing: false };
  const waiting = { ...stable, syncing: true };

  beforeEach(() => {
    testEnv.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    delete testEnv.IS_REACT_ACT_ENVIRONMENT;
  });

  function show(props: Props) {
    act(() => root.render(createElement(InboxClearedPreview, props)));
    return container.textContent;
  }

  it('requires an already settled empty inbox, not an empty first load', () => {
    expect(show(waiting)).toBe('not retained');
    expect(show(stable)).toBe('not retained');
    expect(show(waiting)).toBe('retained');
    expect(show(stable)).toBe('not retained');
    expect(show(waiting)).toBe('retained');
  });

  it('immediately forgets the previous view on the first scope change', () => {
    show(stable);
    expect(show({ ...waiting, scope: 'device-b' })).toBe('not retained');
    expect(show(waiting)).toBe('not retained');
    show({ ...stable, scope: 'device-b' });
    expect(show({ ...waiting, scope: 'device-b' })).toBe('retained');
  });

  it('does not restore a card that became ineligible during the same refresh', () => {
    show(stable);
    expect(show(waiting)).toBe('retained');
    expect(show({ ...waiting, eligible: false })).toBe('not retained');
    expect(show(waiting)).toBe('not retained');
    expect(show(stable)).toBe('not retained');
    expect(show(waiting)).toBe('retained');
  });
});
