// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import { useMobileLocalAttachments, type UseMobileLocalAttachmentsResult } from '@/session/useMobileLocalAttachments';

const runtime = vi.hoisted(() => ({
  platform: 'android',
  files: new Map<string, number>(),
  statFailure: null as Error | null,
  statGate: null as Promise<void> | null,
  pick: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return runtime.platform; } } }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({
  requestCameraPermissionsAsync: async () => ({ granted: true }),
  launchCameraAsync: runtime.pick,
  launchImageLibraryAsync: runtime.pick,
  VideoExportPreset: { Passthrough: 0 },
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  getInfoAsync: async (uri: string) => {
    if (uri.startsWith('file:///cache/ImagePicker/')) {
      await runtime.statGate;
      if (runtime.statFailure) throw runtime.statFailure;
    }
    const size = runtime.files.get(uri);
    return size === undefined ? { exists: false, isDirectory: false } : { exists: true, isDirectory: false, size };
  },
  copyAsync: async ({ from, to }: { from: string; to: string }) => { runtime.files.set(to, runtime.files.get(from)!); },
  deleteAsync: async () => undefined,
}));
vi.mock('@/api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/client')>(), apiFetchRaw: runtime.apiFetch,
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  retainComposerAttachmentFile: async (_owner: string, id: string) => `file:///stage/${id}`,
}));
vi.mock('@/session/sentAttachmentThumbStore', () => ({
  getSentAttachmentThumbUri: () => null,
  registerSentAttachmentThumb: async () => undefined,
}));
vi.mock('@/debug/structuredDiagnosticEvents', () => ({ recordMediaUploadFailureDiagnostic: vi.fn() }));

const sentSizes: number[] = [];
const options = {
  attachmentScopeKey: 'session-a',
  getAccessToken: async () => 'token',
  getAttachmentCount: () => 0,
  onUploaded: vi.fn(),
  onError: vi.fn(),
  onPicked: vi.fn(),
};
let root: Root;
let local!: UseMobileLocalAttachmentsResult;
let removeTransport: (() => void) | undefined;

function Harness({ scope }: { scope: string }) {
  local = useMobileLocalAttachments({ ...options, attachmentScopeKey: scope });
  return null;
}

function pickCopied(name: string, mimeType: string, reported: number, copied: number, type = 'image') {
  const uri = `file:///cache/ImagePicker/${name}`;
  runtime.files.set(uri, copied);
  runtime.pick.mockResolvedValue({ canceled: false, assets: [
    { type, uri, fileName: name, mimeType, fileSize: reported, width: 32, height: 32 },
  ] });
  return uri;
}

async function addAndSettle(source: 'library' | 'camera' = 'library') {
  let result: { failedCount: number; abandoned: boolean } | undefined;
  await act(async () => {
    await local.addImages(source);
    result = await local.waitForPendingUploads();
  });
  return result;
}

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setMobileAuthOwner('alice');
  runtime.files.clear();
  runtime.statFailure = null;
  runtime.statGate = null;
  sentSizes.length = 0;
  vi.clearAllMocks();
  removeTransport = installMobileAgentNetMedia({
    available: () => true,
    requiresEncryption: () => false,
    upload: async ({ size }) => {
      sentSizes.push(size);
      return { key: 'agent-net-v3/picked-fixture', sha256: 'a'.repeat(64) };
    },
  });
  root = createRoot(document.createElement('div'));
  act(() => root.render(<Harness scope="session-a" />));
});
afterEach(() => {
  act(() => root.unmount());
  removeTransport?.();
  setMobileDebugSink(undefined);
});

it.each([
  ['small JPEG', 'photo.jpg', 'image/jpeg', 'image', 'library'],
  ['PNG', 'still.png', 'image/png', 'image', 'library'],
  ['GIF', 'loop.gif', 'image/gif', 'image', 'library'],
  ['video', 'clip.mp4', 'video/mp4', 'video', 'library'],
  ['camera JPEG', 'shot.jpg', 'image/jpeg', 'image', 'camera'],
] as const)('uploads an uncompressed %s with its copied size when the system record differs', async (_label, name, mimeType, type, source) => {
  pickCopied(name, mimeType, 2000, 1500, type);
  expect(await addAndSettle(source)).toEqual({ failedCount: 0, abandoned: false });
  expect(sentSizes).toEqual([1500]);
  expect(options.onUploaded).toHaveBeenCalledWith(
    expect.objectContaining({ name, size: 1500 }), expect.objectContaining({ size: 1500 }), expect.any(String),
  );
});

it('applies the upload limit to the copied size instead of a smaller system record', async () => {
  removeTransport?.();
  pickCopied('huge.gif', 'image/gif', 2000, 1024 ** 4);
  expect(await addAndSettle()).toEqual({ failedCount: 1, abandoned: false });
  expect(options.onError).toHaveBeenLastCalledWith(expect.stringMatching(/GB/), expect.any(Object));
  expect(runtime.apiFetch).not.toHaveBeenCalled();
  expect(options.onUploaded).not.toHaveBeenCalled();
});

it('keeps the system record and logs a controlled warning when the copied size cannot be read', async () => {
  const log = vi.fn();
  setMobileDebugSink(log);
  const uri = pickCopied('photo.jpg', 'image/jpeg', 1500, 1500);
  runtime.statFailure = Object.assign(new Error(`Cannot read ${uri}`), { code: 'ERR_FILESYSTEM_CANNOT_READ' });
  expect(await addAndSettle()).toEqual({ failedCount: 0, abandoned: false });
  expect(sentSizes).toEqual([1500]);
  const warnings = log.mock.calls.filter(([level]) => level === 'warn');
  expect(warnings).toEqual([
    ['warn', 'files', ['picked file size unavailable', { stage: 'stat', code: 'ERR_FILESYSTEM_CANNOT_READ' }]],
  ]);
});

it('hands off every picked image when sending starts while copied sizes are still being read', async () => {
  const names = ['one.png', 'two.png', 'three.png', 'four.png'];
  const assets = names.map((name, index) => {
    const uri = `file:///cache/ImagePicker/${name}`;
    runtime.files.set(uri, 1500 + index);
    return { type: 'image', uri, fileName: name, mimeType: 'image/png', fileSize: 2000, width: 32, height: 32 };
  });
  runtime.pick.mockResolvedValue({ canceled: false, assets });
  let releaseStat!: () => void;
  runtime.statGate = new Promise((resolve) => { releaseStat = resolve; });
  let picking!: Promise<void>;
  await act(async () => { picking = local.addImages('library'); });
  const handoff = await local.beginOutboxAttachmentHandoff();
  const prepared = handoff.prepare();
  await act(async () => {
    releaseStat();
    await picking;
  });
  expect((await prepared).map(({ source }) => [source.name, source.size])).toEqual([
    ['one.png', 1500], ['two.png', 1501], ['three.png', 1502], ['four.png', 1503],
  ]);
  await act(async () => { handoff.release(true); });
  expect(local.pendingUploads).toEqual([]);
});
