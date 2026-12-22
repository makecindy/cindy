// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import { __resetIncomingShareForTest, currentIncomingShareBatch, selectIncomingShareDestination } from '@/session/incomingShare';
import { setMobileAuthOwner, __testing as ownerTesting } from '@/auth/authOwnerGeneration';

const native = vi.hoisted(() => ({
  readSnapshot: vi.fn(), readSnapshotAsync: vi.fn(), clearSnapshot: vi.fn(), discardSnapshot: vi.fn(), getShareContainerUri: vi.fn(),
}));
const fs = vi.hoisted(() => {
  const listings = new Map<string, Array<{ uri: string; name: string }> | Error>();
  const ages = new Map<string, number>();
  class Directory {
    uri: string;
    constructor(parent: string | Directory, name?: string) {
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}${name ? `/${name}` : ''}`;
    }
    get name() { return this.uri.split('/').at(-1)!; }
    list() {
      const value = listings.get(this.uri);
      if (!value || value instanceof Error) throw value ?? new Error('unavailable');
      return value;
    }
    info() { return { creationTime: ages.get(this.uri), modificationTime: ages.get(this.uri) }; }
  }
  return { Directory, listings, ages, reclaim: vi.fn<(uri: string) => Promise<void>>(), root: new Directory('file:///group') };
});
const app = vi.hoisted(() => ({
  resolveResumeSource: vi.fn(), navigate: vi.fn(),
  auth: { initialized: true, isAuthenticated: true, user: { id: 'account-a' }, getAccessToken: async () => 'token' },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => native }));
vi.mock('expo-file-system', () => ({ Directory: fs.Directory, Paths: { appleSharedContainers: { sharing: fs.root } } }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: fs.reclaim }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => undefined } }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
  Linking: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ navigate: app.navigate }), useSegments: () => [], useIsFocused: () => true,
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => app.auth }));
vi.mock('@/session/mobileSessionResume', () => ({
  resolveResumeSource: (...args: unknown[]) => app.resolveResumeSource(...args),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/session/pastedImageAttachment', () => ({ resolvePastedImageAsset: vi.fn() }));

const day = 24 * 60 * 60 * 1000;
const week = 7 * day;
const shareDirectory = new fs.Directory(`${fs.root.uri}/cindy-share-12345678-1234-1234-1234-123456789abc`);
const fileUri = `${shareDirectory.uri}/report.pdf`;
const legacySlot = JSON.stringify([{ type: 'file', value: fileUri }]);
const timedSlot = (age: number) => JSON.stringify({
  version: 1, id: 'timed-share', createdAt: Date.now() - age, payloads: [{ type: 'file', value: fileUri }],
});
const appendText = vi.fn(), enqueueUploads = vi.fn(), onError = vi.fn();
let bridge: Root;
let composer: Root;

function shareCopy(age: number) {
  fs.listings.set(fs.root.uri, [shareDirectory]);
  fs.listings.set(shareDirectory.uri, [{ uri: fileUri, name: 'report.pdf' }]);
  fs.ages.set(shareDirectory.uri, Date.now() - age);
}
async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { await vi.dynamicImportSettled(); });
}
async function coldStart() {
  await act(async () => { bridge.render(createElement(IncomingShareBridge)); await vi.dynamicImportSettled(); });
  await settle();
}
function Composer({ destination }: { destination: string }) {
  useIncomingShareComposer({
    destination, ready: true, attachmentCount: 0, appendText, enqueueUploads, onError, getPendingUploadCount: () => 0,
  });
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  fs.listings.clear(); fs.ages.clear();
  ownerTesting.reset(); setMobileAuthOwner('account-a'); __resetIncomingShareForTest();
  native.readSnapshotAsync.mockReset().mockResolvedValue(null);
  native.readSnapshot.mockReset().mockReturnValue(null);
  native.clearSnapshot.mockReset().mockReturnValue(true);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  bridge = createRoot(document.createElement('div')); composer = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(() => bridge.unmount()); await act(() => composer.unmount()); __resetIncomingShareForTest();
});

it('drops a stale timestamp-less copy before it can suppress the restore or reach the composer, and still sweeps after the resolve', async () => {
  shareCopy(8 * week);
  native.readSnapshotAsync.mockResolvedValue(legacySlot);
  await coldStart();
  expect(app.resolveResumeSource.mock.calls).toEqual([['share', false]]);
  expect(app.resolveResumeSource.mock.invocationCallOrder[0]).toBeLessThan(fs.reclaim.mock.invocationCallOrder[0]!);
  expect(currentIncomingShareBatch()).toBeNull();
  expect(app.navigate).not.toHaveBeenCalled();
  expect(native.clearSnapshot).toHaveBeenCalledExactlyOnceWith(legacySlot);
  expect(fs.reclaim).toHaveBeenCalledExactlyOnceWith(shareDirectory.uri, { idempotent: true });
  await act(async () => { composer.render(createElement(Composer, { destination: 'chosen' })); });
  expect(enqueueUploads).not.toHaveBeenCalled();
  expect(appendText).not.toHaveBeenCalled();
});

it('keeps a fresh timestamp-less copy working end to end: the restore is cancelled, the chooser opens and the composer uploads the file', async () => {
  shareCopy(6 * day);
  native.readSnapshotAsync.mockResolvedValue(legacySlot);
  await coldStart();
  const batch = currentIncomingShareBatch();
  expect(batch?.payloads.map((payload) => payload.contentUri)).toEqual([fileUri]);
  expect(app.resolveResumeSource.mock.calls.length).toBeGreaterThan(0);
  expect(app.resolveResumeSource.mock.calls.every((call) => call[0] === 'share' && call[1] === true)).toBe(true);
  expect(app.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
  expect(fs.reclaim).not.toHaveBeenCalled();
  expect(selectIncomingShareDestination(batch!.id, 'chosen')).toBe(true);
  await act(async () => { composer.render(createElement(Composer, { destination: 'chosen' })); });
  expect(enqueueUploads).toHaveBeenCalledOnce();
  expect(enqueueUploads.mock.calls[0]![0]).toEqual([
    expect.objectContaining({ uri: fileUri, name: 'report.pdf', incomingShareOrder: { batchId: batch!.id, index: 0 } }),
  ]);
});

it('leaves a timestamped snapshot to its own timestamp: a fresh one is staged and the sweep leaves its directory alone', async () => {
  shareCopy(6 * day);
  native.readSnapshotAsync.mockResolvedValue(timedSlot(0));
  await coldStart();
  expect(currentIncomingShareBatch()?.id).toBe('timed-share');
  expect(app.navigate).toHaveBeenCalledExactlyOnceWith('/incoming-share');
  expect(fs.reclaim).not.toHaveBeenCalled();
});

it('leaves a timestamped snapshot to its own timestamp: one past its thirty minutes is discarded without touching the restore', async () => {
  const slot = timedSlot(31 * 60 * 1000);
  shareCopy(6 * day);
  native.readSnapshotAsync.mockResolvedValue(slot);
  await coldStart();
  expect(currentIncomingShareBatch()).toBeNull();
  expect(app.resolveResumeSource.mock.calls).toEqual([['share', false]]);
  expect(app.navigate).not.toHaveBeenCalled();
  expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(slot);
});
