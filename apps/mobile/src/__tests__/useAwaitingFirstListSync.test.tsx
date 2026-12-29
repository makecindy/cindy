// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inboxFooterKind } from '@/session/homeFooterHints';
import { useAwaitingFirstListSync } from '@/session/useAwaitingFirstListSync';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type State = 'syncing' | 'failed';
interface Home {
  scope: string;
  scopeChanging: boolean;
  deviceIds: readonly string[];
  states: Readonly<Record<string, State>>;
  pendingCount: number;
}

const owned = new Set<string>();
let host: HTMLDivElement;
let root: Root;
let home: Home;

function InboxFooter({ scope, scopeChanging, deviceIds, states, pendingCount }: Home) {
  const loading = useAwaitingFirstListSync({
    scope, scopeChanging, deviceIds, ownedDeviceIds: owned, connectionStates: states,
  });
  const kind = inboxFooterKind({
    pendingCount, collapsed: false, loading, narrowFiltered: false,
    hints: { menu: {}, hideTaskSuggestions: false, hideInboxCleared: false },
  });
  return kind === 'cleared' ? <div data-artwork /> : null;
}
function render(patch: Partial<Home>) {
  home = { ...home, ...patch };
  act(() => root.render(<InboxFooter {...home} />));
  return host.querySelector('[data-artwork]');
}

beforeEach(() => {
  owned.clear();
  home = { scope: 'all', scopeChanging: false, deviceIds: ['mac'], states: {}, pendingCount: 0 };
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe('inbox cleared artwork while task lists sync', () => {
  it('stays mounted when completing the last task makes the same computer sync again', () => {
    owned.add('mac');
    expect(render({ states: {}, pendingCount: 1 })).toBeNull();
    const artwork = render({ pendingCount: 0 });
    expect(artwork).not.toBeNull();
    const repeatSyncs: Record<string, State>[] = [{ mac: 'syncing' }, {}, { mac: 'syncing' }, { mac: 'failed' }, { mac: 'syncing' }];
    for (const states of repeatSyncs) expect(render({ states })).toBe(artwork);
  });

  it('appears at once when the last task is completed during a repeat sync', () => {
    owned.add('mac');
    render({ states: {}, pendingCount: 1 });
    render({ states: { mac: 'syncing' } });
    expect(render({ pendingCount: 0 })).not.toBeNull();
  });

  it('waits for the first list from every computer, including one that joins later', () => {
    expect(render({})).toBeNull();
    owned.add('mac');
    expect(render({ states: { mac: 'syncing' } })).toBeNull();
    expect(render({ states: {} })).not.toBeNull();
    expect(render({ deviceIds: ['mac', 'studio'] })).toBeNull();
    owned.add('studio');
    expect(render({ states: { studio: 'syncing' } })).toBeNull();
    expect(render({ states: { mac: 'syncing' } })).not.toBeNull();
  });

  it('waits for the first list again when a computer leaves the scope and rejoins', () => {
    owned.add('mac');
    owned.add('studio');
    expect(render({ deviceIds: ['mac', 'studio'], states: {} })).not.toBeNull();
    expect(render({ deviceIds: ['mac'] })).not.toBeNull();
    owned.delete('studio');
    expect(render({ deviceIds: ['mac', 'studio'] })).toBeNull();
    owned.add('studio');
    expect(render({ states: { studio: 'syncing' } })).toBeNull();
    expect(render({ states: {} })).not.toBeNull();
  });

  it('waits again after switching the list scope even while the old states still read idle (no entry)', () => {
    owned.add('mac');
    expect(render({ states: {} })).not.toBeNull();
    expect(render({ scope: 'other', scopeChanging: true })).toBeNull();
    expect(render({ scopeChanging: false, states: { mac: 'syncing' } })).toBeNull();
    expect(render({ states: {} })).not.toBeNull();
  });
});
