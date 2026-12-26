// @vitest-environment jsdom
import type { PeerAppUpdateStatus } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayBeOwnDownload, peerUpdateStore, probePeerUpdate, startPeerUpdate, type PeerUpdateEntry } from '../peerAppUpdate';

const OLD = '0.1.186';
const LATEST = '0.1.193';
const downloading: PeerAppUpdateStatus = {
  version: 1, state: 'downloading', currentVersion: OLD, targetVersion: LATEST,
};
const waitsItself = { idleInstallSupported: true, idleBlockedBy: null, busy: false } as const;

describe('what is known about updates on another computer', () => {
  let status: PeerAppUpdateStatus;
  let questions = 0;
  const entry = () => peerUpdateStore.getSnapshot().entries.get('mini');
  const isUnclear = (candidate: PeerUpdateEntry | undefined) =>
    candidate?.kind === 'updating' && mayBeOwnDownload(candidate);

  beforeEach(() => {
    vi.useFakeTimers();
    questions = 0;
    vi.stubGlobal('electronAPI', {
      selfHostedRelay: {
        command: async ({ request }: { request: { action: string } }) => {
          if (request.action === 'install') {
            const accepted = { version: 1, accepted: true, state: 'downloading', targetVersion: LATEST };
            return { peerUpdate: { ok: true, result: accepted } };
          }
          questions += 1;
          return { peerUpdate: { ok: true, result: status } };
        },
      },
    });
  });

  afterEach(() => {
    peerUpdateStore.resetForTest();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('still offers an update that the computer downloads on its own', async () => {
    status = { ...downloading, ...waitsItself, busy: true, activeTaskCount: 2, idleBlockedBy: 'tasks' };
    await expect(probePeerUpdate('mini')).resolves.toMatchObject({
      kind: 'available', targetVersion: LATEST, ready: false, busy: true, activeTaskCount: 2, idleBlockedBy: 'tasks',
    });
  });

  it('follows an accepted update and stops once that is called off there', async () => {
    status = { ...downloading, ...waitsItself, installing: true };
    await startPeerUpdate('mini', LATEST, OLD);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(entry()).toMatchObject({ kind: 'updating', installing: true });
    status = { ...downloading, ...waitsItself };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(entry()).toMatchObject({ kind: 'available', ready: false });
    const asked = questions;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(questions).toBe(asked);
  });

  it('cannot tell who started a download on an older computer unless it was started from here', async () => {
    status = downloading;
    expect(isUnclear(await probePeerUpdate('mini'))).toBe(true);
    await startPeerUpdate('mini', LATEST, OLD);
    expect(isUnclear(entry())).toBe(false);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(entry()).toMatchObject({ kind: 'updating', installing: true });
  });
});
