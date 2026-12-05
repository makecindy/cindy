// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  enabled: false,
  openedAt: undefined as number | undefined,
  listeners: new Set<() => void>(),
  read: vi.fn(),
  appStateListeners: new Set<(state: string) => void>(),
  setEnabled: vi.fn(),
  upload: vi.fn(),
  enqueue: vi.fn(),
  resolve: vi.fn(),
  prepare: vi.fn(),
  dismiss: vi.fn(),
  messages: [] as { role: string; clientId: string }[],
  file: { name: 'diagnostics.ndjson.gz', uri: 'file:///cache/diagnostics.ndjson.gz', exists: true, open: vi.fn(), delete: vi.fn() },
  writeBytes: vi.fn(),
  closeFile: vi.fn(),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    View: ({ children, accessibilityLabel }: { children: ReactNode; accessibilityLabel?: string }) => createElement('div', { 'aria-label': accessibilityLabel }, children),
    Pressable: ({ children, onPress, disabled }: { children: ReactNode; onPress?: () => void; disabled?: boolean }) =>
      createElement('button', { onClick: onPress, disabled }, children),
    ActivityIndicator: () => null,
    AppState: { addEventListener: (_event: string, listener: (state: string) => void) => {
      fixture.appStateListeners.add(listener);
      return { remove: () => fixture.appStateListeners.delete(listener) };
    } },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/components/MobilePrimitives', () => ({
  StatusDot: () => null,
  MainWindowActionButton: ({ action }: { action: { label: string; disabled?: boolean; onPress: () => void } }) =>
    <button disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
}));
vi.mock('lucide-react-native', () => ({ ChevronDown: () => null }));
vi.mock('@/platform/chrome', async () => {
  const { cloneElement, useState } = await import('react');
  return {
  usesNativePullDownMenu: () => true,
  showActionMenu: vi.fn(),
  NativePullDownMenu: ({ children, actions, disabled, onAction }: {
    children: import('react').ReactElement<{ onPress?: () => void }>;
    actions: { id: string; title: string; state: string }[];
    disabled: boolean; onAction: (id: string) => void;
  }) => {
    const [open, setOpen] = useState(false);
    return <div>{cloneElement(children, { onPress: () => setOpen(true) })}
      {open && !disabled && actions.map(action => <button key={action.id} role="menuitemradio"
        aria-checked={action.state === 'on'} onClick={() => { setOpen(false); onAction(action.id); }}>{action.title}</button>)}
    </div>;
  },
  NativeSwitch: ({ value, onValueChange, disabled }: { value: boolean; onValueChange: (value: boolean) => void; disabled?: boolean }) =>
    <input type="checkbox" checked={value} onChange={event => onValueChange(event.target.checked)} disabled={disabled} />,
  };
});
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: (colors: object) => unknown) => factory({}),
  fontWeight: { regular: '400', medium: '500' },
  lineHeight: { body: 22, caption: 18, bodySmall: 20 },
}));
vi.mock('react-i18next', async () => {
  const { default: locale } = await import('@/i18n/locales/zh-CN/interaction.json');
  return { useTranslation: () => ({ t: (key: string, values?: { time?: string }) => {
    const name = key.split('.').pop() as keyof typeof locale.phoneDiagnostics;
    if (name.startsWith('message') || name === 'fileName') {
      return locale.phoneDiagnostics[name].replace('{{time}}', values?.time ?? '');
    }
    return key;
  } }) };
});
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
    getMessages: () => fixture.messages,
    setInputProjection: vi.fn(), settleOptimisticInteractionDismiss: vi.fn(), dismissInteraction: fixture.dismiss,
  },
}));
vi.mock('@/debug/mobileDebugFiles', () => ({
  DEBUG_FILE_BYTES: 1024 * 1024, DEBUG_FILE_COUNT: 8, DEBUG_RETENTION_MS: 7 * 86400_000,
  compressMobileDebugRange: fixture.read,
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
  fixture.messages = [];
  fixture.openedAt = undefined;
  fixture.listeners.clear();
  fixture.appStateListeners.clear();
  fixture.file.open.mockReturnValue({ writeBytes: fixture.writeBytes, close: fixture.closeFile });
  fixture.writeBytes.mockResolvedValue(undefined);
  fixture.read.mockImplementation(async (_since, _until, options) => {
    await options?.onChunk?.(new Uint8Array([1, 2, 3]));
    return 3;
  });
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
    expect(button('reproducedUpload')).toBeDefined();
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
  // Unit: a lost decline receipt must keep the original consent action visible so
  // the user can meaningfully retry without accidentally starting an upload.
  it.each([false, true])('keeps the decline label after a network failure (recording=%s)', async enabled => {
    fixture.enabled = enabled;
    fixture.resolve.mockRejectedValueOnce(new Error('offline'));
    await mount();
    const label = enabled ? 'noUpload' : 'noThanks';
    await click(label);
    expect(button(label)).toBeDefined();
    expect(button('retry')).toBeUndefined();
    expect(container.textContent).toContain('interaction.phoneDiagnostics.failed');
    expect(fixture.dismiss).not.toHaveBeenCalled();
    await click(label);
    expect(fixture.resolve).toHaveBeenCalledTimes(2);
    expect(fixture.upload).not.toHaveBeenCalled();
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
  });
  it('keeps the same upload in progress across a request update and sends one attachment message', async () => {
    fixture.enabled = true;
    let finishUpload!: (value: unknown) => void;
    fixture.upload.mockImplementationOnce(() => new Promise(resolve => { finishUpload = resolve; }));
    await mount();
    await click('upload');
    expect(button('upload').disabled).toBe(true);
    expect(button('recent').disabled).toBe(true);
    expect(container.textContent).toContain('interaction.phoneDiagnostics.uploading');
    expect(container.textContent).not.toContain('interaction.phoneDiagnostics.estimateSize');
    await mount(2);
    expect(button('upload').disabled).toBe(true);
    await click('upload');
    expect(fixture.upload).toHaveBeenCalledOnce();
    expect(fixture.writeBytes).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
    expect(fixture.closeFile).toHaveBeenCalledOnce();
    await act(async () => finishUpload(attachment));
    expect(fixture.prepare).toHaveBeenCalledWith(expect.objectContaining({ id: 'task' }), '手机诊断日志（最近 30 分钟）',
      expect.any(Date), 'phone-diagnostics:' + requestId, { attachments: [attachment] });
    expect(fixture.enqueue).toHaveBeenCalledWith('task', expect.objectContaining({ files: [attachment], durableDelivery: true }), expect.any(Object));
    expect(fixture.resolve).toHaveBeenCalledWith(requestId, { kind: 'phone_diagnostics', action: 'uploaded' });
    expect(fixture.file.delete).toHaveBeenCalledOnce();
  });

  // Unit: the redesigned card's real choices must control both the uploaded
  // range and the visible message/filename. Existing tests only checked that
  // an attachment arrived, not that its label reflected the user's consent.
  it.each([
    { range: 'recent', elapsed: 30 * 60_000, message: '手机诊断日志（最近 30 分钟）' },
    { range: 'all', elapsed: 7 * 86400_000, message: '手机诊断日志（全部记录）' },
    { range: 'opened', elapsed: 1234, message: '手机诊断日志（开启记录以来）' },
  ])('uses the selected $range range and a readable local-time attachment name', async ({ range, elapsed, message }) => {
    const timestamp = new Date(2026, 11, 4, 15, 30).getTime();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(timestamp);
    fixture.enabled = true;
    fixture.openedAt = range === 'opened' ? timestamp - elapsed : undefined;
    // Immediately after enabling, estimation may still be pending. The upload
    // action must not require users to wait for an estimate or reproduce timer.
    if (range === 'opened') fixture.read.mockImplementationOnce(() => new Promise(() => {}));
    try {
      await mount();
      if (range === 'all') {
        await click('recent');
        const choices = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
        expect(choices[0].getAttribute('aria-checked')).toBe('true');
        await act(async () => choices[1].click());
        expect(button('all')).toBeDefined();
      }
      const action = range === 'opened' ? 'reproducedUpload' : 'upload';
      expect(button(action).disabled).toBe(false);
      await click(action);
      expect(fixture.read).toHaveBeenLastCalledWith(timestamp - elapsed, timestamp,
        expect.objectContaining({ onChunk: expect.any(Function) }));
      expect(fixture.upload).toHaveBeenCalledWith(
        { name: '手机诊断日志 12-04 15.30.ndjson.gz', size: 3, mimeType: 'application/gzip' },
        fixture.file.uri, expect.any(Object));
      expect(fixture.enqueue).toHaveBeenCalledWith('task', expect.objectContaining({ text: message, files: [attachment] }), expect.any(Object));
    } finally { clock.mockRestore(); }
  });
  it('refreshes the estimate at most once per 30 seconds on foreground transitions', async () => {
    fixture.enabled = true;
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const activate = async () => act(async () => {
      for (const listener of fixture.appStateListeners) listener('active');
    });
    try {
      await mount();
      expect(fixture.read).toHaveBeenCalledOnce();
      await activate();
      now.mockReturnValue(129_999);
      await activate();
      expect(fixture.read).toHaveBeenCalledOnce();
      now.mockReturnValue(130_000);
      await activate();
      expect(fixture.read).toHaveBeenCalledTimes(2);
    } finally { now.mockRestore(); }
  });
  // A restarted desktop can explicitly answer that the request no longer exists.
  // The card must disappear rather than offer an impossible retry, regardless
  // of whether a durable attachment message was already accepted.
  it.each(['declined', 'uploaded'] as const)('closes a stale request after %s', async action => {
    fixture.enabled = action === 'uploaded';
    fixture.resolve.mockResolvedValueOnce({ accepted: false });
    await mount();
    await click(action === 'uploaded' ? 'upload' : 'noThanks');
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
    expect(button('retry')).toBeUndefined();
    expect(fixture.enqueue).toHaveBeenCalledTimes(action === 'uploaded' ? 1 : 0);
  });
  it('retries only the lost terminal receipt, without sending the attachment again', async () => {
    fixture.enabled = true;
    fixture.resolve.mockRejectedValueOnce(new Error('offline'));
    fixture.resolve.mockResolvedValueOnce({ accepted: false });
    await mount();
    await click('upload');
    expect(button('retry')).toBeDefined();
    expect(fixture.dismiss).not.toHaveBeenCalled();
    await click('retry');
    expect(fixture.upload).toHaveBeenCalledOnce();
    expect(fixture.enqueue).toHaveBeenCalledOnce();
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
  });
  // Unit: a lost durable enqueue receipt followed by the host transcript
  // push must not cause a second upload or enqueue on the user's retry.
  it('settles an accepted message after its enqueue receipt is lost', async () => {
    fixture.enabled = true;
    fixture.enqueue.mockRejectedValueOnce(new Error('Durable input was cancelled'));
    await mount();
    await click('upload');
    expect(button('retry')).toBeDefined();
    expect(fixture.resolve).not.toHaveBeenCalled();
    fixture.messages.push({ role: 'user', clientId: 'phone-diagnostics:' + requestId });
    await click('retry');
    expect(fixture.upload).toHaveBeenCalledOnce();
    expect(fixture.enqueue).toHaveBeenCalledOnce();
    expect(fixture.resolve).toHaveBeenCalledWith(requestId, { kind: 'phone_diagnostics', action: 'uploaded' });
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
  });

  // Unit: decline can fail while the initial estimate is outstanding. The
  // original estimate must still settle so the user can choose upload.
  it('keeps an ongoing estimate when declining fails', async () => {
    fixture.enabled = true;
    let finishEstimate!: (bytes: number) => void;
    fixture.read.mockImplementationOnce((_since, _until, options) => new Promise((resolve, reject) => {
      finishEstimate = resolve;
      options.signal.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
    fixture.resolve.mockRejectedValueOnce(new Error('offline'));
    await mount();
    expect(button('upload').disabled).toBe(true);
    await click('noUpload');
    expect(container.textContent).toContain('interaction.phoneDiagnostics.failed');
    await act(async () => finishEstimate(1024));
    expect(button('upload').disabled).toBe(false);
    await click('upload');
    expect(fixture.enqueue).toHaveBeenCalledOnce();
    expect(fixture.dismiss).toHaveBeenCalledWith('task', requestId);
  });

  it('offers a retry after a file transfer failure without sending an incomplete message', async () => {
    fixture.enabled = true;
    fixture.upload.mockRejectedValueOnce(new Error('offline'));
    await mount();
    await click('upload');
    expect(fixture.enqueue).not.toHaveBeenCalled();
    expect(fixture.resolve).not.toHaveBeenCalled();
    expect(container.textContent).toContain('interaction.phoneDiagnostics.failed');
    expect(container.textContent).not.toContain('interaction.phoneDiagnostics.estimateSize');
    await click('retry');
    expect(fixture.upload).toHaveBeenCalledTimes(2);
    expect(fixture.enqueue).toHaveBeenCalledOnce();
  });
});
