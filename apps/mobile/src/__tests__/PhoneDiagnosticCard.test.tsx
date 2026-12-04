// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  enabled: false,
  openedAt: undefined as number | undefined,
  listeners: new Set<() => void>(),
  read: vi.fn(async () => '{"at":1,"args":["redacted"]}\n'),
  setEnabled: vi.fn(),
  upload: vi.fn(),
  enqueue: vi.fn(),
  resolve: vi.fn(),
  prepare: vi.fn(),
  dismiss: vi.fn(),
  file: { name: 'diagnostics.ndjson.gz', uri: 'file:///cache/diagnostics.ndjson.gz', exists: true, write: vi.fn(), delete: vi.fn() },
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    View: ({ children }: { children: ReactNode }) => createElement('div', {}, children),
    ActivityIndicator: () => null,
    AppState: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { label: string; disabled?: boolean; onPress: () => void } }) =>
    <button disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
}));
vi.mock('@/platform/chrome', () => ({
  NativeSwitch: ({ value, onValueChange, disabled }: { value: boolean; onValueChange: (value: boolean) => void; disabled?: boolean }) =>
    <input type="checkbox" checked={value} onChange={event => onValueChange(event.target.checked)} disabled={disabled} />,
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
  fontWeight: { regular: '400', medium: '500' },
  lineHeight: { body: 22, caption: 18, subtitle: 26 },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ getAccessToken: async () => 'test-token' }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'owner' }),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => ({ input: { enqueue: fixture.enqueue }, resolveInteraction: fixture.resolve }),
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({ uploadMobileAttachmentFromFile: fixture.upload }));
vi.mock('@/session/inputProjection', () => ({ buildQueuedTextMessage: fixture.prepare }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getSessions: () => [{ id: 'task', deviceLinkDeviceId: 'desktop', status: 'active' }],
    setInputProjection: vi.fn(), settleOptimisticInteractionDismiss: vi.fn(), dismissInteraction: fixture.dismiss,
  },
}));
vi.mock('@/debug/mobileDebugFiles', () => ({
  DEBUG_FILE_BYTES: 1024 * 1024, DEBUG_FILE_COUNT: 8, DEBUG_RETENTION_MS: 7 * 86400_000,
  readMobileDebugRange: fixture.read,
  createDiagnosticUploadFile: () => fixture.file,
}));
vi.mock('@/debug/localDiagnostics', () => ({
  diagnosticCardOpenedAt: () => fixture.openedAt,
  diagnosticsEnabled: () => fixture.enabled,
  hydrateDiagnostics: async () => {},
  flushDiagnostics: async () => {},
  setDiagnosticsEnabled: fixture.setEnabled,
  subscribeDiagnosticsRecording: (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => fixture.listeners.delete(listener);
  },
}));

import { PhoneDiagnosticCard } from '@/session/PhoneDiagnosticCard';

const requestId = 'fd0ce681-a7bb-4d0f-98f4-5e94aa954cc5';
const attachment = { id: 'file1', path: 'peer-attachment-reference', category: 'file' };
let container: HTMLDivElement;
let root: Root;
async function mount(revision = 1) {
  await act(async () => root.render(<PhoneDiagnosticCard deviceId="desktop" sessionId="task"
    item={{ request: { kind: 'phone_diagnostics', requestId, revision, purpose: 'Audio diagnostics', computerName: 'Computer' } }} />));
}
function button(label: string) {
  return [...container.querySelectorAll('button')].find(node => node.textContent === 'interaction.phoneDiagnostics.' + label)!;
}
async function click(label: string) {
  await act(async () => button(label).click());
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  fixture.enabled = false;
  fixture.openedAt = undefined;
  fixture.listeners.clear();
  fixture.setEnabled.mockImplementation(async (_value, card) => {
    fixture.enabled = true;
    fixture.openedAt = Date.now();
    expect(card.requestId).toBe(requestId);
    for (const listener of fixture.listeners) listener();
  });
  fixture.upload.mockResolvedValue(attachment);
  fixture.enqueue.mockResolvedValue({});
  fixture.resolve.mockResolvedValue({ accepted: true });
  fixture.prepare.mockImplementation((_session, text, _now, clientId, options) => ({ text, clientId, files: options.attachments }));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); });

// Unit: real card user actions (not source-text assertions). The existing
// input-handoff/card tests do not cover permission to record, upload, retry,
// current-task attachment delivery, or an in-place revision while uploading.
// Minimal inputs: disabled recording, refusal, or outstanding upload.
describe('phone diagnostic consent card', () => {
  it('only opens recording after user approval and never uploads merely by enabling', async () => {
    await mount();
    expect(fixture.setEnabled).not.toHaveBeenCalled();
    expect(fixture.upload).not.toHaveBeenCalled();
    await click('enable');
    expect(fixture.setEnabled).toHaveBeenCalledWith(true, { autoClose: true, requestId });
    expect(button('upload')).toBeDefined();
    expect(fixture.upload).not.toHaveBeenCalled();
    expect(fixture.resolve).not.toHaveBeenCalled();
  });
  it('allows refusing without reading or sending logs', async () => {
    await mount();
    await click('noThanks');
    expect(fixture.read).not.toHaveBeenCalled();
    expect(fixture.upload).not.toHaveBeenCalled();
    expect(fixture.resolve).toHaveBeenCalledWith(requestId, { kind: 'phone_diagnostics', action: 'declined' });
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
  });
  it('keeps the same upload in progress across a request update and sends one attachment message', async () => {
    fixture.enabled = true;
    let finishUpload!: (value: unknown) => void;
    fixture.upload.mockImplementationOnce(() => new Promise(resolve => { finishUpload = resolve; }));
    await mount();
    await click('upload');
    expect(button('upload').disabled).toBe(true);
    await mount(2);
    expect(button('upload').disabled).toBe(true);
    await click('upload');
    expect(fixture.upload).toHaveBeenCalledOnce();
    await act(async () => finishUpload(attachment));
    expect(fixture.prepare).toHaveBeenCalledWith(expect.objectContaining({ id: 'task' }), expect.any(String),
      expect.any(Date), 'phone-diagnostics:' + requestId, { attachments: [attachment] });
    expect(fixture.enqueue).toHaveBeenCalledWith('task', expect.objectContaining({ files: [attachment], durableDelivery: true }), expect.any(Object));
    expect(fixture.resolve).toHaveBeenCalledWith(requestId, { kind: 'phone_diagnostics', action: 'uploaded' });
    expect(fixture.file.delete).toHaveBeenCalledOnce();
  });
  it('offers a retry after a file transfer failure without sending an incomplete message', async () => {
    fixture.enabled = true;
    fixture.upload.mockRejectedValueOnce(new Error('offline'));
    await mount();
    await click('upload');
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.resolve).not.toHaveBeenCalled();
    await click('retry');
    expect(fixture.upload).toHaveBeenCalledTimes(2);
    expect(fixture.enqueue).toHaveBeenCalledOnce();
  });
});
