// @vitest-environment jsdom
import { buildAgentNetSharingInvitation } from '@cindy/agent-net/portable';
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

  it('follows the provider invitation even when the local relay differs or changes', async () => {
    const relay = withRelayMode('official');
    const link = (v: 2 | 3) => buildAgentNetSharingInvitation({
      v, kind: 'provider-share', networkId: 'private:demo', rootPublicKey: 'A'.repeat(43),
      resourceId: 'share-id', hostDeviceId: 'host-id', invitation: 'B'.repeat(43), region: 'global',
    }, 'https://relay.example');
    const notice = (value: string) => <OwnRelayCrossAccountNotice feature="providerShare" link={value} />;
    const { rerender } = render(notice(link(3)));
    expect(await screen.findByText('providerShare.privateDeviceNote')).toBeTruthy();
    await relay.switchTo('self-hosted');
    expect(screen.getByText('providerShare.privateDeviceNote')).toBeTruthy();
    expect(screen.queryByText('providerShare.officialRelayNote')).toBeNull();
    rerender(notice(link(2)));
    expect(screen.queryByText('providerShare.privateDeviceNote')).toBeNull();
    expect(screen.getByText('providerShare.officialRelayNote')).toBeTruthy();
    await relay.switchTo('official');
    rerender(notice('invalid'));
    expect(screen.queryByText('providerShare.privateDeviceNote')).toBeNull();
  });

  it('names the feature while the own relay is in use and follows a route change', async () => {
    const relay = withRelayMode('self-hosted');
    await act(async () => { render(<OwnRelayCrossAccountNotice feature="providerShare" />); });
    expect(screen.getByText('providerShare.officialRelayNote')).toBeTruthy();
    await relay.switchTo('official');
    expect(screen.queryByText('providerShare.officialRelayNote')).toBeNull();
  });
});
