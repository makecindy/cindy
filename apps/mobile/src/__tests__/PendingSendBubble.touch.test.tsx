// @vitest-environment jsdom
import { act, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GestureResponderEvent } from 'react-native';
import type { MenuAction } from '@react-native-menu/menu';
import { beginOutboxUpload } from '@/session/outboxUploadProgress';
import { PendingSendBubble, type PendingSendBubbleActions } from '@/session/PendingSendBubble';
import { MessageBodyText } from '@/session/ShareMessageCheckbox';
import { buildQueueRowPresentation, EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { buildPendingSendItems, type MobilePendingSendItem } from '@/session/pendingSendItems';
import { hasActiveOutboxHandoff, buildOutboxItem, outboxDisplayItem, outboxItemWithEnqueueFailure } from '@/session/sessionOutbox';
import { describeOutboxEnqueueRefusal } from '@/device-link/remoteStatus';
import { i18n } from '@/i18n';
import { collectMobileMessageGalleryImages, lightboxImagesForPayload } from '@/session/messageGallery';
import { useWaitingComputerRecovery } from '@/session/useWaitingComputerRecovery';
import type { DeviceView } from '@cindy/device-link';
import { usePendingOutboxActions, usePendingSendActions } from '@/session/usePendingSendActions';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { createDurableOutbox, type DurableOutboxRecord } from '@/session/durableOutbox';
import { trackLateVoiceRefinement } from '@/session/lateVoiceRefinement';
import { createDurableOutboxDelivery } from '@/session/durableOutboxDelivery';
import { DeviceLinkError } from '@cindy/device-link';
import type { QueuedRemoteMessage } from '@/session/types';
import type { TFunction } from 'i18next';

const outbox = vi.hoisted(() => ({
  held: new Set<string>(), records: [] as DurableOutboxRecord[], update: vi.fn().mockResolvedValue(undefined),
  discardUnconfirmed: vi.fn(), alert: vi.fn(),
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
}));

vi.mock('@/session/mobileDurableOutbox', () => ({
  getCurrentMobileOutboxRecords: () => outbox.records,
  isDurableOutboxCreationHeld: (id: string) => outbox.held.has(id),
  holdDurableOutboxCreation: (id: string) => {
    outbox.held.add(id);
    return () => outbox.held.delete(id);
  },
  mobileDurableOutbox: { update: outbox.update, discardUnconfirmed: outbox.discardUnconfirmed },
}));

const { handlers, frames, durableThumbs } = vi.hoisted(() => ({
  handlers: new Map<string, Record<string, unknown>>(),
  frames: new Map<number, FrameRequestCallback>(),
  durableThumbs: new Map<string, string>(),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (work: () => void | (() => void)) => useEffect(work, [work]) };
});
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => (props: Record<string, unknown> & { children?: ReactNode }) => {
    if (props.testID) handlers.set(String(props.testID), props);
    return createElement(tag, { 'data-testid': props.testID, onClick: props.disabled ? undefined : props.onPress }, props.children);
  };
  class AnimatedValue { setValue() {} interpolate() { return 0; } }
  return { Alert: { alert: outbox.alert }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, View: view('div'), Text: view('span'), TextInput: view('textarea'), Pressable: view('button'), ActivityIndicator: view('progress'), ScrollView: view('div'),
    Platform: { OS: 'ios' }, NativeModules: {}, UIManager: { getViewManagerConfig: () => ({}) },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Animated: { View: view('div'), Value: AnimatedValue, timing: () => ({ start() {}, stop() {} }) },
    Easing: { bezier: () => (value: number) => value },
    AccessibilityInfo: { isReduceMotionEnabled: () => Promise.resolve(true), addEventListener: () => ({ remove() {} }) } };
});
vi.mock('@react-native-menu/menu', async () => {
  const { createElement } = await import('react');
  return { MenuView: (props: Record<string, unknown> & { children?: ReactNode }) => {
    handlers.set(String(props.testID), props);
    return createElement('div', { 'data-testid': props.testID }, props.children);
  } };
});
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: () => null }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text, TextInput: (await import('react-native')).TextInput }));
vi.mock('lucide-react-native', () => ({ Ellipsis: () => null, Check: () => null, AlertCircle: () => null, CircleAlert: () => null, ArrowUp: () => null, ArrowDown: () => null,
  ListEnd: () => null, Paperclip: () => null, Pause: () => null, Pencil: () => null, Play: () => null,
  RotateCcw: () => null, Trash2: () => null,
  Bot: () => null, Ghost: () => null, Send: () => null, Timer: () => null,
  Monitor: () => null, Smartphone: () => null, Clock: () => null, ChevronDown: () => null }));
vi.mock('@/session/SentInlineAtomBody', async () => {
  const { createElement, Fragment } = await import('react');
  return {
    SentInlineAtomBody: ({ renderText, tokens }: {
      renderText?: (text: string, index: number) => ReactNode;
      tokens: readonly { kind: string; text?: string }[];
    }) => createElement('div', { 'data-testid': 'pendingSend.sentInlineAtoms' },
      renderText ? createElement(Fragment, null, ...tokens.map((token, index) =>
        token.kind === 'text' && token.text
          ? createElement('span', { key: index }, renderText(token.text, index)) : null)) : null),
  };
});
vi.mock('@/session/CompanionTaskLinks', async () => {
  const { createElement } = await import('react');
  return { CompanionTaskLetterPill: ({ senderTitle, preview, expanded, onToggle }: {
    senderTitle?: string | null; preview?: string; expanded?: boolean; onToggle?: () => void;
  }) => createElement('button', { 'data-testid': 'companion.taskLetterPill', onClick: onToggle },
    `${senderTitle ?? ''} ${preview ?? ''} expanded=${String(expanded ?? false)}`) };
});
vi.mock('@/session/sentAttachmentThumbStore', () => ({ getSentAttachmentThumbUri: (ref: string) => durableThumbs.get(ref) ?? null,
  useSentAttachmentThumbUri: (ref: string) => durableThumbs.get(ref) ?? null }));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key === 'message.queue.deliveryUnconfirmed'
    || key === 'message.queue.retry'
    || key === 'message.queue.waitingForPrevious' ? i18n.t(key) : key }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

let root: Root;
let host: HTMLDivElement;
let frameId = 0;
const select = vi.fn();
const openLink = vi.fn();
const openImage = vi.fn();
const removeOutbox = vi.fn();
const retryOutbox = vi.fn();
const remove = vi.fn();
const edit = vi.fn();
const steer = vi.fn();
const move = vi.fn();
const setHold = vi.fn();
const item: MobilePendingSendItem = {
  type: 'pending_send', key: 'message-a', clientId: 'a', phase: 'queued', text: 'hello',
  queueIndex: 1, sentInlineTokens: [], thumbs: [], fileCount: 0, attachmentCount: 0, uploadedCount: 0,
  errorText: null, hint: null, actions: {
    remove: { disabled: false, disabledReason: null }, edit: { disabled: false, disabledReason: null },
    steer: { disabled: false, disabledReason: null },
    moveUp: { disabled: true, disabledReason: null, targetIndex: null },
    moveDown: { disabled: true, disabledReason: null, targetIndex: null },
  },
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  handlers.clear(); frames.clear();
  durableThumbs.clear();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++frameId, cb); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });
function show(
  overrides: Partial<MobilePendingSendItem> = {},
  selectedClientId: string | null = null,
  viewerDeviceId: string | null = null,
  busy = false,
  onSaveMaintenanceDraft?: PendingSendBubbleActions['onSaveMaintenanceDraft'],
  taskLetter?: MobilePendingSendItem['taskLetter'],
) {
  handlers.clear();
  const actions: PendingSendBubbleActions = { selectedClientId, onSelect: select, onRemove: remove,
    onBeginEdit: edit, onSteer: steer, onMove: move, onSetHold: setHold, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutbox,
    busy, onSaveMaintenanceDraft };
  act(() => root.render(<PendingSendBubble item={{ ...item, ...overrides }} actions={actions} viewerDeviceId={viewerDeviceId} taskLetter={taskLetter}
    onOpenImage={openImage}
    renderImage={() => null} renderFile={() => null}
    renderText={() => <MessageBodyText testID="link" onPress={openLink}>link</MessageBodyText>} />));
}
function touch(type: 'Start' | 'Move' | 'End' | 'Cancel', x = 0, y = 0, count = type === 'End' ? 0 : 1) {
  const handler = handlers.get('pendingSend.body.a')?.[`onTouch${type}`] as ((e: GestureResponderEvent) => void) | undefined;
  act(() => handler?.({ nativeEvent: { pageX: x, pageY: y, touches: Array(count).fill({}) } } as unknown as GestureResponderEvent));
}

function styleOf(testID: string): Record<string, unknown> {
  const style = handlers.get(testID)?.style;
  const parts = Array.isArray(style) ? style : [style];
  return Object.assign({}, ...parts.filter((part): part is Record<string, unknown> => !!part && typeof part === 'object'));
}

const LETTER = { senderSessionId: 'dev-1::task-1', senderTitle: '豆包' };

it('renders a queued teammate handoff as a task letter pill instead of a user bubble', () => {
  show({ text: '胶囊复现测试1/6\n第二行', source: { kind: 'teammate', label: '由伙伴「豆包」发送' } }, null, null, false, undefined,
    { senderSessionId: 'dev-1::task-1', senderTitle: '豆包' });
  const pill = host.querySelector<HTMLElement>('[data-testid="companion.taskLetterPill"]');
  expect(pill?.textContent).toContain('豆包');
  expect(pill?.textContent).toContain('胶囊复现测试1/6');
  expect(host.querySelector('[data-testid="pendingSend.body.a"]')).toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.source.a"]')).toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.letterBody.a"]')).toBeNull();
  act(() => pill!.click());
  expect(host.querySelector('[data-testid="pendingSend.letterBody.a"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.queueStatus.a"]')).not.toBeNull();
});

it('keeps a visible sending indicator on a queued teammate letter while it is sent', () => {
  for (const phase of ['sending', 'settling'] as const) {
    show({ phase }, null, null, false, undefined, LETTER);
    expect(host.querySelector('[data-testid="pendingSend.letterSending.a"]')?.textContent)
      .toBe('message.queue.letterSending');
    expect(host.querySelector('[data-testid="pendingSend.badge.sending"]')).toBeNull();
  }
  show({ phase: 'queued' }, null, null, false, undefined, LETTER);
  expect(host.querySelector('[data-testid="pendingSend.letterSending.a"]')).toBeNull();
  show({ phase: 'sending' });
  expect(host.querySelector('[data-testid="pendingSend.letterSending.a"]')).toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.badge.sending"]')).not.toBeNull();
});

it('aligns queued teammate attachments with the task letter pill', () => {
  const thumb = { key: 'a-slot-0', uri: 'file:///photo.jpg', ossRef: null, uploading: false };
  show({ thumbs: [thumb], attachmentCount: 1, fileNames: ['notes.pdf'], fileCount: 1 });
  expect(styleOf('pendingSend.attachments.a').alignItems).toBe('flex-end');
  expect(styleOf('pendingSend.thumbStrip').alignSelf).toBe('flex-end');
  show({ thumbs: [thumb], attachmentCount: 1, fileNames: ['notes.pdf'], fileCount: 1 }, null, null, false, undefined, LETTER);
  expect(host.querySelector('[data-testid="companion.taskLetterPill"]')).not.toBeNull();
  expect(styleOf('pendingSend.attachments.a').alignItems).toBe('flex-start');
  expect(styleOf('pendingSend.thumbStrip').alignSelf).toBe('flex-start');
});

it('edits the original maintenance-refused message without sending it', async () => {
  const record: DurableOutboxRecord = { version: 1, accountId: 'alice', deviceId: 'mac', createdAt: 1,
    state: 'failed', error: '[PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later', uploads: [],
    item: buildOutboxItem({ clientId: 'a', sessionId: 's', text: 'original', permissionModeAtSend: 'ask',
      readyAttachments: [], claimedUploads: [] }) };
  const save = vi.fn().mockResolvedValue(true);
  show({ phase: 'failed', maintenanceDraft: record }, null, null, false, save);
  const click = (key: string) => act(() => host.querySelector<HTMLButtonElement>(`[data-testid="pendingSend.${key}.a"]`)!.click());
  click('maintenanceEdit');
  const input = handlers.get('pendingSend.maintenanceText.a')!;
  expect(input.value).toBe('original');
  act(() => (input.onChangeText as (text: string) => void)('edited'));
  click('outboxRetry');
  expect(retryOutbox).not.toHaveBeenCalled();
  await act(async () => { click('maintenanceEdit'); });
  expect(save).toHaveBeenCalledWith(record, 'edited');
  expect(retryOutbox).not.toHaveBeenCalled();
});

it('shows a localized reason for a stored Expo Android DNS failure', async () => {
  const previousLanguage = i18n.language;
  await i18n.changeLanguage('zh-CN');
  try {
    const snapshot = buildOutboxItem({
      clientId: 'a', sessionId: 'session-a', text: 'hello',
      permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [],
    });
    const failure = outboxItemWithEnqueueFailure(snapshot,
      'fetch failed: java.net.UnknownHostException: Unable to resolve host "relay.example.invalid": No address associated with hostname');
    const [pending] = buildPendingSendItems({
      outbox: [outboxDisplayItem(failure)], queue: [], settling: [], editingClientId: null,
      hiddenClientIds: new Set(), sendingClientIds: new Set(), steeringClientIds: new Set(),
      presentationByClientId: new Map(),
    });
    show(pending);
    expect(host.querySelector('[data-testid="pendingSend.error.a"]')?.textContent)
      .toBe(i18n.t('apiErrors.networkUnavailable', { webHint: '' }));
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});
function flush() {
  act(() => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(0); } });
}
it('removes the sending indicator on acceptance without replacing the message body', () => {
  const snapshot = buildOutboxItem({ clientId: 'a', sessionId: 'session-a', text: 'hello',
    permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] });
  const renderDelivery = (deliveryAccepted: boolean, failed = false) => {
    const [pending] = buildPendingSendItems({ queue: [], settling: [], editingClientId: null,
      outbox: [{ ...outboxDisplayItem(snapshot), dispatching: true, deliveryAccepted, failed }],
      hiddenClientIds: new Set(), sendingClientIds: new Set(), steeringClientIds: new Set(),
      presentationByClientId: new Map() });
    show(pending);
  };
  renderDelivery(false);
  act(() => { vi.advanceTimersByTime(700); });
  expect(host.querySelector('progress')).not.toBeNull();
  const body = host.querySelector('[data-testid="pendingSend.body.a"]');
  const statusRow = host.querySelector('[data-testid="pendingSend.statusRow.a"]');
  renderDelivery(true);
  expect(host.querySelector('progress')).toBeNull();
  expect(host.querySelector('[data-testid^="pendingSend.badge."]')).toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.body.a"]')).toBe(body);
  expect(host.querySelector('[data-testid="pendingSend.statusRow.a"]')).toBe(statusRow);
  renderDelivery(true, true);
  expect(host.querySelector('[data-testid="pendingSend.badge.failed"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).not.toBeNull();
});
it.each([null, 'a'])('toggles the same message for selection %s, allowing finger jitter', (selected) => {
  show({}, selected); touch('Start'); touch('Move', 3, 2); touch('End', 3, 2);
  expect(select).not.toHaveBeenCalled(); flush(); flush();
  expect(select.mock.calls).toEqual([[selected ? null : 'a']]);
});
it.each(['move', 'end', 'cancel', 'long', 'multi', 'disabled', 'unmount', 'recycle', 'deselect'])(
  'does not commit a %s gesture', (kind) => {
    show(); touch('Start');
    if (kind === 'move') touch('Move', 30);
    if (kind === 'cancel') touch('Cancel');
    if (kind === 'long') vi.advanceTimersByTime(500);
    if (kind === 'multi') touch('Start', 0, 0, 2);
    if (kind === 'disabled') show({ actions: null, phase: 'sending' });
    touch('End', kind === 'end' ? 30 : 0);
    if (kind === 'unmount') act(() => root.render(null));
    if (kind === 'recycle') show({ clientId: 'b' });
    if (kind === 'deselect') show({}, 'a');
    flush(); expect(select).not.toHaveBeenCalled();
  },
);
it('rechecks the waiting computer once, backs off, and never resubmits the message', async () => {
  let finish!: (value: { devices: DeviceView[] }) => void;
  const read = vi.fn(() => new Promise<{ devices: DeviceView[] }>(resolve => { finish = resolve; }));
  const recover = vi.fn(async () => true);
  const actions = { selectedClientId: null, onSelect: select, onRemove: remove, onBeginEdit: edit,
    onSteer: steer, onMove: move, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutbox };
  function Screen() {
    const reconnect = useWaitingComputerRecovery('pc', 'message-a', read, recover);
    return <PendingSendBubble item={{ ...item, phase: 'waiting', waitingFor: 'computer', actions: null }}
      actions={{ ...actions, onReconnectComputer: reconnect, waitingComputerName: 'Mac' }}
      renderImage={() => null} renderText={() => null} renderFile={() => null} />;
  }
  await act(async () => root.render(<Screen />));
  const button = host.querySelector<HTMLElement>('[data-testid="pendingSend.reconnect.a"]')!;
  act(() => button.click());
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => finish({ devices: [] }));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(recover).not.toHaveBeenCalled();
  await act(async () => finish({ devices: [{ deviceId: 'pc', online: true, remoteControlEnabled: true } as DeviceView] }));
  expect(recover.mock.calls).toEqual([['pc']]);
  expect(retryOutbox).not.toHaveBeenCalled();
  act(() => root.render(null));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it('reveals the pending delivery explanation and drops it after acknowledgement', () => {
  const awaiting = { actions: null, phase: 'sending' as const, queueIndex: null, pendingDelivery: true };
  show(awaiting);
  expect(host.textContent).toContain('message.queue.pendingDelivery');
  show(awaiting, 'a');
  expect(host.textContent).toContain('message.queue.pendingDeliveryHint');
  show({ ...awaiting, pendingDelivery: false }, 'a');
  expect(host.textContent).not.toContain('message.queue.pendingDelivery');
});
it('shows real bytes through stalls, cancellation, late callbacks and a new video attempt', () => {
  const key = 'test-video';
  const total = 225 * 1024 ** 2;
  const controller = new AbortController();
  const first = beginOutboxUpload(key, controller.signal);
  const video = { actions: null, phase: 'uploading' as const, queueIndex: null, attachmentCount: 1,
    fileCount: 1, fileNames: ['video.mp4'], uploadKey: key };
  show(video);
  expect(host.textContent).toContain('composer.attachments.preparing');
  expect(host.textContent).not.toContain('MB');
  act(() => first.onProgress(90 * 1024 ** 2, total));
  expect(host.textContent).toContain('90.0 MB / 225.0 MB');
  show({ ...video, uploadKey: 'other-chat' });
  expect(host.textContent).not.toContain('90.0 MB');
  show(video);
  act(() => { vi.advanceTimersByTime(30_000); });
  expect(host.textContent).toContain('message.queue.awaitingProgress');
  expect(host.textContent).toContain('90.0 MB / 225.0 MB');
  expect(host.querySelector('[data-testid="pendingSend.outboxRemove.a"]')).not.toBeNull();
  act(() => controller.abort());
  expect(host.textContent).not.toContain('90.0 MB');
  let retry!: ReturnType<typeof beginOutboxUpload>;
  act(() => { retry = beginOutboxUpload(key); });
  act(() => {
    first.onProgress(total, total);
    retry.onProgress(2 * 1024 ** 2, total);
    first.finish();
  });
  expect(host.textContent).toContain('2.0 MB / 225.0 MB');
  act(() => {
    retry.onProgress(total, total);
  });
  expect(host.textContent).toContain('composer.attachments.processing');
  expect(host.textContent).not.toContain('message.queue.sent');
  act(() => retry.finish());
  show({ ...video, attachmentCount: 2, uploadedCount: 1 });
  expect(host.textContent).toContain('message.queue.uploadingAttachments');
});

it.each(['previous', 'computer'] as const)('keeps active upload bytes and cancellation visible while waiting for %s', waitingFor => {
  const uploadKey = 'adopted-video';
  const run = beginOutboxUpload(uploadKey);
  const pending = { actions: null, phase: 'waiting' as const, waitingFor, queueIndex: null,
    fileCount: 1, fileNames: ['clip.mp4'], attachmentCount: 1, uploadedCount: 0, uploadKey };
  show(pending);
  expect(host.textContent).not.toContain('message.queue.awaitingUpload');
  act(() => run.onProgress(90 * 1024 ** 2, 225 * 1024 ** 2));
  expect.soft(host.textContent).toContain('90.0 MB / 225.0 MB');
  expect.soft(host.querySelector('[data-testid="pendingSend.outboxRemove.a"]')).not.toBeNull();
  act(() => run.finish());
  expect(host.textContent).not.toContain('90.0 MB');
});

it('offers cancellation for an uploading video without selecting the bubble first', () => {
  show({ actions: null, phase: 'uploading', queueIndex: null, attachmentCount: 1, fileCount: 1, fileNames: ['video.mp4'] });
  expect(host.textContent).toContain('message.queue.awaitingUpload');
  const cancel = host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRemove.a"]');
  expect(cancel).not.toBeNull();
  act(() => cancel!.click());
  expect(removeOutbox).toHaveBeenCalledExactlyOnceWith('a');
  show({ actions: null, phase: 'uploading', queueIndex: null, canCancel: false });
  expect(host.querySelector('[data-testid="pendingSend.outboxRemove.a"]')).toBeNull();
});

it('lets an in-flight local outbox message open its cancel action', () => {
  show({ actions: null, phase: 'sending', queueIndex: null });
  touch('Start'); touch('End'); flush();
  expect(select).toHaveBeenCalledWith('a');

  show({ actions: null, phase: 'sending', queueIndex: null }, 'a');
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRemove.a"]')!.click());
  expect(removeOutbox).toHaveBeenCalledWith('a');
});
it('keeps retry visible, puts delete in the overflow menu and re-uploads only the failed image', () => {
  show({ actions: null, phase: 'failed', queueIndex: null, attachmentCount: 2, thumbs: [
    { key: 'a-slot-0', uri: 'file:///ok.jpg', ossRef: 'cindy-oss-attach://ok', uploading: false },
    { key: 'a-slot-1', uri: 'file:///bad.jpg', ossRef: null, uploading: false, failed: true },
  ] });
  expect(host.querySelector('[data-testid="pendingSend.imageRetry.a-slot-0"]')).toBeNull();
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.imageRetry.a-slot-1"]')!.click());
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRetry.a"]')!.click());
  expect(retryOutbox.mock.calls).toEqual([['a'], ['a']]);
  expect(host.querySelector('[data-testid="pendingSend.outboxRemove.a"]')).toBeNull();
  const menu = handlers.get('pendingSend.outboxMenu.a')!;
  expect(menu.actions).toEqual([expect.objectContaining({ id: 'delete' })]);
  act(() => (menu.onPressAction as (e: { nativeEvent: { event: string } }) => void)({ nativeEvent: { event: 'delete' } }));
  expect(removeOutbox).toHaveBeenCalledWith('a');
  expect(select).not.toHaveBeenCalled();
});
it('displays the reason for a rejected send in the current language', async () => {
  const previousLanguage = i18n.language;
  try {
    for (const [language, copy] of [
      ['zh-CN', '这个任务当前无法接收消息。'],
      ['en', 'This session cannot receive messages right now.'],
    ]) {
      await i18n.changeLanguage(language);
      show({ actions: null, phase: 'failed', queueIndex: null, errorText: 'session is not active' });
      expect(host.querySelector('[data-testid="pendingSend.error.a"]')?.textContent).toBe(copy);
      expect(host.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="pendingSend.outboxRecheck.a"]')).toBeNull();
    }
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});
it('shows a message held behind a local send in the waiting state', async () => {
  const previousLanguage = i18n.language;
  try {
    await i18n.changeLanguage('zh-CN');
    show({ actions: null, phase: 'waiting', waitingFor: 'previous', queueIndex: null });
    expect(host.textContent).toContain('等待前一条消息');
    expect(host.querySelector('[data-testid="pendingSend.reconnect.a"]')).toBeNull();
    expect(host.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).toBeNull();
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});
it('lets a real body link consume the pending tap before the frame commits', () => {
  show(); touch('Start'); touch('End');
  act(() => host.querySelector<HTMLElement>('[data-testid="link"]')!.click());
  flush(); expect(openLink).toHaveBeenCalledOnce(); expect(select).not.toHaveBeenCalled();
});

it.each([
  'recheck', 'retry-missing', 'retry-old-failure', 'retry-v1-legacy-miss', 'retry-v1-timeout',
  'delete-task-during-follow-up', 'delete-task-during-upload', 'delete-task-during-refinement',
  'delete-during-upload', 'delete-during-refinement',
  'delete-unconfirmed', 'delete-during-enqueue', 'delete-during-refusal', 'delete-during-receipt', 'delete-during-history',
] as const)(
  'acts on the original message on %s', async (action) => {
  const previousLanguage = i18n.language;
  await i18n.changeLanguage('zh-CN');
  const storage = new Map<string, string>();
  let onPersist: ((record: DurableOutboxRecord) => void) | undefined;
  const ledger = createDurableOutbox({
    getAllKeys: async () => [...storage.keys()], getItem: async (key) => storage.get(key) ?? null,
    setItem: async (key, value) => { storage.set(key, value); onPersist?.(JSON.parse(value)); },
    removeItem: async (key) => { storage.delete(key); },
  });
  await ledger.activate('test');
  const task = 'task-recheck';
  const pending = (clientId: string, text: string, createdAt: number): DurableOutboxRecord => ({
    version: 1, accountId: 'test', deviceId: 'pc', createdAt, state: 'queued', uploads: [],
    item: buildOutboxItem({
      sessionId: task, clientId, text, permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [],
    }),
  });
  const first = pending('a', 'original message', 1);
  const next = pending('b', 'later message', 2);
  const delivered = action === 'delete-during-history';
  const refusal = action === 'delete-during-refusal';
  const starting = action === 'delete-during-enqueue' || refusal;
  const creating = action.startsWith('delete-task-');
  if (creating) first.creation = {
    deviceName: 'Computer', needsHostCreation: true, planModeArm: false, restorePermissionMode: null,
    draft: {
      agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'gpt-5',
      providerId: null, effort: '', permissionMode: 'ask', fastMode: false, firstMessage: first.item.text,
    },
  };
  const followUp = action === 'delete-task-during-follow-up';
  const uploading = action.endsWith('-upload');
  const refining = action.endsWith('-refinement');
  if (uploading) {
    first.uploads = [{ slot: 0, fileName: 'photo.png', name: 'photo.png', kind: 'image', size: 123 }];
    first.item.attachmentSlots = [null];
  }
  if (refining) trackLateVoiceRefinement(first.item, {
    submittedText: first.item.text, refinedText: Promise.resolve('polished message'),
  });
  const racing = creating || uploading || refining || starting || action === 'delete-during-receipt' || delivered;
  const v1 = racing || action === 'retry-v1-legacy-miss' || action === 'retry-v1-timeout';
  await ledger.add(creating || starting || uploading || refining ? first : { ...first, state: racing ? 'sending' : action === 'recheck' ? 'confirming' : 'failed',
    ...(action === 'delete-unconfirmed' || action === 'retry-missing' ? { historyConfirmation: 'unconfirmed' } : {}),
    retrySafe: v1, enqueueStarted: true, prepared: { clientId: 'a' } as QueuedRemoteMessage });
  if (racing) {
    await ledger.add({ ...next, state: 'failed', item: { ...next.item, sessionId: 'other' } });
    if (followUp) await ledger.add(pending('c', 'follow-up', 3));
    await ledger.activate('');
    await ledger.activate('test');
  } else await ledger.add(next);
  const projection = { ...EMPTY_INPUT_PROJECTION, sessionId: task, ...(v1 ? { inputDeliveryVersion: 1 as const } : {}) };
  const history = vi.fn(async (_r: DurableOutboxRecord) => {
    if (racing) return delivered;
    if (action === 'retry-old-failure' || action === 'retry-missing') throw new DeviceLinkError('NOT_FOUND', 'Message does not exist');
    if (action === 'retry-v1-legacy-miss') throw Object.assign(new Error('[NOT_FOUND] Message 不存在'), { code: 'IPC_ERROR' });
    if (action === 'retry-v1-timeout') throw new DeviceLinkError('INVOKE_TIMEOUT', 'read timed out');
    throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old peer');
  });
  const legacyHistory = vi.fn<(r: DurableOutboxRecord) => Promise<boolean>>()
    .mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const enqueue = vi.fn(async (_r: DurableOutboxRecord) => projection);
  if (refusal) enqueue.mockRejectedValueOnce(new Error('session is not active'));
  const createSessionAndEnqueue = vi.fn(async () => ({
    kind: 'accepted' as const, projection: { ...projection, inputDeliveryVersion: 1 as const, accepted: true },
  }));
  const cancel = vi.fn(async () => racing);
  const delivery = createDurableOutboxDelivery({
    store: ledger, isCurrent: () => true, canRun: r => !outbox.held.has(r.item.sessionId), session: async () => null,
    projection: async r => racing && r.enqueueStarted ? { ...projection, deliveryReceipts: [{ clientId: 'a', state: 'pending' as const }] } : projection,
    createSessionAndEnqueue, enqueue, history, legacyHistory, isEnqueueRefusal: error => describeOutboxEnqueueRefusal(error) !== undefined,
    prepare: async (r) => ({ clientId: r.item.clientId } as QueuedRemoteMessage),
    upload: async () => {
      if (!uploading) throw new Error('unexpected upload');
      return { id: 'file-1', name: 'photo.png', path: 'oss-ref', ext: 'png', size: 123,
        category: 'image' as const, mimeType: 'image/png' };
    }, cancel,
    bindProjection: () => () => {}, cleanup: async () => {}, discardUploads: () => {},
    retryable: () => false, describe: String, confirmationMessage: 'check receipt', clearedMessage: 'task cleared',
  });
  outbox.update.mockImplementation((r, patch) => ledger.update(r, patch));
  outbox.discardUnconfirmed.mockImplementation((record) => ledger.discardUnconfirmed(record));
  const clearSelection = () => {};
  function Screen() {
    const records = useSyncExternalStore(ledger.subscribe, ledger.getSnapshot);
    outbox.records = records.filter(r => r.item.sessionId === task && !r.cleanupOutcome);
    const { retryOutboxItem, removeOutboxItem } = usePendingOutboxActions({
      deviceId: 'pc', deviceName: 'Computer', sessionId: task, router: { push: vi.fn() },
      outboxSessionAliveRef: { current: task }, setError: vi.fn(),
      setQueueSelectedClientId: clearSelection, t: i18n.t,
    });
    const actions = usePendingSendActions({
      retryOutboxItem, removeOutboxItem, sessionId: task, queueBusy: false, queueSelectedClientId: racing ? 'a' : null,
      setQueueSelectedClientId: clearSelection, beginQueueEdit: edit,
      steerQueueItem: steer, removeQueueItem: remove, moveQueueItem: move,
    });
    const items = buildPendingSendItems({
      outbox: outbox.records.map(r => ({ ...outboxDisplayItem(r.state === 'failed'
        ? outboxItemWithEnqueueFailure(r.item, r.error ?? 'old failure') : racing ? { ...r.item, phase: 'dispatching' } : r.item),
        historyConfirmation: r.historyConfirmation, canCancel: !r.historyConfirmation })),
      queue: [], settling: [], editingClientId: null, hiddenClientIds: new Set(),
      sendingClientIds: new Set(), steeringClientIds: new Set(), presentationByClientId: new Map(),
    });
    return <>{items.map(entry => <PendingSendBubble key={entry.key} item={entry} actions={actions}
      renderText={(body) => <span>{body}</span>} renderFile={() => null} renderImage={() => null} />)}</>;
  }
  try {
    if (!racing) await delivery.run();
    act(() => root.render(<Screen />));
    const messageRow = host.querySelector('[data-testid="pendingSend.row.a"]')!;
    expect(messageRow.textContent).toContain('original message');
    if (racing) {
      const active = () => hasActiveOutboxHandoff(ledger.getSnapshot(), { deviceId: 'pc', sessionId: task },
        { relayOnline: true, targetAvailable: true, deviceUnresponsive: false, autoRecoveringError: false, syncInProgress: false }, new Set());
      expect(active()).toBe(true);
      act(() => messageRow.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRemove.a"]')!.click());
      const [title, , buttons] = outbox.alert.mock.calls[0]!;
      expect(title).toBe(creating ? '删除任务？' : uploading ? '取消发送' : '删除这条消息？');
      if (uploading && !creating) expect(buttons.map((button: { text: string }) => button.text))
        .toEqual([i18n.t('shared.back'), '取消发送', '复制文字并取消']);
      const other = ledger.getSnapshot()[1];
      onPersist = record => {
        const expectedState = refusal ? 'failed' : starting ? 'sending' : 'host-owned';
        if (uploading ? !record.item.attachmentSlots[0] : refining ? record.item.text !== 'polished message'
          : delivered ? record.cleanupOutcome !== 'accepted' : record.state !== expectedState) return;
        onPersist = undefined;
        buttons[1].onPress();
      };
      if (followUp) {
        const later = ledger.getSnapshot()[2]!;
        onPersist = record => {
          if (!record.cancelRequested) return;
          onPersist = undefined;
          void ledger.update(later, { item: { ...later.item, text: 'updated follow-up' } });
        };
        await act(async () => buttons[1].onPress());
        expect(ledger.getSnapshot()[2]?.cleanupOutcome).toBe('cancelled');
      } else await act(async () => delivery.run());
      expect(onPersist).toBeUndefined();
      if (!delivered) {
        expect(ledger.getSnapshot()[0]?.cancelRequested).toBe(true);
        await act(async () => delivery.run());
      }
      expect(active()).toBe(false);
      expect(outbox.held.has(task)).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(creating || delivered || refusal || uploading || refining ? 0 : 1);
      expect(createSessionAndEnqueue).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(starting ? 1 : 0);
      expect(host.querySelector('[data-testid="pendingSend.row.a"]')).toBeNull();
      await act(async () => { await ledger.activate(''); await ledger.activate('test'); });
      expect(ledger.getSnapshot()).toEqual([other]);
      expect(host.querySelector('[data-testid="pendingSend.row.a"]')).toBeNull();
      return;
    }
    if (action === 'retry-old-failure' || v1) {
      expect(enqueue).not.toHaveBeenCalled();
      const retry = messageRow.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRetry.a"]')!;
      await act(async () => retry.click());
      expect(enqueue).not.toHaveBeenCalled();
      await act(async () => delivery.run());
      expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ item: first.item }), true);
      expect(legacyHistory).not.toHaveBeenCalled();
      expect(enqueue.mock.calls.map(([r]) => r.prepared?.clientId)).toEqual(['a']);
      return;
    }
    expect(messageRow.textContent).toContain('发送结果未确认');
    const deleteButton = messageRow.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRemove.a"]')!;
    expect(deleteButton).not.toBeNull();
    expect(messageRow.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).toBeNull();
    if (action === 'delete-unconfirmed') {
      act(() => deleteButton.click());
      const [title, body, buttons] = outbox.alert.mock.calls[0]!;
      expect(title).toBe('删除这条消息？');
      expect(body).toContain('电脑可能已经收到这条消息。删除只会移除本机的待发消息。');
      expect(buttons[0].text).toBe('取消');
      expect(enqueue).not.toHaveBeenCalled();
      await act(async () => buttons[1].onPress());
      expect(host.querySelector('[data-testid="pendingSend.row.a"]')).toBeNull();
      await act(async () => delivery.run());
      expect(history).not.toHaveBeenCalled();
      expect(enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['b']);
      return;
    }
    expect([...host.querySelectorAll('[data-testid^="pendingSend.row."]')].map(row => row.getAttribute('data-testid')))
      .toEqual(['pendingSend.row.a', 'pendingSend.row.b']);
    expect(enqueue).not.toHaveBeenCalled();
    const check = messageRow.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRecheck.a"]')!;
    expect(check.textContent).toBe('重试');
    await act(async () => check.click());
    expect(outbox.update).toHaveBeenCalledWith(expect.objectContaining({ item: first.item }), { historyConfirmation: 'requested' });
    expect(messageRow.textContent).toContain('发送结果未确认');
    expect(handlers.get('pendingSend.outboxRecheck.a')?.disabled).toBe(true);
    expect(handlers.get('pendingSend.outboxRemove.a')?.disabled).toBe(true);
    await act(async () => delivery.run());
    expect(host.querySelector('[data-testid="pendingSend.outboxConfirmation.a"]')).toBeNull();
    if (action === 'retry-missing') {
      expect(enqueue.mock.calls.map(([r]) => r.prepared?.clientId)).toEqual(['a']);
      return;
    }
    expect(enqueue).not.toHaveBeenCalled();
    await act(async () => delivery.run());
    expect(history.mock.calls.map(([r]) => r.item.clientId)).toEqual(['a', 'a']);
    expect(legacyHistory.mock.calls.map(([r]) => r.item.clientId)).toEqual(['a', 'a']);
    expect(enqueue.mock.calls.map(([r]) => r.item.clientId)).toEqual(['b']);
  } finally {
    delivery.stop();
    outbox.records = [];
    outbox.update.mockReset().mockResolvedValue(undefined);
    await i18n.changeLanguage(previousLanguage);
  }
});

it.each(['confirming', 'unconfirmed', 'requested'] as const)(
  'rechecks the latest pending-send state (%s) when the user confirms deletion',
  async (next) => {
    const initial: DurableOutboxRecord = {
      version: 1, accountId: 'test', deviceId: 'pc', createdAt: 1, state: 'sending',
      enqueueStarted: true, uploads: [],
      item: buildOutboxItem({ clientId: 'a', sessionId: 'task', text: 'pending message',
        readyAttachments: [], claimedUploads: [], permissionModeAtSend: 'plan' }),
    };
    outbox.records = [initial];
    const clearSelection = vi.fn();
    function Screen() {
      const { removeOutboxItem } = usePendingOutboxActions({
        deviceId: 'pc', deviceName: 'Computer', sessionId: 'task', router: { push: vi.fn() },
        outboxSessionAliveRef: { current: 'task' }, setError: vi.fn(),
        setQueueSelectedClientId: clearSelection, t: ((key: string) => key) as TFunction,
      });
      return <PendingSendBubble item={{ ...item, phase: 'sending', queueIndex: null, actions: null }}
        actions={{ selectedClientId: 'a', onSelect: select, onRemove: remove, onBeginEdit: edit,
          onSteer: steer, onMove: move, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutboxItem }}
        renderText={(body) => <span>{body}</span>} renderFile={() => null} renderImage={() => null} />;
    }
    try {
      act(() => root.render(<Screen />));
      act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRemove.a"]')!.click());
      const [, body, buttons] = outbox.alert.mock.calls[0]!;
      expect(body).toBe('session.outbox.deleteConfirmBody');
      const latest: DurableOutboxRecord = next === 'confirming'
        ? { ...initial, state: 'confirming' }
        : { ...initial, state: 'failed', historyConfirmation: next };
      outbox.records = [latest];
      await act(async () => buttons[1].onPress());
      if (next === 'confirming') {
        expect(outbox.update).toHaveBeenCalledExactlyOnceWith(latest, {
          state: 'confirming', cancelRequested: true, suspended: false, error: undefined,
        });
        expect(outbox.alert).toHaveBeenCalledOnce();
      } else {
        expect(outbox.update).not.toHaveBeenCalled();
        expect(outbox.discardUnconfirmed).not.toHaveBeenCalled();
        if (next === 'unconfirmed') {
          const [, latestBody, latestButtons] = outbox.alert.mock.calls[1]!;
          expect(latestBody).toBe('session.outbox.deleteUnconfirmedBody');
          await act(async () => latestButtons[1].onPress());
          expect(outbox.discardUnconfirmed).toHaveBeenCalledExactlyOnceWith(latest);
        } else {
          expect(outbox.alert).toHaveBeenCalledOnce();
        }
      }
    } finally {
      outbox.records = [];
    }
  },
);

it.each(['copied', 'failed', 'switched'] as const)('only cancels a 225 MiB video after the requested caption copy succeeds (%s)', async result => {
  const clipboard = await import('expo-clipboard');
  const copy = vi.mocked(clipboard.setStringAsync);
  if (result === 'failed') copy.mockRejectedValueOnce(new Error('unavailable'));
  const record: DurableOutboxRecord = {
    version: 1, accountId: 'test', deviceId: 'pc', createdAt: 1, state: 'queued', enqueueStarted: false,
    uploads: [{ slot: 0, kind: 'file', size: 225 * 1024 ** 2, mimeType: 'video/mp4', name: 'movie.mp4', fileName: 'slot-0.mp4' }],
    item: buildOutboxItem({ clientId: 'a', sessionId: 'task', text: 'my caption', readyAttachments: [],
      claimedUploads: [{ localId: 'video', kind: 'file', name: 'movie.mp4', failed: false }], permissionModeAtSend: 'plan' }),
  };
  outbox.records = [record];
  const alive = { current: 'task' };
  let hooks!: ReturnType<typeof usePendingOutboxActions>;
  function Harness() {
    hooks = usePendingOutboxActions({
      deviceId: 'pc', deviceName: 'Computer', sessionId: 'task', router: { push: vi.fn() },
      outboxSessionAliveRef: alive, setError: vi.fn(), setQueueSelectedClientId: vi.fn(), t: i18n.t,
    });
    return null;
  }
  try {
    act(() => root.render(<Harness />));
    act(() => hooks.removeOutboxItem('a'));
    expect(copy).not.toHaveBeenCalled();
    if (result === 'switched') alive.current = 'other';
    const buttons = outbox.alert.mock.calls[0]![2];
    await act(async () => buttons[2].onPress());
    if (result === 'switched') expect(copy).not.toHaveBeenCalled();
    else expect(copy).toHaveBeenCalledExactlyOnceWith('my caption');
    if (result === 'copied') expect(outbox.update).toHaveBeenCalledExactlyOnceWith(record,
      expect.objectContaining({ cleanupOutcome: 'cancelled', cancelRequested: true }));
    else expect(outbox.update).not.toHaveBeenCalled();
  } finally {
    outbox.records = [];
  }
});

it('clears suspension when deleting a sent outbox record', async () => {
  const sent: DurableOutboxRecord = {
    version: 1, accountId: 'test', deviceId: 'pc', createdAt: 1, state: 'confirming',
    enqueueStarted: true, suspended: true, uploads: [],
    item: buildOutboxItem({ clientId: 'a', sessionId: 'task', text: 'sent message',
      readyAttachments: [], claimedUploads: [], permissionModeAtSend: 'plan' }),
  };
  outbox.records = [sent];
  let hooks!: ReturnType<typeof usePendingOutboxActions>;
  function Harness() {
    hooks = usePendingOutboxActions({
      deviceId: 'pc', deviceName: 'Computer', sessionId: 'task', router: { push: vi.fn() },
      outboxSessionAliveRef: { current: 'task' }, setError: vi.fn(),
      setQueueSelectedClientId: vi.fn(), t: ((key: string) => key) as TFunction,
    });
    return null;
  }
  try {
    act(() => root.render(<Harness />));
    act(() => hooks.removeOutboxItem('a'));
    const [, , buttons] = outbox.alert.mock.calls[0]!;
    await act(async () => buttons[1].onPress());
    expect(outbox.update).toHaveBeenCalledExactlyOnceWith(sent, {
      cancelRequested: true, state: 'confirming', suspended: false, error: undefined,
    });
  } finally {
    outbox.records = [];
  }
});

it('keeps pending actions stable and routes bubble actions to the current task', async () => {
  outbox.records = ['task-a', 'task-b'].map((sessionId): DurableOutboxRecord => ({
    version: 1, accountId: 'test', deviceId: 'pc', createdAt: 1, state: 'failed', uploads: [],
    item: { clientId: 'a', sessionId, text: sessionId, quotesEncoded: false,
      agentReferences: [], pastedTextRanges: [], slashCommandRanges: [], permissionModeAtSend: 'plan',
      attachmentSlots: [], slotMeta: [], slotByLocalId: {}, waitingIds: [], failedIds: [],
      enqueueError: null, phase: 'uploading' },
  }));
  const bindings = {
    deviceId: 'pc', deviceName: 'Computer', router: { push: vi.fn() },
    outboxSessionAliveRef: { current: 'task-a' }, setError: vi.fn(),
    setQueueSelectedClientId: select, t: ((key: string) => key) as TFunction,
  };
  const renderText = vi.fn(() => <span>pending message</span>);
  const renderMedia = () => null;
  const failedItem: MobilePendingSendItem = { ...item, phase: 'failed', actions: null };
  let actions!: PendingSendBubbleActions;
  function Screen({ sessionId, queueBusy = false, queued = false }: {
    sessionId: string; queueBusy?: boolean; queued?: boolean;
  }) {
    const { retryOutboxItem, removeOutboxItem } = usePendingOutboxActions({ ...bindings, sessionId });
    actions = usePendingSendActions({
      retryOutboxItem, removeOutboxItem, sessionId, queueBusy, queueSelectedClientId: null,
      setQueueSelectedClientId: select, beginQueueEdit: edit, steerQueueItem: steer,
      removeQueueItem: remove, moveQueueItem: move,
    });
    return <PendingSendBubble item={queued ? item : failedItem} actions={actions}
      renderText={renderText} renderFile={renderMedia} renderImage={renderMedia} />;
  }
  const showScreen = (sessionId = 'task-a', queueBusy = false, queued = false) =>
    act(() => root.render(<Screen {...{ sessionId, queueBusy, queued }} />));
  try {
    showScreen();
    const initial = actions;
    for (let n = 0; n < 30; n++) showScreen();
    expect(actions).toBe(initial);
    await act(async () => host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRetry.a"]')!.click());
    expect(outbox.update).toHaveBeenLastCalledWith(outbox.records[0], expect.objectContaining({ state: 'queued' }));
    showScreen('task-b');
    await act(async () => host.querySelector<HTMLElement>('[data-testid="pendingSend.outboxRetry.a"]')!.click());
    expect(outbox.update).toHaveBeenLastCalledWith(outbox.records[1], expect.objectContaining({ state: 'queued' }));
    const queued = { clientId: 'a', text: 'new task message', persistedContent: 'new task message',
      model: 'model', workingDir: '/synthetic', createOpts: {}, chatMessage: { role: 'user' as const } };
    remoteSessionStore.setInputProjection('task-b', { ...EMPTY_INPUT_PROJECTION, pendingQueue: [queued] });
    showScreen('task-b', false, true);
    const menu = handlers.get('pendingSend.queueMenu.a')!;
    act(() => (menu.onPressAction as (e: { nativeEvent: { event: string } }) => void)({ nativeEvent: { event: 'edit' } }));
    expect(edit).toHaveBeenLastCalledWith(queued);
    showScreen('task-b', true, true);
    expect(actions.busy).toBe(true);
  } finally {
    outbox.records = [];
    remoteSessionStore.clear();
  }
});
it.each(['queued', 'uploading', 'sending', 'settling', 'editing', 'failed'] as const)(
  'previews a %s image without changing queue selection or cancelling the send', (phase) => {
    show({ phase, thumbs: [{ key: 'a-slot-0', uri: 'file:///photo.jpg', ossRef: null,
      uploading: phase === 'uploading' }], attachmentCount: 1 });
    act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-0"]')!.click());
    flush();
    expect(openImage).toHaveBeenCalledOnce();
    expect(openImage.mock.calls[0][0]).toMatchObject({ kind: 'media', media: {
      kind: 'image', url: 'file:///photo.jpg', previewable: true,
    } });
    expect(select).not.toHaveBeenCalled();
    expect(removeOutbox).not.toHaveBeenCalled();
  },
);
it('opens the host original rather than its local thumbnail and preserves the queue menu', () => {
  show({ thumbs: [{ key: 'a-slot-0', uri: 'file:///photo.jpg', ossRef: 'cindy-media://blobs/photo.jpg',
    uploading: false }], attachmentCount: 1 }, 'a');
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-0"]')!.click());
  expect(openImage.mock.calls[0][0].media).toMatchObject({
    url: 'cindy-media://blobs/photo.jpg', previewable: false,
  });
  expect(select).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="pendingSend.queueStatus.a"]')).not.toBeNull();
});
it('keeps an unavailable upload reference disabled until a local image becomes available', () => {
  const thumb = { key: 'a-slot-0', uri: null, ossRef: 'cindy-oss-attach://photo', uploading: false };
  show({ thumbs: [thumb] });
  expect(handlers.get('pendingSend.image.a-slot-0')?.disabled).toBe(true);
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-0"]')!.click());
  expect(openImage).not.toHaveBeenCalled();
  show({ thumbs: [{ ...thumb, uri: 'file:///photo.jpg' }] });
  expect(handlers.get('pendingSend.image.a-slot-0')?.disabled).toBe(false);
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-0"]')!.click());
  expect(openImage).toHaveBeenCalledOnce();
});
it('opens the full gallery when a durable copy arrives after the thumbnail locks its temporary URI', () => {
  const thumbs = [0, 1].map((index) => ({ key: `a-slot-${index}`, uri: `file:///temporary-${index}.jpg`,
    ossRef: `cindy-oss-attach://photo-${index}`, uploading: false }));
  show({ thumbs, attachmentCount: 2 });
  durableThumbs.set(thumbs[1].ossRef, 'file:///durable-1.jpg');
  show({ thumbs, attachmentCount: 2 });
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-1"]')!.click());
  const payload = openImage.mock.calls[0][0];
  const gallery = collectMobileMessageGalleryImages([{ ...item, thumbs, attachmentCount: 2 }]);
  expect(lightboxImagesForPayload(gallery, payload, item.key)).toHaveLength(2);
  expect(payload.galleryImageSlot).toBe(1);
  expect(payload.media.url).toBe('file:///temporary-1.jpg');
  expect(gallery[1].url).toBe('file:///durable-1.jpg');
  expect(select).not.toHaveBeenCalled();
});
it('captures the clicked slot without skipping an earlier unreadable thumbnail', () => {
  const thumbs = [
    { key: 'a-slot-0', uri: null, ossRef: null, uploading: true },
    { key: 'a-slot-1', uri: 'file:///clicked.jpg', ossRef: null, uploading: false },
  ];
  show({ thumbs, attachmentCount: 2 });
  expect(handlers.get('pendingSend.image.a-slot-0')?.disabled).toBe(true);
  act(() => host.querySelector<HTMLElement>('[data-testid="pendingSend.image.a-slot-1"]')!.click());
  expect(openImage.mock.calls[0][0]).toMatchObject({ galleryImageKey: 'a-slot-1', galleryImageSlot: 1 });
  expect(select).not.toHaveBeenCalled();
});
it('shows the source label above the bubble and announces it with the queued message', () => {
  show({ source: { kind: 'automation', label: '由自动化「巡检」发送' } });
  const label = host.querySelector('[data-testid="pendingSend.source.a"]');
  expect(label?.textContent).toBe('由自动化「巡检」发送');
  expect(handlers.get('pendingSend.source.a')?.accessibilityLabel).toBe('由自动化「巡检」发送');
  expect(handlers.get('pendingSend.queueStatus.a')?.accessibilityLabel).toBe('message.queue.withSource');
  show();
  expect(host.querySelector('[data-testid="pendingSend.source.a"]')).toBeNull();
  expect(handlers.get('pendingSend.queueStatus.a')?.accessibilityLabel).toBe('message.queue.queuedMessageLabel');
});

it('keeps cancellation available when a queued message has a stranded edit lock', () => {
  const presentation = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello' }, originalIndex: 0, queueLength: 2,
    projection: { ...EMPTY_INPUT_PROJECTION, queueEditLocks: ['a'] },
  });
  show({ actions: presentation.actions, hint: presentation.hint });
  const menu = handlers.get('pendingSend.queueMenu.a')!;
  expect((menu.actions as MenuAction[]).map(({ id }) => id)).toEqual(['remove']);
  const choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
  act(() => choose({ nativeEvent: { event: 'remove' } }));
  expect(remove).toHaveBeenCalledExactlyOnceWith('a');
  expect(edit).not.toHaveBeenCalled();
  expect(steer).not.toHaveBeenCalled();
});

it('labels a workdir-blocked queue head as not sent instead of queued', () => {
  const queued = {
    clientId: 'a', text: 'hello', persistedContent: 'hello', model: 'm', effort: '', permissionMode: 'ask',
    workingDir: '/tmp', createOpts: { agentKind: 'codex', workingDir: '/tmp' },
    chatMessage: {
      clientId: 'a', role: 'user' as const, content: 'hello', isStreaming: false,
      createdAt: '2026-07-30T00:00:00.000Z',
    },
  } as unknown as QueuedRemoteMessage;
  const projection = {
    ...EMPTY_INPUT_PROJECTION,
    sessionId: 's-a',
    pendingQueue: [queued],
    error: 'WORKDIR_MISSING: working directory is missing for session s-a',
    errorRetryText: 'hello',
    recovery: { kind: 'queue-head', clientId: 'a', workdirFailureId: 'f1' },
  };
  const presentation = buildQueueRowPresentation({
    item: queued, originalIndex: 0, queueLength: 1, projection,
  });
  const [pending] = buildPendingSendItems({
    queue: [queued], settling: [], outbox: [], editingClientId: null,
    hiddenClientIds: new Set(), sendingClientIds: new Set(), steeringClientIds: new Set(),
    presentationByClientId: new Map([['a', { actions: presentation.actions, hint: presentation.hint }]]),
    projection,
  });
  expect(pending.workdirMissing).toBe(true);
  show(pending);
  const trigger = handlers.get('pendingSend.queueStatus.a');
  expect(trigger?.accessibilityLabel).toContain('message.queue.workdirMissingStatus');
  expect(host.textContent).toContain('message.queue.workdirMissingStatus');
  expect(host.textContent).not.toContain('message.queue.queued');
});

it('keeps queue actions inside the native tap menu and routes each choice to its message', () => {
  show();
  expect(host.textContent).toContain('message.queue.queued');
  expect(host.textContent).not.toContain('message.queue.steer');
  expect(host.querySelector('[data-testid="pendingSend.badge.queued"]')).toBeNull();
  const menu = handlers.get('pendingSend.queueMenu.a')!;
  expect(menu.shouldOpenOnLongPress).toBe(false);
  expect((menu.actions as MenuAction[]).map(({ id, image }) => ({ id, image }))).toEqual([
    { id: 'steer', image: 'arrow.up' }, { id: 'edit', image: 'pencil' }, { id: 'remove', image: 'trash' },
  ]);
  const choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
  act(() => { for (const event of ['steer', 'edit', 'remove']) choose({ nativeEvent: { event } }); });
  expect(steer.mock.calls).toEqual([['a']]);
  expect(edit.mock.calls).toEqual([['a']]);
  expect(remove.mock.calls).toEqual([['a']]);
  expect(select).not.toHaveBeenCalled();
});
it.each([
  { length: 1, index: 0, locked: false, expected: [] },
  { length: 2, index: 0, locked: false, expected: ['moveDown'] },
  { length: 2, index: 1, locked: false, expected: ['moveUp'] },
  { length: 3, index: 1, locked: false, expected: ['moveUp', 'moveDown'] },
  { length: 3, index: 1, locked: true, expected: [] },
])('shows available move directions for $index of $length, locked=$locked', ({ length, index, locked, expected }) => {
  const presentation = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello' }, originalIndex: index, queueLength: length,
    projection: { ...EMPTY_INPUT_PROJECTION, queueEditLocks: locked ? ['a'] : [] },
  });
  show({ actions: presentation.actions, queueIndex: index + 1 });
  const menu = handlers.get('pendingSend.queueMenu.a');
  const moves = ((menu?.actions ?? []) as MenuAction[]).filter(({ id }) => id === 'moveUp' || id === 'moveDown');
  expect(moves.map(({ id }) => id)).toEqual(expected);
  expect(moves.map(({ image }) => image)).toEqual(expected.map((id) => id === 'moveUp' ? 'arrow.up' : 'arrow.down'));
  if (menu) {
    const choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
    act(() => { for (const event of ['moveUp', 'moveDown']) choose({ nativeEvent: { event } }); });
  }
  expect(move.mock.calls).toEqual(expected.map((id) => ['a', id === 'moveUp' ? 'up' : 'down']));
});
it('offers pause or resume for one message and labels the paused message', () => {
  const projection = { ...EMPTY_INPUT_PROJECTION, queueHoldPerMessage: true };
  const pausable = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello' }, originalIndex: 0, queueLength: 2, projection,
  });
  show({ actions: pausable.actions, holdAction: pausable.holdAction! });
  let menu = handlers.get('pendingSend.queueMenu.a')!;
  expect((menu.actions as MenuAction[]).map(({ id }) => id)).toEqual(['steer', 'edit', 'moveDown', 'hold', 'remove']);
  let choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
  act(() => choose({ nativeEvent: { event: 'hold' } }));
  expect(setHold.mock.calls).toEqual([['a', true]]);

  const paused = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello', held: true }, originalIndex: 0, queueLength: 2, projection,
  });
  show({ actions: paused.actions, holdAction: paused.holdAction!, held: true });
  expect(host.textContent).toContain('message.queue.held');
  expect(host.textContent).not.toContain('message.queue.queued');
  menu = handlers.get('pendingSend.queueMenu.a')!;
  expect((menu.actions as MenuAction[]).map(({ id }) => id)).toEqual(['edit', 'moveDown', 'release', 'remove']);
  choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
  act(() => choose({ nativeEvent: { event: 'release' } }));
  expect(setHold.mock.calls).toEqual([['a', true], ['a', false]]);
});

it('does not offer pause when the computer only supports the older queue-wide pause', () => {
  const legacy = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello' }, originalIndex: 0, queueLength: 1, projection: EMPTY_INPUT_PROJECTION,
  });
  expect(legacy.holdAction).toBeNull();
  show({ actions: legacy.actions });
  const ids = (handlers.get('pendingSend.queueMenu.a')!.actions as MenuAction[]).map(({ id }) => id);
  expect(ids).not.toContain('hold');
  expect(ids).not.toContain('release');
});

it('hides unavailable choices and removes the menu while busy or dispatched', () => {
  const unsupported = buildQueueRowPresentation({
    item: { clientId: 'a', text: 'hello' },
    originalIndex: 0,
    queueLength: 1,
    projection: { ...EMPTY_INPUT_PROJECTION, steerUnsupported: true },
  });
  show({ actions: unsupported.actions });
  const menu = handlers.get('pendingSend.queueMenu.a')!;
  expect((menu.actions as MenuAction[]).map(({ id }) => id)).toEqual(['edit', 'remove']);
  const choose = menu.onPressAction as (event: { nativeEvent: { event: string } }) => void;
  act(() => choose({ nativeEvent: { event: 'steer' } }));
  expect(steer).not.toHaveBeenCalled();
  show({}, null, null, true);
  expect(handlers.has('pendingSend.queueMenu.a')).toBe(false);
  expect(handlers.get('pendingSend.queueStatus.a')?.disabled).toBe(true);
  show({ phase: 'settling', actions: null });
  expect(host.querySelector('[data-testid="pendingSend.queueStatus.a"]')).toBeNull();
});

it('labels queued input from another device, hides it on the sending device, and keeps it editable', () => {
  const sourceDevice = { deviceId: 'phone-a', name: 'iPhone', platform: 'mobile' as const };
  show({ sourceDevice }, null, 'mac-1');
  expect(host.querySelector('[data-testid="pendingSend.sourceDevice.a"]')?.textContent).toContain('iPhone');
  expect(handlers.get('pendingSend.sourceDevice.a')?.accessibilityHint).toBe('message.renderer.sourceDeviceId');
  show({ sourceDevice }, null, 'phone-a');
  expect(host.querySelector('[data-testid="pendingSend.sourceDevice.a"]')).toBeNull();
});

it.each(['plain', 'atoms'])('forwards the measured long-body state through the real expanded %s path', async (kind) => {
  const text = '排队长正文'.repeat(700);
  const renderText = vi.fn((body: string, _index: number, longMessage: boolean) =>
    <span data-long-message={String(longMessage)}>{body}</span>);
  const actions: PendingSendBubbleActions = { selectedClientId: null, onSelect: select, onRemove: remove,
    onBeginEdit: edit, onSteer: steer, onMove: move, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutbox };
  const tokens = kind === 'atoms' ? [{ kind: 'text', text }, { kind: 'slash', text: '/compact' }] : [];
  await act(async () => root.render(<PendingSendBubble item={{ ...item, text, sentInlineTokens: tokens as any }}
    actions={actions} onOpenImage={openImage} renderImage={() => null} renderFile={() => null}
    renderText={renderText} />));
  expect(renderText).not.toHaveBeenCalled();
  expect(host.textContent).toContain(text);
  const toggle = [...host.querySelectorAll('span')].find(node => node.textContent === 'message.renderer.expand');
  expect(toggle).toBeDefined();
  await act(async () => (toggle as HTMLElement).click());
  expect(renderText).toHaveBeenCalledWith(text, 0, true);
  expect(renderText.mock.calls.every(([, , longMessage]) => longMessage === true)).toBe(true);
});

it('forwards a short body as non-long text through the real bubble plain path', () => {
  const renderText = vi.fn((body: string, _index: number, longMessage: boolean) =>
    <span data-long-message={String(longMessage)}>{body}</span>);
  const actions: PendingSendBubbleActions = { selectedClientId: null, onSelect: select, onRemove: remove,
    onBeginEdit: edit, onSteer: steer, onMove: move, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutbox };
  act(() => root.render(<PendingSendBubble item={item} actions={actions}
    onOpenImage={openImage} renderImage={() => null} renderFile={() => null} renderText={renderText} />));
  expect(renderText).toHaveBeenCalledExactlyOnceWith('hello', 0, false);
  expect(host.querySelector('[data-long-message="true"]')).toBeNull();
});

it('forwards a long queued task letter body as long text when expanded', async () => {
  const text = '排队长正文'.repeat(700);
  const renderText = vi.fn((body: string, _index: number, longMessage: boolean) =>
    <span data-long-message={String(longMessage)}>{body}</span>);
  const actions: PendingSendBubbleActions = { selectedClientId: null, onSelect: select, onRemove: remove,
    onBeginEdit: edit, onSteer: steer, onMove: move, onRetryOutbox: retryOutbox, onRemoveOutbox: removeOutbox };
  await act(async () => root.render(<PendingSendBubble item={{ ...item, text }} actions={actions} taskLetter={LETTER}
    onOpenImage={openImage} renderImage={() => null} renderFile={() => null} renderText={renderText} />));
  expect(renderText).not.toHaveBeenCalled();
  const pill = host.querySelector<HTMLElement>('[data-testid="companion.taskLetterPill"]');
  await act(async () => pill!.click());
  expect(host.querySelector('[data-testid="pendingSend.letterBody.a"]')).not.toBeNull();
  expect(renderText).toHaveBeenCalledWith(text, 0, true);
});

it('keeps the row action object across callback rebuilds and calls the latest callbacks', () => {
  const seen: PendingSendBubbleActions[] = [];
  function Probe({ generation, selected }: { generation: number; selected: string | null }) {
    seen.push(usePendingSendActions({
      sessionId: 'task', queueBusy: false, queueSelectedClientId: selected,
      setQueueSelectedClientId: () => {}, beginQueueEdit: () => {}, steerQueueItem: () => {},
      removeQueueItem: (clientId) => removed.push(`${generation}:${clientId}`),
      moveQueueItem: () => {}, retryOutboxItem: () => {}, removeOutboxItem: () => {},
    }));
    return null;
  }
  const removed: string[] = [];
  act(() => root.render(<Probe generation={1} selected={null} />));
  act(() => root.render(<Probe generation={2} selected={null} />));
  expect(seen.at(-1)).toBe(seen[0]);
  seen.at(-1)!.onRemove('a');
  expect(removed).toEqual(['2:a']);
  act(() => root.render(<Probe generation={2} selected="a" />));
  expect(seen.at(-1)).not.toBe(seen[0]);
  expect(seen.at(-1)!.selectedClientId).toBe('a');
});

it('humanizes raw wire error strings on failed bubbles and hides duplicate inline failure UI when hideFailureNotice is set', async () => {
  const previousLanguage = i18n.language;
  await i18n.changeLanguage('en');
  try {
    const rawError = '[DEVICE_UNRESPONSIVE] target device 11f475869c086c258c678a30a57c2a4c75c7e2d3a8c3e264e03e37fdc817c8dc is unresponsive (circuit open)';
    show({ actions: null, phase: 'failed', queueIndex: null, errorText: rawError });
    const shownError = host.querySelector('[data-testid="pendingSend.error.a"]')?.textContent ?? '';
    expect(shownError).toBe(i18n.t('deviceLink.deviceUnresponsiveHint'));
    expect(shownError).not.toContain('DEVICE_UNRESPONSIVE');
    expect(host.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).not.toBeNull();

    show({ actions: null, phase: 'failed', queueIndex: null, errorText: rawError, hideFailureNotice: true });
    expect(host.querySelector('[data-testid="pendingSend.badge.failed"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="pendingSend.outboxRetry.a"]')).toBeNull();
    expect(host.querySelector('[data-testid="pendingSend.error.a"]')).toBeNull();
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});

it('retries failed uncreated-session outbox records in place without navigating back to new.tsx', async () => {
  const push = vi.fn();
  const deleted = vi.fn();
  const uncreated: DurableOutboxRecord = {
    version: 1,
    accountId: 'test',
    deviceId: 'pc',
    createdAt: 1,
    state: 'failed',
    error: 'model unavailable',
    uploads: [],
    creation: {
      deviceName: 'Mac Studio',
      needsHostCreation: true,
      failureKind: 'model',
      planModeArm: false,
      restorePermissionMode: null,
      draft: {
        agentKind: 'codex',
        workspaceKind: 'project',
        workingDir: '/repo',
        model: 'gpt-5',
        providerId: null,
        effort: '',
        permissionMode: 'ask',
        fastMode: false,
        firstMessage: 'hi',
      },
    },
    item: buildOutboxItem({
      sessionId: 'task-uncreated',
      clientId: 'a',
      text: 'hi',
      permissionModeAtSend: 'ask',
      readyAttachments: [],
      claimedUploads: [],
    }),
  };
  outbox.records = [uncreated];
  let hooks!: ReturnType<typeof usePendingOutboxActions>;
  const alive = { current: 'task-uncreated' };
  function Harness() {
    hooks = usePendingOutboxActions({
      deviceId: 'pc',
      deviceName: 'Mac Studio',
      sessionId: 'task-uncreated',
      router: { push },
      outboxSessionAliveRef: alive,
      setError: vi.fn(),
      setQueueSelectedClientId: select,
      t: ((key: string) => key) as TFunction,
      onDeletedUncreatedSession: deleted,
    });
    return null;
  }
  try {
    act(() => root.render(<Harness />));
    await act(async () => hooks.retryOutboxItem('a'));
    expect(push).not.toHaveBeenCalled();
    expect(outbox.update).toHaveBeenCalledWith(
      uncreated,
      expect.objectContaining({
        state: 'queued',
        suspended: false,
        error: undefined,
        creation: expect.objectContaining({
          needsHostCreation: true,
          failureKind: undefined,
        }),
      }),
    );

    act(() => hooks.removeOutboxItem('a'));
    expect(outbox.alert).toHaveBeenCalledOnce();
    const [, , buttons] = outbox.alert.mock.calls[0]!;
    await act(async () => buttons[1].onPress());
    expect(outbox.update).toHaveBeenLastCalledWith(
      uncreated,
      expect.objectContaining({
        state: 'host-owned',
        suspended: true,
        cleanupOutcome: 'cancelled',
        cancelRequested: true,
        creation: expect.objectContaining({ cancelled: true }),
      }),
    );
    expect(deleted).toHaveBeenCalledOnce();
    deleted.mockClear();
    outbox.update.mockClear();
    outbox.alert.mockClear();
    outbox.records = [{ ...uncreated, state: 'queued', creation: { ...uncreated.creation!, hostCreateStarted: true } }];
    act(() => hooks.removeOutboxItem('a'));
    expect(outbox.alert).not.toHaveBeenCalled();
    expect(outbox.update).not.toHaveBeenCalled();

    const failedStarted: DurableOutboxRecord = { ...uncreated, state: 'failed', creation: { ...uncreated.creation!, hostCreateStarted: true } };
    outbox.records = [failedStarted, { ...uncreated, creation: undefined, item: { ...uncreated.item, clientId: 'follow-up' } }];
    act(() => hooks.removeOutboxItem('a'));
    expect(outbox.alert).toHaveBeenCalledOnce();
    const [, , startedButtons] = outbox.alert.mock.calls[0]!;
    await act(async () => startedButtons[1].onPress());
    expect(outbox.update).toHaveBeenCalledWith(
      failedStarted,
      expect.objectContaining({
        state: 'confirming',
        suspended: false,
        cancelRequested: true,
        creation: expect.objectContaining({
          hostCreateStarted: true,
          needsHostCreation: undefined,
        }),
      }),
    );
    expect(outbox.update.mock.calls[0]?.[1]).not.toHaveProperty('cleanupOutcome');
    expect(outbox.update.mock.calls[0]?.[1]?.creation).not.toHaveProperty('cancelled', true);
    expect(outbox.update).toHaveBeenCalledOnce();
    expect(deleted).not.toHaveBeenCalled();

    outbox.update.mockClear();
    outbox.alert.mockClear();
    const cleanupInterrupted: DurableOutboxRecord = { ...failedStarted, suspended: true };
    outbox.records = [cleanupInterrupted];
    act(() => hooks.removeOutboxItem('a'));
    const [, , cleanupButtons] = outbox.alert.mock.calls[0]!;
    const latestCleanup = { ...cleanupInterrupted, error: 'worktree cleanup refused' };
    outbox.records = [latestCleanup];
    await act(async () => cleanupButtons[1].onPress());
    expect(outbox.update).toHaveBeenCalledExactlyOnceWith(latestCleanup, expect.objectContaining({
      state: 'confirming', suspended: false, cancelRequested: true,
    }));
    expect(deleted).not.toHaveBeenCalled();

    const cleanupFailed: DurableOutboxRecord = { ...failedStarted, cancelRequested: true };
    outbox.records = [cleanupFailed];
    await act(async () => hooks.retryOutboxItem('a'));
    expect(outbox.update).toHaveBeenLastCalledWith(cleanupFailed, { state: 'confirming', error: undefined });

    const ordinaryDelete = vi.fn();
    outbox.alert.mockClear();
    outbox.update.mockClear();
    const worktree = { workingDir: '/repo', recoveryKey: 'keep-key', worktreeAccountId: 'test', createStarted: true };
    const worktreeFailure = { ...uncreated, creation: { ...uncreated.creation!, worktree } };
    outbox.records = [worktreeFailure];
    await act(async () => hooks.deleteConfirmedSession('a', ordinaryDelete));
    expect(outbox.update).toHaveBeenCalledExactlyOnceWith(worktreeFailure, expect.objectContaining({
      state: 'confirming', cancelRequested: true, creation: expect.objectContaining({ worktree }),
    }));
    expect(outbox.alert).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
    outbox.records = [{ ...uncreated, creation: undefined }];
    await act(async () => hooks.deleteConfirmedSession('a', ordinaryDelete));
    expect(outbox.update).toHaveBeenCalledOnce();
    expect(ordinaryDelete).not.toHaveBeenCalled();
    act(() => hooks.deleteConfirmedSession(undefined, ordinaryDelete));
    expect(ordinaryDelete).toHaveBeenCalledOnce();
    outbox.records = [uncreated];
    let finishWrite!: () => void;
    outbox.update.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
    act(() => hooks.deleteConfirmedSession('a', ordinaryDelete));
    alive.current = 'different-task';
    await act(async () => finishWrite());
    expect(deleted).not.toHaveBeenCalled();
  } finally {
    outbox.records = [];
    remoteSessionStore.clear();
  }
});

it('labels another member queued message with the visible name only', () => {
  const queuedItem = {
    clientId: 'a', text: 'hello', persistedContent: 'hello', model: 'm', effort: '', permissionMode: 'ask', workingDir: '/repo',
    createOpts: { agentKind: 'codex', workingDir: '/repo' },
    chatMessage: { clientId: 'a', role: 'user', content: 'hello', isStreaming: false, createdAt: '2026-07-30T00:00:00.000Z' },
  } as unknown as QueuedRemoteMessage;
  const sharedTaskAuthor = { sharedTaskId: 'task', sessionId: 's', memberId: 'synthetic-member',
    accountId: 'synthetic-account', displayName: 'Synthetic Member' };
  const render = (message: QueuedRemoteMessage) => show(buildPendingSendItems({
    outbox: [], queue: [message], settling: [], editingClientId: null, hiddenClientIds: new Set(),
    sendingClientIds: new Set(), steeringClientIds: new Set(), presentationByClientId: new Map(),
  })[0], 'a');
  const label = () => host.querySelector('[data-testid="pendingSend.sharedAuthor.a"]');
  render({ ...queuedItem, sharedTaskAuthor } as unknown as QueuedRemoteMessage);
  expect(label()?.textContent).toBe('Synthetic Member');
  expect(host.innerHTML).not.toMatch(/synthetic-member|synthetic-account/);
  render(queuedItem);
  expect(label()).toBeNull();
});
