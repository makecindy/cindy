// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { OwnRelayCrossAccountNotice } from '../OwnRelayCrossAccountNotice';

function withRelayMode(mode: 'official' | 'self-hosted') {
  let changed: (state: { mode: string }) => void = () => {};
  Object.assign(window, { electronAPI: { selfHostedRelay: {
    command: vi.fn(async () => ({ state: { mode } })),
    onChanged: (cb: typeof changed) => { changed = cb; return () => {}; },
  } } });
  return { switchTo: (next: string) => act(async () => changed({ mode: next })) };
}

describe('OwnRelayCrossAccountNotice', () => {
  afterEach(() => cleanup());

  it('stays silent on the official route', async () => {
    withRelayMode('official');
    await act(async () => { render(<OwnRelayCrossAccountNotice feature="sharedTask" />); });
    expect(screen.queryByText('sharedTask.officialRelayNote')).toBeNull();
  });

  it('names the feature while the own relay is in use and follows a route change', async () => {
    const relay = withRelayMode('self-hosted');
    await act(async () => { render(<OwnRelayCrossAccountNotice feature="providerShare" />); });
    expect(screen.getByText('providerShare.officialRelayNote')).toBeTruthy();
    await relay.switchTo('official');
    expect(screen.queryByText('providerShare.officialRelayNote')).toBeNull();
  });
});
