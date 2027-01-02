// @vitest-environment jsdom
import { DeviceLinkError } from '@cindy/device-link';
import { act, type ReactNode } from "react";
import { Platform } from 'react-native';
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFileBrowserGalleryImages } from '@/session/fileBrowserGallery';
import { buildAttachmentPayload } from '@/session/messagePayload';
import { svgAttachmentForDisplay } from '@/session/messageAttachments';
import { collectMobileMessageGalleryImages, galleryImageIndexForPayload, lightboxImagesForPayload } from '@/session/messageGallery';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import { buildOutboxItem, outboxDisplayItem, outboxItemAttachments, outboxItemWithUpload,
  type MobileOutboxThumb } from '@/session/sessionOutbox';
import { buildPendingSendItems, pendingSendItemKey } from '@/session/pendingSendItems';
import { computeVanishedQueueItems } from '@/session/queueSettling';
import { getSentMessageImagePreview, rememberOutboxImagePreviews, rememberSentMessageImagePreviews, type GetSentMessageImagePreview, type SentMessageImagePreviews } from '@/session/sentMessageImagePreviews';
import { createDurableOutbox, observeDurableOutboxSending, type DurableOutboxRecord } from '@/session/durableOutbox';
import type { QueuedRemoteMessage, RemoteSerializedAttachment } from '@/session/types';
import { createRemoteMediaResolveQueue } from '@/session/remoteMediaResolveQueue';
import type { MobileResolvedRemoteMedia } from '@/session/remoteMedia';
import { openNativeByteStream } from '../../../../packages/agent-net/src/nativeMediaStream';
import {
  ImageLightbox,
  type ImageLightboxProps,
} from "@/session/ImageLightbox";
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { PreviewHeader } from '@/session/PreviewChrome';
import { startMessageMediaOpen } from '@/session/messageImageOpen';
import { hasActiveNativeModal } from '@/session/nativeModalPresentation';

type Handler = (...args: any[]) => void;
type GestureNode = {
  kind: string;
  options: Record<string, any>;
  handlers: Record<string, Handler>;
  children?: GestureNode[];
};
type Animation = {
  target: number;
  done?: (finished: boolean) => void;
  velocity?: number;
  decay?: { velocity: number; clamp: [number, number]; rubberBandEffect?: boolean;
  };
};
type Value = { value: number; animation?: Animation };
const runtime = vi.hoisted(() => ({
  resumes: [] as Array<{ url: string; startAt: number }>,
  nodes: new Map<string, any>(),
  values: [] as Value[],
  immediate: false,
  reduceMotion: false,
  dimensions: { width: 400, height: 800 },
  insets: { top: 40, bottom: 20, left: 0, right: 0 },
  gesture: null as GestureNode | null,
  backdrop: null as { current: { opacity: number } } | null,
  styles: new WeakMap<Element, any>(),
  alerts: [] as Array<[string, string, Array<{ text: string; style?: string; onPress?: () => void }>]>,
  savePreviewImage: vi.fn(),
  scrollToOffset: vi.fn(),
  renderPageIndex: 0,
}));

vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({
  ...runtime.dimensions, insets: runtime.insets, regularWidth: false, regularHeight: true,
  barEdge: 'none', reservedRegionsSupported: false, regions: [],
}) }));
vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => children }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: (props: any) => { runtime.nodes.set('preview.menu', props); return props.children; },
  usesNativePullDownMenu: () => false,
}));
vi.mock('@/hooks/useReduceMotion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useReduceMotion')>()),
  useReduceMotionEnabled: () => runtime.reduceMotion,
}));
vi.mock('@/session/savePreviewImage', () => ({ savePreviewImage: runtime.savePreviewImage }));
vi.mock("@/session/SheetModal", () => ({
  SheetModal: ({ visible, children }: any) => (visible ? children : null),
}));

vi.mock("expo-router", () => ({
  useNavigation: () => ({ setOptions: () => undefined }),
}));
vi.mock('@/session/VideoDownloadButton', () => ({ VideoDownloadButton: (props: any) => {
  runtime.nodes.set('message.videoDownload', props); return null;
} }));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: any) => children,
  useSafeAreaInsets: () => runtime.insets,
}));
vi.mock("lucide-react-native", () => ({
  Download: () => null,
  FolderDown: () => null,
  MessageSquarePlus: () => null,
  Pen: () => null,
  Share: () => null,
  Undo2: () => null,
  X: () => null,
  CircleAlert: () => null,
  ChevronLeft: () => null,
  ChevronRight: () => null,
  Ellipsis: () => null,
  Minus: () => null,
  Plus: () => null,
  Maximize: () => null,
  Redo2: () => null,
}));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
vi.mock("react-native", async () => {
  const { createElement, useImperativeHandle } = await import("react");
  const view = (name: string) => (props: any) => {
    runtime.nodes.set(props.testID ?? name, props);
    if (props.pointerEvents === "none" && !props.children && props.style?.[1]?.current) runtime.backdrop = props.style[1];
    const ref = (node: HTMLElement | null) => { if (node) runtime.styles.set(node, props.style); };
    return createElement("div", { 'data-testid': props.testID, 'data-native-name': name, ref }, props.children as ReactNode);
  };
  return {
    View: view("View"),
    ScrollView: view("ScrollView"),
    Pressable: view("Pressable"),
    Modal: view("Modal"),
    Text: view("Text"),
    ActivityIndicator: view("ActivityIndicator"),
    StatusBar: () => null,
    Alert: { alert: (...args: any[]) => runtime.alerts.push(args as any) },
    Image: view("Image"),
    Platform: { get OS() { return "android"; } },
    StyleSheet: {
      create: (s: unknown) => s,
      absoluteFill: {},
      hairlineWidth: 1,
    },
    useWindowDimensions: () => runtime.dimensions,
    FlatList: (props: any) => {
      runtime.nodes.set("FlatList", props);
      useImperativeHandle(
        props.ref,
        () => ({ scrollToOffset: runtime.scrollToOffset }),
        [],
      );
      const index = runtime.renderPageIndex;
      return <>{props.ListHeaderComponent}{props.data.length ? props.renderItem({ item: props.data[index], index }) : null}</>;
    },
  };
});
vi.mock("@/session/NativeVideoPlayer", async () => ({
  NativeVideoPlayer: (props: any) => {
    runtime.nodes.set(props.testID ?? "NativeVideoPlayer", props);
    if (props.startAt) runtime.resumes.push({ url: props.url, startAt: props.startAt });
    return null;
  },
}));
vi.mock("@/session/mediaPlayerWebView", async () => ({
  RemoteMediaPlayerWebView: (props: any) => {
    runtime.nodes.set(props.testID ?? "RemoteMediaPlayerWebView", props);
    return null;
  },
}));
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
}));
vi.mock("expo-image", async () => ({
  Image: (await import("react-native")).Image,
}));
vi.mock("@/platform/gestureHandler", async () => {
  const { View } = await import("react-native");
  const make = (kind: string) => {
    const node: GestureNode = { kind, handlers: {}, options: {} };
    const chain: any = new Proxy(node, {
      get(target, key: string) {
        if (key === "children") return target.children;
        if (key in target) return target[key as keyof GestureNode];
        return (value: any) => {
          if (key.startsWith("on")) node.handlers[key] = value;
          else node.options[key] = value;
          return chain;
        };
      },
    });
    return chain;
  };
  return {
    GestureHandlerRootView: View,
    GestureDetector: ({
      gesture,
      children,
    }: {
      gesture: GestureNode;
      children: ReactNode;
    }) => {
      runtime.gesture = gesture;
      return children;
    },
    Gesture: {
      Pan: () => make("Pan"),
      Pinch: () => make("Pinch"),
      Tap: () => make("Tap"),
      Exclusive: (...children: GestureNode[]) => ({
        kind: "Exclusive",
        children,
      }),
      Simultaneous: (...children: GestureNode[]) => ({
        kind: "Simultaneous",
        children,
      }),
    },
  };
});
vi.mock("react-native-reanimated", async () => {
  const { useRef } = await import("react");
  const native = await import("react-native");
  const cancel = (cell: Pick<Value, "animation">) => {
    const old = cell.animation;
    cell.animation = undefined;
    old?.done?.(false);
  };
  const timing = (
    target: number,
    _config?: unknown,
    done?: Animation["done"],
  ) => ({ target, done });
  return {
    default: { View: native.View, createAnimatedComponent: (component: unknown) => component },
    useSharedValue: (initial: number) => {
      const ref = useRef<Value | null>(null);
      if (!ref.current) {
        let current = initial;
        const cell = {
          get value() {
            return current;
          },
          set value(next: number | Animation) {
            cancel(cell);
            if (typeof next === "number") current = next;
            else if (runtime.immediate || (!next.decay && current === next.target)) {
              current = next.target;
              next.done?.(true);
            } else cell.animation = next;
          },
          animation: undefined as Animation | undefined,
        };
        ref.current = cell as Value;
        runtime.values.push(ref.current);
      }
      return ref.current;
    },
    useAnimatedStyle: (calculate: () => unknown) => ({
      get current() {
        return calculate();
      },
    }),
    runOnJS: (fn: Handler) => fn,
    cancelAnimation: cancel,
    withTiming: timing,
    withSpring: (target: number, config?: { velocity?: number }, done?: Animation['done']) =>
      ({ target, done, velocity: config?.velocity }),
    withDecay: (decay: NonNullable<Animation["decay"]>, done?: Animation["done"]) => ({
      target: decay.velocity > 0 ? decay.clamp[1] : decay.clamp[0],
      done,
      decay,
    }),
  };
});

let root: Root;
let container: HTMLDivElement;
const isMounted = (id: string) => !!container.querySelector(`[data-testid="${id}"]`);
const activePosition = () => {
  const list = runtime.nodes.get('FlatList');
  const index = list.data.findIndex((item: any, i: number) => list.renderItem({ item, index: i }).props.active);
  return `${index + 1} / ${list.data.length}`;
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  runtime.resumes.length = 0;
  runtime.nodes.clear();
  runtime.values = [];
  runtime.immediate = false;
  runtime.reduceMotion = false;
  runtime.dimensions = { width: 400, height: 800 };
  runtime.insets = { top: 40, bottom: 20, left: 0, right: 0 };
  runtime.alerts = [];
  runtime.scrollToOffset.mockClear();
  runtime.renderPageIndex = 0;
  root = createRoot((container = document.createElement("div")));
});
afterEach(() => act(() => root.unmount()));

function mount(overrides: Partial<ImageLightboxProps> = {}) {
  const image = {
    key: "one",
    url: "https://example.invalid/image.png",
    title: "Image",
    subtitle: "",
    payload: {
      kind: "media",
      media: {
        kind: "image",
        url: "https://example.invalid/image.png",
        previewable: true,
      },
    },
  } as ImageLightboxProps["images"][number];
  const props: ImageLightboxProps = {
    images: [image, { ...image, key: "two" }],
    initialUrl: image.url,
    onClose: vi.fn(),
    ...overrides,
  };
  const render = () => {
    act(() => root.render(<ImageLightbox {...props} />));
  };
  render();
  return { props, render };
}

it('registers the full-screen image preview until it is removed', () => {
  expect(hasActiveNativeModal()).toBe(false);
  mount();
  expect(hasActiveNativeModal()).toBe(true);
  act(() => root.render(null));
  expect(hasActiveNativeModal()).toBe(false);
});

describe('pending image gallery updates', () => {
  const collect = (thumbs: MobileOutboxThumb[]) => collectMobileMessageGalleryImages([{
    type: 'pending_send', key: 'pending', clientId: 'pending', phase: 'queued', text: '',
    thumbs, attachmentCount: thumbs.length, uploadedCount: 0, fileCount: 0, queueIndex: 1,
    sentInlineTokens: [], errorText: null, actions: null, hint: null,
  }]);
  const thumbs = [0, 1].map((index) => ({ key: `pending-slot-${index}`, uri: `file:///temporary-${index}.jpg`,
    ossRef: null, uploading: true }));

  it.each([false, true])('closes and cannot submit an old image after its source row loses all images (annotating: %s)', async (annotating) => {
    const initial = collect(thumbs);
    const onClose = vi.fn();
    const onShareImage = vi.fn();
    const onSubmit = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onClose, onShareImage,
      annotation: { submitLabel: 'Send', onSubmit } });
    if (annotating) {
      act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
      press('message.imageLightboxAnnotateButton');
      const draw = gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
      fire(draw, 'onStart', { x: 100, y: 200 });
      fire(draw, 'onFinalize', {}, true);
    }
    props.images = lightboxImagesForPayload(collect([]), initial[0].payload, 'pending', props.images, true);
    render();
    expect(props.images).toEqual([]);
    expect(onClose).toHaveBeenCalledOnce();
    if (annotating) press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onShareImage).not.toHaveBeenCalled();
  });

  it.each(['remote middle removal', 'local cancellation', 'settling expiry', 'outbox cancellation']
    .flatMap((reason) => [false, true].map((annotating) => ({ reason, annotating }))))(
    'closes the removed pending image after $reason (annotating: $annotating)', async ({ reason, annotating }) => {
      const file: RemoteSerializedAttachment = { id: 'photo', name: 'photo.jpg', category: 'image',
        path: 'https://example.invalid/photo.jpg', mimeType: 'image/jpeg', ext: 'jpg', size: 100 };
      const target = { clientId: 'target', text: '', chatMessage: {}, files: [file] } as unknown as QueuedRemoteMessage;
      const head = { ...target, clientId: 'head', files: [] };
      const before = reason === 'remote middle removal' ? [head, target] : [target];
      const after = reason === 'remote middle removal' ? [head] : [];
      const input = { outbox: [], hiddenClientIds: new Set<string>(), sendingClientIds: new Set<string>(),
        editingClientId: null, steeringClientIds: new Set<string>(), presentationByClientId: new Map() };
      const sourceKey = pendingSendItemKey(target.clientId);
      const initial = reason === 'outbox cancellation'
        ? collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: [], settling: [],
          outbox: [outboxDisplayItem(buildOutboxItem({ sessionId: 's', clientId: target.clientId, text: '',
            permissionModeAtSend: 'ask', readyAttachments: [file], readyPreviews: ['file:///preview.jpg'], claimedUploads: [] }))] }))
        : collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: before, settling: [] }));
      const clicked = initial[0].payload;
      const onClose = vi.fn();
      const onShareImage = vi.fn();
      const onSubmit = vi.fn();
      const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onClose, onShareImage,
        annotation: { submitLabel: 'Send', onSubmit } });
      if (annotating) {
        act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
        press('message.imageLightboxAnnotateButton');
        const draw = gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
        fire(draw, 'onStart', { x: 100, y: 200 });
        fire(draw, 'onFinalize', {}, true);
      } else {
        expect(runtime.nodes.has('message.imageLightboxShareButton')).toBe(true);
      }
      const settling = reason === 'outbox cancellation' ? [] : computeVanishedQueueItems({ previous: before, current: after,
        previousSteeringClientIds: new Set(), currentSteeringClientIds: new Set(), hiddenClientIds: new Set(),
        locallyRemovedClientIds: new Set(reason === 'local cancellation' ? [target.clientId] : []) });
      expect(settling.map((item) => item.clientId)).toEqual(reason === 'settling expiry' ? [target.clientId] : []);
      if (reason === 'settling expiry') {
        props.images = lightboxImagesForPayload([], clicked, sourceKey, props.images, false, true);
        render();
        expect(onClose).not.toHaveBeenCalled();
      }
      const current = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: after, settling: [] }));
      props.images = lightboxImagesForPayload(current, clicked, sourceKey, props.images, false, false);
      runtime.nodes.clear();
      render();
      expect(props.images).toEqual([]);
      expect(onClose).toHaveBeenCalledOnce();
      expect(runtime.nodes.has('message.imageLightboxShareButton')).toBe(false);
      if (runtime.nodes.has('message.imageLightboxAnnotationSubmit')) press('message.imageLightboxAnnotationSubmit');
      await act(async () => { await Promise.resolve(); });
      expect(onShareImage).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it.each(['ready', 'uploading', 'remote-only'])('preserves annotations through the real %s outbox-to-queue handoff', (phase) => {
    const file: RemoteSerializedAttachment = { id: 'photo', name: 'same.jpg', category: 'image',
      path: 'cindy-oss-attach://photo', url: phase === 'remote-only' ? 'https://example.invalid/original.jpg' : 'cindy-oss-attach://photo',
      mimeType: 'image/jpeg', ext: 'jpg', size: 100 };
    const pdf = { ...file, id: 'pdf', category: 'pdf' as const, name: 'doc.pdf' };
    let item = buildOutboxItem({ sessionId: 's', clientId: 'pending', text: '', permissionModeAtSend: 'ask',
      readyAttachments: phase === 'uploading' ? [pdf] : [pdf, file],
      readyPreviews: [null, phase === 'remote-only' ? null : 'file:///temporary.jpg'],
      claimedUploads: phase !== 'uploading' ? [] : [
        { localId: 'upload', failed: false, kind: 'image', previewUri: 'file:///temporary.jpg' },
      ] });
    const previews: SentMessageImagePreviews = new Map();
    const input = { settling: [], hiddenClientIds: new Set<string>(), sendingClientIds: new Set<string>(),
      editingClientId: null, steeringClientIds: new Set<string>(), presentationByClientId: new Map() };
    const initial = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input,
      queue: [], outbox: [outboxDisplayItem(item)] }));
    const clicked = initial[0].payload;
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url,
      annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    if (phase === 'uploading') item = outboxItemWithUpload(item, 'upload', file);
    props.images = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input,
      queue: [], outbox: [outboxDisplayItem(item)] }));
    render();
    rememberSentMessageImagePreviews(previews, 's', item.clientId, outboxItemAttachments(item),
      () => (phase === 'remote-only' ? null : 'file:///durable.jpg'), (attachment) => {
        const slot = item.attachmentSlots.findIndex((entry) => entry?.id === attachment.id);
        return `${item.clientId}-slot-${slot}`;
      });
    const collectQueued = (attachment: RemoteSerializedAttachment) => collectMobileMessageGalleryImages(buildPendingSendItems({
      ...input, outbox: [], queue: [{ clientId: 'pending', text: '', chatMessage: {}, files: [pdf, attachment] } as unknown as QueuedRemoteMessage],
      getImagePreview: (clientId, index, name, id) => getSentMessageImagePreview(previews, 's', clientId, index, name, id),
    }));
    const queued = collectQueued({ ...file, url: 'https://example.invalid/materialized.jpg' });
    props.images = lightboxImagesForPayload(queued, clicked, 'message-pending', props.images, true);
    render();
    const page = () => runtime.nodes.get('FlatList').renderItem({ item: props.images[0], index: 0 }).props;
    expect(queued[0].key).toBe(initial[0].key);
    expect(queued[0].previewUri).toBe(phase === 'remote-only' ? undefined : 'file:///durable.jpg');
    expect(page().annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page().annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    expect(page().naturalSize).toEqual({ width: 400, height: 800 });
    const replaced = collectQueued({ ...file, id: 'replacement', url: queued[0].url });
    props.images = lightboxImagesForPayload(replaced, clicked, 'message-pending', props.images, true);
    render();
    expect(replaced[0].key).not.toBe(initial[0].key);
    expect(page().annotationStrokes).toEqual([]);
    expect(page().annotationDraftStroke).toBeNull();
    expect(page().naturalSize).toBeNull();
  });

  it.each([
    ['failed', true], ['failed', false], ['sending', true], ['sending', false],
  ] as const)('keeps a rehydrated %s outbox image and its strokes through queue/formal handoff (local preview: %s)', async (state, localPreview) => {
    const files: RemoteSerializedAttachment[] = [0, 1].map((index) => ({ id: `photo-${index}`, name: `photo-${index}.jpg`,
      category: 'image', path: `cindy-oss-attach://photo-${index}`, mimeType: 'image/jpeg', ext: 'jpg', size: 100,
      sha256: String(index).repeat(64), ...(index === 1 ? { url: 'https://example.invalid/restored-1.jpg' } : {}) }));
    const pdf = { ...files[0], id: 'pdf', name: 'document.pdf', category: 'pdf' as const };
    const item = buildOutboxItem({ sessionId: 's', clientId: 'pending', text: '', permissionModeAtSend: 'ask',
      readyAttachments: [files[0], pdf, files[1]], claimedUploads: [],
      readyPreviews: [null, null, localPreview ? 'file:///durable-1.jpg' : null] });
    const disk = new Map<string, string>();
    const storage = { getAllKeys: async () => [...disk.keys()], getItem: async (key: string) => disk.get(key) ?? null,
      setItem: async (key: string, value: string) => { disk.set(key, value); }, removeItem: async (key: string) => { disk.delete(key); } };
    const initialStore = createDurableOutbox(storage);
    await initialStore.activate('account');
    await initialStore.add({ version: 1, accountId: 'account', deviceId: 'desktop', item, state,
      sendAtMs: 1, createdAt: 1, uploads: [] } satisfies DurableOutboxRecord);
    const restored = createDurableOutbox(storage);
    await restored.activate('account');
    const row = restored.getSnapshot()[0];
    const onSending = vi.fn();
    const unsubscribe = observeDurableOutboxSending(restored, 'desktop', 's', onSending, vi.fn());
    try {
      const previews: SentMessageImagePreviews = new Map();
      rememberOutboxImagePreviews(previews, 's', row.item, new Set([item.clientId]));
      const getPreview: GetSentMessageImagePreview = (...args) => getSentMessageImagePreview(previews, 's', ...args);
      const input = { settling: [], hiddenClientIds: new Set<string>(), sendingClientIds: new Set<string>(),
        editingClientId: null, steeringClientIds: new Set<string>(), presentationByClientId: new Map(), getImagePreview: getPreview };
      const initial = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: [], outbox: [outboxDisplayItem(row.item)] }));
      expect(initial).toHaveLength(1);
      expect(initial[0].key).toBe('pending-slot-2');
      const clicked = initial[0].payload;
      const { props, render } = mount({ images: initial, initialUrl: initial[0].url, initialImageKey: initial[0].key,
        annotation: { submitLabel: 'Send', onSubmit: vi.fn() } });
      act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
      press('message.imageLightboxAnnotateButton');
      const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
      fire(draw(), 'onStart', { x: 100, y: 200 });
      fire(draw(), 'onFinalize', {}, true);
      fire(draw(), 'onStart', { x: 200, y: 400 });
      const queuedFiles = [files[0], pdf, files[1]].map((file, index) => ({ ...file, url: `https://example.invalid/queued-${index}.jpg` }));
      const queued = { clientId: item.clientId, text: '', chatMessage: {}, files: queuedFiles } as unknown as QueuedRemoteMessage;
      await restored.update(row, { state: 'queued' });
      await restored.update(restored.getSnapshot()[0], { state: 'sending', prepared: queued });
      expect(onSending).not.toHaveBeenCalled();
      rememberSentMessageImagePreviews(previews, 's', item.clientId, queuedFiles, () => null);
      const queueGallery = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: [queued], outbox: [] }));
      const formal = collectMobileMessageGalleryImages(buildMobileMessageRenderItems([{
        id: 'server', clientId: item.clientId, sessionId: 's', role: 'user', toolUseId: null, agentMeta: null,
        createdAt: '2026-10-16T00:00:00.000Z', content: { images: files.map((file, index) => ({
          name: file.name, sha256: file.sha256, url: `https://example.invalid/formal-${index}.jpg`,
        })) },
      }]), undefined, undefined, 's', getPreview);
      for (const gallery of [queueGallery, formal]) {
        props.images = lightboxImagesForPayload(gallery, clicked, 'message-pending', props.images, true);
        render();
        expect(props.images).toHaveLength(2);
        expect(props.images[1].key).toBe(initial[0].key);
        const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
        expect(page.active).toBe(true);
        expect(page.annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
        expect(page.annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
        expect(page.naturalSize).toEqual({ width: 400, height: 800 });
      }
    } finally {
      unsubscribe();
    }
  });

  it('keeps the current page, paging and sharing after URLs settle and the pending row leaves', async () => {
    const initial = collect(thumbs);
    const clicked = initial[1].payload;
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: clicked.media.url, onShareImage });
    expect(runtime.nodes.get('FlatList').initialScrollIndex).toBe(1);
    const updated = collect(thumbs.map((thumb, index) => ({
      ...thumb, uploading: false, ossRef: `https://example.invalid/settled-${index}.jpg`,
    })));
    props.images = lightboxImagesForPayload(updated, clicked, 'pending', props.images);
    render();
    expect(activePosition()).toBe('2 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(updated[1].url);
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
    props.images = lightboxImagesForPayload([], clicked, 'pending', props.images, false, true);
    render();
    expect(runtime.nodes.get('FlatList').data).toHaveLength(2);
    expect(activePosition()).toBe('1 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(updated[0].url);
  });

  it.each([
    ['hash', false], ['hash', true], ['materialized queue', false], ['materialized queue', true],
  ] as const)('keeps the second image and its strokes through formal history (%s, gap: %s)', async (proof, gap) => {
    const files: RemoteSerializedAttachment[] = [0, 1].map((index) => ({ id: `photo-${index}`, name: `photo-${index}.jpg`,
      category: 'image', path: `cindy-oss-attach://photo-${index}`, mimeType: 'image/jpeg', ext: 'jpg', size: 100,
      ...(proof === 'hash' ? { sha256: String(index).repeat(64) } : {}) }));
    let item = buildOutboxItem({ sessionId: 's', clientId: 'pending', text: '', permissionModeAtSend: 'ask',
      readyAttachments: [], claimedUploads: files.map((file, index) => ({ localId: file.id, failed: false,
        kind: 'image', ...(index === 1 ? { previewUri: 'file:///temporary-1.jpg' } : {}) })) });
    const input = { settling: [], hiddenClientIds: new Set<string>(), sendingClientIds: new Set<string>(),
      editingClientId: null, steeringClientIds: new Set<string>(), presentationByClientId: new Map() };
    const initial = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, queue: [], outbox: [outboxDisplayItem(item)] }));
    expect(initial).toHaveLength(1);
    const clicked = initial[0].payload;
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, initialImageKey: initial[0].key,
      annotation: { submitLabel: 'Send', onSubmit },
      onResolveRemoteMedia: async (media) => ({ url: `file:///${media.url.split('/').at(-1)}`, ossKey: '',
        mimeType: 'image/jpeg', size: 100, expiresAt: '9999-01-01', previewable: true }) });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    for (const file of files) item = outboxItemWithUpload(item, file.id, file);
    const previews: SentMessageImagePreviews = new Map();
    rememberSentMessageImagePreviews(previews, 's', item.clientId, outboxItemAttachments(item),
      (file) => (file.id === files[1].id ? 'file:///durable-1.jpg' : null),
      (file) => `${item.clientId}-slot-${item.attachmentSlots.findIndex((entry) => entry?.id === file.id)}`);
    const getPreview: GetSentMessageImagePreview = (...args) => getSentMessageImagePreview(previews, 's', ...args);
    if (proof === 'materialized queue') {
      const queuedFiles = files.map((file, index) => ({ ...file, url: `cindy-media://blobs/formal-${index}.jpg` }));
      rememberSentMessageImagePreviews(previews, 's', item.clientId, queuedFiles, () => null);
      const queued = collectMobileMessageGalleryImages(buildPendingSendItems({ ...input, outbox: [],
        queue: [{ clientId: item.clientId, text: '', chatMessage: {}, files: queuedFiles } as unknown as QueuedRemoteMessage],
        getImagePreview: getPreview }));
      props.images = lightboxImagesForPayload(queued, clicked, 'message-pending', props.images, true);
      await act(async () => { render(); });
      expect(props.images[1].key).toBe(initial[0].key);
    }
    if (gap) {
      props.images = lightboxImagesForPayload([], clicked, 'message-pending', props.images, false, true);
      render();
    }
    const formal = collectMobileMessageGalleryImages(buildMobileMessageRenderItems([{
      id: 'server-id', clientId: item.clientId, sessionId: 's', role: 'user', toolUseId: null,
      agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z', content: { images: files.map((file, index) => ({
        name: file.name, sha256: file.sha256, url: `cindy-media://blobs/formal-${index}.jpg`,
      })) },
    }]), undefined, undefined, 's', getPreview);
    props.images = lightboxImagesForPayload(formal, clicked, 'message-pending', props.images, true);
    await act(async () => { render(); });
    expect(props.images[1].key).toBe(initial[0].key);
    const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    expect(page.active).toBe(true);
    expect(page.annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page.annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    expect(page.naturalSize).toEqual({ width: 400, height: 800 });
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([props.images[1], 'file:///formal-1.jpg',
      [{ points: [{ x: 0.25, y: 0.25 }] }, { points: [{ x: 0.5, y: 0.5 }] }],
      { mimeType: 'image/jpeg', naturalWidth: 400, naturalHeight: 800 }]);
  });

  it.each([
    ['hash', false, 1], ['hash', true, 1], ['url', false, 1], ['url', true, 1],
    ['hash', false, 65], ['hash', true, 65],
  ] as const)('keeps a remote queued image through formal history without a local preview (%s, gap: %s, live messages: %s)', async (proof, gap, liveCount) => {
    const files: RemoteSerializedAttachment[] = [0, 1].map((index) => ({ id: `photo-${index}`, name: `photo-${index}.jpg`,
      category: 'image', path: index === 0 ? 'cindy-oss-attach://unreadable' : 'cindy-media://blobs/queued-1.jpg',
      mimeType: 'image/jpeg', ext: 'jpg', size: 100, ...(proof === 'hash' ? { sha256: String(index).repeat(64) } : {}) }));
    const previews: SentMessageImagePreviews = new Map();
    const getPreview: GetSentMessageImagePreview = (...args) => getSentMessageImagePreview(previews, 's', ...args);
    const liveClientIds = new Set(['pending', ...Array.from({ length: liveCount - 1 }, (_, index) => `other-${index}`)]);
    for (const clientId of liveClientIds) {
      rememberSentMessageImagePreviews(previews, 's', clientId, files, () => null, undefined, liveClientIds);
    }
    const initial = collectMobileMessageGalleryImages(buildPendingSendItems({
      queue: [{ clientId: 'pending', text: '', chatMessage: {}, files } as unknown as QueuedRemoteMessage],
      settling: [], outbox: [], hiddenClientIds: new Set(), sendingClientIds: new Set(), editingClientId: null,
      steeringClientIds: new Set(), presentationByClientId: new Map(), getImagePreview: getPreview,
    }));
    expect(initial).toHaveLength(1);
    expect(initial[0].previewUri).toBeUndefined();
    const clicked = initial[0].payload;
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, initialImageKey: initial[0].key,
      annotation: { submitLabel: 'Send', onSubmit },
      onResolveRemoteMedia: async (media) => ({ url: `file:///${media.url.split('/').at(-1)}`, ossKey: '',
        mimeType: 'image/jpeg', size: 100, expiresAt: '9999-01-01', previewable: true }) });
    await act(async () => { await Promise.resolve(); });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    if (gap) {
      props.images = lightboxImagesForPayload([], clicked, 'message-pending', props.images, false, true);
      render();
    }
    const formalUrls = ['cindy-media://blobs/formal-0.jpg', proof === 'hash'
      ? 'cindy-media://blobs/formal-1.jpg' : files[1].path];
    const formal = collectMobileMessageGalleryImages(buildMobileMessageRenderItems([{
      id: 'server-id', clientId: 'pending', sessionId: 's', role: 'user', toolUseId: null,
      agentMeta: null, createdAt: '2026-01-01T00:00:00.000Z', content: { images: files.map((file, index) => ({
        name: file.name, sha256: file.sha256, url: formalUrls[index],
      })) },
    }]), undefined, undefined, 's', getPreview);
    props.images = lightboxImagesForPayload(formal, clicked, 'message-pending', props.images, true);
    await act(async () => { render(); });
    expect(props.images[1].key).toBe(initial[0].key);
    const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    expect(page.active).toBe(true);
    expect(page.annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page.annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    expect(page.naturalSize).toEqual({ width: 400, height: 800 });
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([props.images[1], `file:///${formalUrls[1].split('/').at(-1)}`,
      [{ points: [{ x: 0.25, y: 0.25 }] }, { points: [{ x: 0.5, y: 0.5 }] }],
      { mimeType: 'image/jpeg', naturalWidth: 400, naturalHeight: 800 }]);
  });

  it.each(['ph://photo', 'content://media/1', 'assets-library://photo'])('previews %s but waits for a materialized file before enabling actions', async (uri) => {
    const thumb = { key: 'pending-slot-0', uri, ossRef: null, uploading: true };
    const initial = collect([thumb]);
    const onShareImage = vi.fn();
    const onSubmit = vi.fn<NonNullable<ImageLightboxProps['annotation']>['onSubmit']>(() => new Promise<void>(() => undefined));
    const onResolveRemoteMedia = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: uri,
      onShareImage, onResolveRemoteMedia, annotation: { submitLabel: 'Send', allowDirectSubmit: true, onSubmit } });
    const preview = runtime.nodes.get('message.imageLightboxPreviewLayer') ?? runtime.nodes.get('Image');
    act(() => preview.onLoad({ source: { width: 400, height: 800 } }));
    expect(preview.source.uri).toBe(uri);
    doubleTapAtCorner();
    finishAnimations();
    expect(runtime.nodes.get('message.imageLightboxTransformLayer').style[1].current.transform[4].scale).toBe(2.5);
    doubleTapAtCorner();
    finishAnimations();
    expect(runtime.nodes.get('message.imageLightboxAnnotateButton').disabled).toBe(true);
    expect(runtime.nodes.has('message.imageLightboxShareButton')).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxSendToChatButton').disabled).toBe(true);
    press('message.imageLightboxAnnotateButton');
    press('message.imageLightboxSendToChatButton');
    await act(async () => { await Promise.resolve(); });
    expect(onShareImage).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onResolveRemoteMedia).not.toHaveBeenCalled();
    props.images = collect([{ ...thumb, uri: 'file:///materialized.jpg', uploading: false }]);
    render();
    expect(props.images[0].key).toBe(initial[0].key);
    expect(runtime.nodes.get('message.imageLightboxAnnotateButton').disabled).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxShareButton').disabled).toBe(false);
    await act(async () => { press('message.imageLightboxShareButton'); });
    expect(onShareImage.mock.calls[0]?.[1]).toBe('file:///materialized.jpg');
    press('message.imageLightboxAnnotateButton');
    const draw = gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw, 'onStart', { x: 100, y: 200 });
    fire(draw, 'onFinalize', {}, true);
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]?.[1]).toBe('file:///materialized.jpg');
    expect(onSubmit.mock.calls[0]?.[2]).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
  });

  it.each([
    ['image', false], ['image', true], ['pdf', false], ['pdf', true],
  ] as const)('keeps an unchanged image when an earlier %s is removed (local preview: %s)', (category, local) => {
    const first: RemoteSerializedAttachment = { id: 'first', name: 'first', category,
      path: 'cindy-oss-attach://first', size: 100, ext: 'jpg', mimeType: 'image/jpeg' };
    const target: RemoteSerializedAttachment = { ...first, id: 'target', name: 'target.jpg', category: 'image',
      path: 'https://example.invalid/target.jpg' };
    const previews: SentMessageImagePreviews = new Map();
    if (local) rememberSentMessageImagePreviews(previews, 's', 'pending', [first, target],
      (file) => (file.id === target.id ? 'file:///target.jpg' : null),
      (file) => `pending-slot-${file.id === target.id ? 1 : 0}`);
    const getPreview: GetSentMessageImagePreview = (...args) => getSentMessageImagePreview(previews, 's', ...args);
    const queued = (files: RemoteSerializedAttachment[]) => collectMobileMessageGalleryImages(buildPendingSendItems({
      queue: [{ clientId: 'pending', text: '', chatMessage: {}, files } as unknown as QueuedRemoteMessage],
      settling: [], outbox: [], hiddenClientIds: new Set(), sendingClientIds: new Set(), editingClientId: null,
      steeringClientIds: new Set(), presentationByClientId: new Map(), getImagePreview: local ? getPreview : undefined,
    }));
    const initial = queued([first, target]);
    expect(initial).toHaveLength(1);
    const clicked = initial[0].payload;
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url,
      annotation: { submitLabel: 'Send', onSubmit: vi.fn() } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    const current = queued([{ ...target, path: 'https://example.invalid/settled.jpg' }]);
    props.images = lightboxImagesForPayload(current, clicked, 'message-pending', props.images, true);
    render();
    expect(current[0].key).toBe(initial[0].key);
    const page = () => runtime.nodes.get('FlatList').renderItem({ item: props.images[0], index: 0 }).props;
    expect(page().annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page().annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    expect(page().naturalSize).toEqual({ width: 400, height: 800 });
    props.images = lightboxImagesForPayload(queued([{ ...target, id: 'replacement' }]), clicked, 'message-pending', props.images, true);
    render();
    expect(page().annotationStrokes).toEqual([]);
    expect(page().annotationDraftStroke).toBeNull();
    expect(page().naturalSize).toBeNull();
  });

  it('anchors the current image when an earlier pending placeholder becomes readable', () => {
    const initial = collect([{ ...thumbs[0], uri: null }, thumbs[1]]);
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url });
    props.images = collect(thumbs);
    render();
    expect(activePosition()).toBe('2 / 2');
    expect(runtime.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 400 });
  });

  it.each([false, true])('keeps the selected queue image after a readable earlier image is removed and the rest reorder (local: %s)', async (local) => {
    const files: RemoteSerializedAttachment[] = ['first', 'target', 'tail'].map((id) => ({
      id, name: `${id}.jpg`, category: 'image', path: `https://example.invalid/${id}.jpg`,
      size: 100, mimeType: 'image/jpeg', ext: 'jpg',
    }));
    const previews: SentMessageImagePreviews = new Map();
    if (local) rememberSentMessageImagePreviews(previews, 's', 'pending', files, (file) => `file:///${file.id}.jpg`,
      (file) => `pending-slot-${files.indexOf(file)}`);
    const getPreview: GetSentMessageImagePreview = (...args) => getSentMessageImagePreview(previews, 's', ...args);
    const queued = (attachments: RemoteSerializedAttachment[]) => collectMobileMessageGalleryImages(buildPendingSendItems({
      queue: [{ clientId: 'pending', text: '', chatMessage: {}, files: attachments } as unknown as QueuedRemoteMessage],
      settling: [], outbox: [], hiddenClientIds: new Set(), sendingClientIds: new Set(), editingClientId: null,
      steeringClientIds: new Set(), presentationByClientId: new Map(), getImagePreview: local ? getPreview : undefined,
    }));
    const initial = queued(files);
    const clicked = initial[1].payload;
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[1].url, initialImageKey: initial[1].key, onShareImage });
    for (const attachments of [files.slice(1), [files[2], files[1]]]) {
      props.images = lightboxImagesForPayload(queued(attachments), clicked, 'message-pending', props.images, true);
      render();
      const index = props.images.findIndex((image) => image.key === initial[1].key);
      expect(index).toBe(attachments.indexOf(files[1]));
      expect(activePosition()).toBe(`${index + 1} / 2`);
      await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
      expect(onShareImage.mock.lastCall?.[0].url).toBe(files[1].path);
    }
  });

  it.each([0, 1])('follows the replacement of pending slot %i instead of a neighbor with the same old URL', async (index) => {
    const original = thumbs.map((thumb) => ({ ...thumb, uri: 'https://example.invalid/duplicate.jpg' }));
    const initial = collect(original);
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onShareImage });
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: index * 400 } } }));
    const replacement = { ...original[index], key: `${original[index].key}:replaced`, uri: 'https://example.invalid/replacement.jpg' };
    props.images = collect(original.map((thumb, slot) => (slot === index ? replacement : thumb)));
    render();
    expect(activePosition()).toBe(`${index + 1} / 2`);
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(replacement.uri);
  });

  it.each([0, 1])('opens the clicked pending slot %i when multiple attachments have the same URL', (index) => {
    const images = collect(thumbs.map((thumb) => ({ ...thumb, uri: 'https://example.invalid/duplicate.jpg' })));
    mount({ images, initialUrl: images[index].url, initialImageKey: images[index].key });
    const list = runtime.nodes.get('FlatList');
    expect(list.initialScrollIndex).toBe(index);
    expect(list.renderItem({ item: images[index], index }).props.active).toBe(true);
    expect(activePosition()).toBe(`${index + 1} / 2`);
  });

  it('keeps the replacement and its annotation when an earlier image becomes readable', async () => {
    const initial = collect([thumbs[1]]);
    const replacement = { ...thumbs[1], key: `${thumbs[1].key}:replacement`, uri: 'file:///replacement.jpg' };
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url,
      annotation: { submitLabel: 'Send', onSubmit } });
    props.images = collect([replacement]);
    render();
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    props.images = collect([thumbs[0], replacement]);
    render();
    const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    expect(page.active).toBe(true);
    expect(page.annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page.annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([
      props.images[1], replacement.uri,
      [{ points: [{ x: 0.25, y: 0.25 }] }, { points: [{ x: 0.5, y: 0.5 }] }],
      { mimeType: undefined, naturalWidth: 400, naturalHeight: 800 },
    ]);
  });

  it.each([false, true])('follows the pending slot when replacement and an earlier upload settle together (paged: %s)', async (paged) => {
    const waiting = [{ ...thumbs[0], uri: null }, thumbs[1]];
    const initial = collect(paged ? thumbs : waiting);
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onShareImage });
    if (paged) {
      act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
      props.images = collect(waiting);
      render();
    }
    const replacement = { ...thumbs[1], key: 'replacement', uri: thumbs[0].uri };
    props.images = collect([thumbs[0], replacement]);
    render();
    const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    expect(page.active).toBe(true);
    expect(activePosition()).toBe('2 / 2');
    expect(runtime.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 400 });
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0]).toBe(props.images[1].payload.media);
  });

  it('clears old strokes and dimensions on a replacement that arrives with an earlier readable page', async () => {
    const initial = collect([{ ...thumbs[0], uri: null }, thumbs[1]]);
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url,
      annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    const replacement = { ...thumbs[1], key: 'replacement', uri: 'file:///replacement.jpg' };
    props.images = collect([thumbs[0], replacement]);
    render();
    const page = runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    expect(page.active).toBe(true);
    expect(page.annotating).toBe(true);
    expect(page.annotationStrokes).toEqual([]);
    expect(page.annotationDraftStroke).toBeNull();
    expect(page.naturalSize).toBeNull();
    const activePage = () => runtime.nodes.get('FlatList').renderItem({ item: props.images[1], index: 1 }).props;
    act(() => activePage().onNaturalSize(props.images[1].key, { width: 800, height: 400 }));
    act(() => activePage().onDrawPoint('start', 200, 400, 0, 0, 1));
    act(() => activePage().onDrawPoint('end', 200, 400, 0, 0, 1));
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([
      props.images[1], replacement.uri, [{ points: [{ x: 0.5, y: 0.5 }] }],
      { mimeType: undefined, naturalWidth: 800, naturalHeight: 400 },
    ]);
  });

  it('refreshes the pending slot when removing an unreadable thumbnail leaves the readable page unchanged', async () => {
    const waiting = [{ ...thumbs[0], uri: null },
      { ...thumbs[0], key: 'another-waiting', uri: null }, thumbs[1]];
    const initial = collect(waiting);
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onShareImage });
    props.images = collect(waiting.slice(1));
    render();
    const replacement = { ...thumbs[1], key: 'replacement', uri: 'file:///replacement.jpg' };
    props.images = collect([{ ...waiting[1], uri: 'file:///earlier.jpg' }, replacement]);
    render();
    expect(activePosition()).toBe('2 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0]).toBe(props.images[1].payload.media);
  });

  it('keeps sharing the replacement when the original page later reappears', async () => {
    const initial = collect(thumbs);
    const replacement = { ...thumbs[0], key: `${thumbs[0].key}:replacement`, uri: 'file:///replacement.jpg' };
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, onShareImage });
    props.images = collect([replacement, thumbs[1]]);
    render();
    props.images = collect([replacement, thumbs[1], thumbs[0]]);
    render();
    expect(activePosition()).toBe('1 / 3');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(replacement.uri);
  });

  it('uses the latest page position when an already shifted active attachment is replaced', async () => {
    const last = { ...thumbs[1], key: 'last', uri: 'file:///last.jpg' };
    const replacement = { ...last, key: 'last:replacement', uri: 'file:///replacement.jpg' };
    const initial = collect([...thumbs, last]);
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: last.uri, onShareImage });
    props.images = collect([thumbs[1], last]);
    render();
    expect(activePosition()).toBe('2 / 2');
    props.images = collect([thumbs[1], replacement, thumbs[0]]);
    render();
    expect(activePosition()).toBe('2 / 3');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(replacement.uri);
  });

  it('preserves completed and in-progress annotation strokes when the same pending image shifts pages', async () => {
    const initial = collect([{ ...thumbs[0], uri: null }, thumbs[1]]);
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url,
      annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    fire(draw(), 'onUpdate', { x: 240, y: 440 });
    const completed = [{ points: [{ x: 0.25, y: 0.25 }] }];
    const draft = { points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.55 }] };
    for (const images of [collect(thumbs), initial]) {
      props.images = images;
      render();
      const list = runtime.nodes.get('FlatList');
      const index = images.findIndex((image) => image.key === initial[0].key);
      const page = list.renderItem({ item: images[index], index }).props;
      expect(page.active).toBe(true);
      expect(page.annotating).toBe(true);
      expect(page.annotationStrokes).toEqual(completed);
      expect(page.annotationDraftStroke).toEqual(draft);
    }
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([
      initial[0], initial[0].url, [...completed, draft],
      { mimeType: undefined, naturalWidth: 400, naturalHeight: 800 },
    ]);
  });

  it('loads the replacement image strokes when the active image changes without changing index', () => {
    const initial = collect([thumbs[1]]);
    const replacement = collect([thumbs[0]]);
    const existing = [{ points: [{ x: 0.1, y: 0.2 }] }];
    const { props, render } = mount({ images: initial, initialUrl: initial[0].url, autoAnnotate: true,
      annotation: { submitLabel: 'Save', onSubmit: vi.fn(),
        initialStrokesFor: (image) => image.key === replacement[0].key ? existing : [] } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    props.images = replacement;
    render();
    const page = runtime.nodes.get('FlatList').renderItem({ item: replacement[0], index: 0 }).props;
    expect(page.annotationStrokes).toEqual(existing);
    expect(page.annotationDraftStroke).toBeNull();
  });

  it('opens the clicked second slot even if its preview URL changed before the viewer mounted', () => {
    const clicked = collect(thumbs)[1].payload;
    const updated = collect(thumbs.map((thumb) => ({ ...thumb, uri: thumb.uri.replace('temporary', 'durable') })));
    const images = lightboxImagesForPayload(updated, clicked, 'pending');
    mount({ images, initialUrl: images[galleryImageIndexForPayload(images, clicked)]?.url ?? clicked.media.url });
    expect(runtime.nodes.get('FlatList').initialScrollIndex).toBe(1);
    expect(activePosition()).toBe('2 / 2');
  });

  it.each([false, true])('opens the clicked second slot after replacement before mounting (duplicate URL: %s)', async (duplicate) => {
    const original = thumbs.map((thumb) => ({ ...thumb, uri: 'https://example.invalid/old.jpg' }));
    const clicked = collect(original)[1].payload;
    const updated = collect([original[0], { ...original[1], key: 'replacement',
      uri: duplicate ? original[0].uri : 'https://example.invalid/replacement.jpg' }]);
    const images = lightboxImagesForPayload(updated, clicked, 'pending');
    const initialImage = images[galleryImageIndexForPayload(images, clicked)];
    const onShareImage = vi.fn();
    const { props, render } = mount({ images,
      initialImageKey: initialImage?.key ?? clicked.galleryImageKey,
      initialUrl: initialImage?.url ?? clicked.media.url, onShareImage });
    expect(runtime.nodes.get('FlatList').initialScrollIndex).toBe(1);
    expect(activePosition()).toBe('2 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0]).toBe(images[1].payload.media);

    props.images = [{ ...images[0], key: 'inserted',
      payload: { ...images[0].payload, galleryImageKey: 'inserted' } }, ...images];
    render();
    expect(activePosition()).toBe('3 / 3');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0]).toBe(images[1].payload.media);
  });

  it.each(['neighbor', 'replaced image'])('resets annotation and dimensions when a queued edit replaces the active attachment (opened from %s)', async (openedFrom) => {
    const collectQueued = (id: string, url: string) => collectMobileMessageGalleryImages(buildPendingSendItems({
      queue: [{ clientId: 'pending', text: '', chatMessage: {}, files: [
        { id, name: 'same.jpg', category: 'image', path: url, url },
        { id: 'neighbor', name: 'neighbor.jpg', category: 'image', path: 'https://example.invalid/neighbor.jpg' },
      ] } as unknown as QueuedRemoteMessage],
      settling: [], outbox: [], hiddenClientIds: new Set(), sendingClientIds: new Set(),
      editingClientId: null, steeringClientIds: new Set(), presentationByClientId: new Map(),
    }));
    const initial = collectQueued('original', 'https://example.invalid/original.jpg');
    const clicked = initial[openedFrom === 'neighbor' ? 1 : 0].payload;
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    const { props, render } = mount({ images: initial, initialUrl: clicked.media.url,
      annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((gesture) => gesture.kind === 'Pan' && gesture.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    fire(draw(), 'onFinalize', {}, true);
    fire(draw(), 'onStart', { x: 200, y: 400 });
    const page = () => runtime.nodes.get('FlatList').renderItem({ item: props.images[0], index: 0 }).props;

    const settled = collectQueued('original', 'https://example.invalid/settled.jpg');
    props.images = lightboxImagesForPayload(settled, clicked, 'message-pending', props.images);
    render();
    expect(page().annotationStrokes).toEqual([{ points: [{ x: 0.25, y: 0.25 }] }]);
    expect(page().annotationDraftStroke).toEqual({ points: [{ x: 0.5, y: 0.5 }] });
    expect(page().naturalSize).toEqual({ width: 400, height: 800 });

    const replaced = collectQueued('replacement', 'https://example.invalid/replacement.jpg');
    props.images = lightboxImagesForPayload(replaced, clicked, 'message-pending', props.images);
    render();
    expect(page().annotationStrokes).toEqual([]);
    expect(page().annotationDraftStroke).toBeNull();
    expect(page().naturalSize).toBeNull();
    expect(activePosition()).toBe('1 / 2');
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 800, height: 400 } }));
    fire(draw(), 'onStart', { x: 200, y: 400 });
    fire(draw(), 'onFinalize', {}, true);
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual([
      replaced[0], replaced[0].url, [{ points: [{ x: 0.5, y: 0.5 }] }],
      { mimeType: undefined, naturalWidth: 800, naturalHeight: 400 },
    ]);
  });

  it('keeps ordinary message pages selected when a completed work group rebuilds its keys', async () => {
    const initial = collect(thumbs).map((image) => ({ ...image, payload: { ...image.payload, galleryImageKey: undefined } }));
    const onShareImage = vi.fn();
    const { props, render } = mount({ images: initial, initialUrl: initial[1].url, onShareImage });
    props.images = initial.map((image) => ({ ...image, key: `completed:${image.key}` }));
    render();
    expect(activePosition()).toBe('2 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe(initial[1].url);
    const updated = collect([{ ...thumbs[1], uri: 'https://example.invalid/current.jpg' }])[0];
    props.images = [{ ...updated, key: props.images[1].key }, props.images[0]];
    render();
    expect(activePosition()).toBe('1 / 2');
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage.mock.lastCall?.[0].url).toBe('https://example.invalid/current.jpg');
  });
});

describe('gallery prefetch boundaries', () => {
  it('shows the cached copy notice only while viewing the fallback original', async () => {
    const images = ['a', 'b'].map<ImageLightboxProps['images'][number]>(key => {
      const url = `xdt-file://open?path=%2Fworkspace%2F${key}.png`;
      return { key, title: key, url, payload: { kind: 'media', title: key, body: '',
        media: { kind: 'image', url, previewable: false } } };
    });
    await act(async () => { mount({
      images, initialUrl: images[0].url,
      onResolveRemoteMedia: async media => ({
        url: media.thumbnail ? 'file:///preview.png' : media.url === images[0].url ? 'file:///old.png' : 'file:///new.png',
        cachedOriginalFallback: !media.thumbnail && media.url === images[0].url,
        ossKey: '', mimeType: 'image/png', size: 100, expiresAt: '2099-01-01', previewable: true,
      }),
    }); });
    const notice = 'message.lightbox.cachedOriginal';
    expect(container.textContent).not.toContain(notice);
    const load = () => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } });
    expect(runtime.nodes.get('Image').source.uri).toBe('file:///old.png');
    await act(async () => { load(); });
    expect(container.textContent).toContain(notice);
    runtime.renderPageIndex = 1;
    await act(async () => { runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }); });
    expect(runtime.nodes.get('Image').source.uri).toBe('file:///new.png');
    await act(async () => { load(); });
    expect(container.textContent).not.toContain(notice);
  });

  it('decodes the tapped image first and measures each displayed layer once without paths', async () => {
    const images = ['a', 'b', 'c'].map<ImageLightboxProps['images'][number]>(key => {
      const url = `xdt-image://private/${key}.png`;
      return { key, title: key, url, payload: { kind: 'media', title: key, body: '',
        media: { kind: 'image', url, previewable: false } } };
    });
    const calls: string[] = [];
    const events: unknown[] = [];
    setMobileDebugSink((_level, _scope, [event, fields]) => {
      if (event === 'message image open') events.push(fields);
    });
    try {
      runtime.renderPageIndex = 1;
      await act(async () => { mount({
        images, initialUrl: images[1].url, imageOpen: startMessageMediaOpen('image'),
        onResolveRemoteMedia: async media => {
          if (!media.thumbnail) calls.push(media.url);
          return { url: media.thumbnail ? 'file:///private/preview.png' : 'file:///private/full.png',
            ossKey: '', mimeType: 'image/png', size: 100, expiresAt: '2099-01-01', previewable: true };
        },
      }); });
      expect(calls).toEqual([images[1].url]);
      const preview = runtime.nodes.get('message.imageLightboxPreviewLayer');
      act(() => { preview.onDisplay(); preview.onDisplay(); });
      const full = runtime.nodes.get('Image');
      await act(async () => { full.onLoad({ source: { width: 1600, height: 900 } }); });
      expect(calls).toEqual([images[1].url, images[0].url, images[2].url]);
      expect(events).toHaveLength(2);
      act(() => { full.onDisplay(); full.onDisplay(); });
      expect(events).toEqual([
        expect.objectContaining({ stage: 'tap' }),
        expect.objectContaining({ stage: 'preview', elapsedMs: expect.any(Number) }),
        expect.objectContaining({ stage: 'full', resolveMs: expect.any(Number), displayMs: expect.any(Number) }),
      ]);
      expect(JSON.stringify(events)).not.toContain('private');
    } finally {
      setMobileDebugSink(undefined);
    }
  });

  it('drops queued originals left behind on a rapid swipe and reopens the selected page', async () => {
    const images = ['a', 'b', 'c', 'd'].map<ImageLightboxProps['images'][number]>(key => {
      const url = `xdt-image://cache/${key}.png`;
      return { key, title: key, url, payload: { kind: 'media', title: key, body: '',
        media: { kind: 'image', url, previewable: false } } };
    });
    const done = Promise.withResolvers<MobileResolvedRemoteMedia>();
    const queue = createRemoteMediaResolveQueue({ resolve: () => done.promise }, { maxConcurrent: 1 });
    const block = queue.request({ kind: 'image', url: 'busy' });
    const props = { images, initialUrl: images[0].url, onResolveRemoteMedia: queue.request };
    await act(async () => { mount(props); });
    const swipe = (index: number) => act(() => {
      runtime.renderPageIndex = index;
      runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: index * 400 } } });
    });
    swipe(1);
    swipe(2);
    swipe(3);
    expect(queue.stats()).toEqual({ inFlight: 1, queued: 2 });
    await act(async () => root.render(null));
    expect(queue.stats().queued).toBe(0);
    await act(async () => { mount({ ...props, initialUrl: images[3].url }); });
    expect(queue.stats().queued).toBe(1);
    await act(async () => {
      done.resolve({ url: 'file:///d.png', ossKey: '', mimeType: 'image/png', size: 1,
        expiresAt: '2099-01-01', previewable: true });
      await block;
    });
    expect(runtime.nodes.get('Image').source.uri).toBe('file:///d.png');
  });

  it('withdraws the gallery request on exit without requiring a session teardown', async () => {
    const url = 'xdt-image://cache/gallery.png';
    const image: ImageLightboxProps['images'][number] = { key: url, title: 'gallery', url,
      payload: { kind: 'media', title: 'gallery', body: '', media: { kind: 'image', url, previewable: false } } };
    const signals: AbortSignal[] = [];
    await act(async () => { mount({ images: [image], initialUrl: url, onResolveRemoteMedia: async (_media, options) => {
      if (options?.signal) signals.push(options.signal);
      return new Promise<never>(() => {});
    } }); });
    expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
    expect(signals[0]).toBe(signals[1]);
    await act(async () => root.render(null));
    expect(signals[0]!.aborted).toBe(true);
  });

  it.each([0, 1])('promotes the last selected image %i ahead of background work without downloading it twice', async (selected) => {
    const images = ['a', 'b', 'c'].map<ImageLightboxProps['images'][number]>((key) => ({ key, title: key, url: `xdt-image://cache/${key}.png`,
      payload: { kind: 'media', title: key, body: '', media: { kind: 'image', url: `xdt-image://cache/${key}.png`, previewable: false } },
    }));
    const pending = new Map<string, (media: MobileResolvedRemoteMedia) => void>();
    const download = vi.fn((media: { url: string }) => new Promise<MobileResolvedRemoteMedia>((resolve) => {
      pending.set(media.url, resolve);
    }));
    const queue = createRemoteMediaResolveQueue({ resolve: download });
    const resolver = vi.fn<NonNullable<ImageLightboxProps['onResolveRemoteMedia']>>((media, opts) => queue.request(media, opts));
    const result = (key: string): MobileResolvedRemoteMedia => ({ url: `file:///${key}.png`,
      ossKey: '', mimeType: 'image/png', size: 1, expiresAt: '2099-01-01T00:00:00Z', previewable: true });
    const onShareImage = vi.fn();
    const page = (index: number) => act(() => {
      runtime.renderPageIndex = index;
      runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: index * 400 } } });
    });
    try {
      for (const url of ['block-1', 'block-2', 'background']) {
        void queue.request({ kind: 'image', url, thumbnail: true }).catch(() => undefined);
      }
      await act(async () => { mount({ images, initialUrl: images[0].url, onResolveRemoteMedia: resolver, onShareImage }); });
      page(1);
      page(0);
      if (selected === 1) page(1);
      const image = images[selected];
      expect(isMounted('message.imageLightboxLoadingBar')).toBe(true);
      await act(async () => { pending.get('block-1')!(result('block-1')); });
      expect(download.mock.calls.map(([media]) => media.url)).toEqual(['block-1', 'block-2', image.url]);
      await act(async () => { pending.get(image.url)!(result(image.key)); });
      expect(runtime.nodes.get('Image').source.uri).toBe(`file:///${image.key}.png`);
      expect(isMounted('message.imageLightboxShareButton')).toBe(false);
      act(() => runtime.nodes.get('Image').onLoad({ source: { width: 1600, height: 900 } }));
      await act(async () => { press('message.imageLightboxShareButton'); });
      expect(onShareImage).toHaveBeenCalledWith(image.payload.media, `file:///${image.key}.png`, 'image/png', 1);
      expect(download.mock.calls.filter(([media]) => media.url === image.url)).toHaveLength(1);
    } finally {
      await act(async () => {
        queue.releaseAll();
        for (const [url, finish] of pending) finish(result(url));
      });
    }
  });

  it('does not fetch a titled outside-workdir image when a neighboring image is opened', async () => {
    const items = [{
      type: 'message', key: 'm1',
      message: {
        key: 'm1', kind: 'assistant', role: 'assistant', align: 'agent', label: 'assistant',
        source: { clientId: 'm1', role: 'assistant', content: '', createdAt: '2026-10-01T00:00:00Z' },
        body: '![ok](https://example.invalid/ok.png)\n\n![private](xdt-file://open?path=%2Fprivate%2Fphoto.png "title")',
      },
    }] as MobileMessageRenderItem[];
    const gallery = collectMobileMessageGalleryImages(items, '/repo');
    const images = lightboxImagesForPayload(gallery, gallery[0].payload);
    const resolver = vi.fn(async () => ({
      url: 'file:///download.png', previewable: true, ossKey: 'download.png',
      mimeType: 'image/png', size: 1, expiresAt: '2099-01-01T00:00:00Z',
    }));
    await act(async () => { mount({ images, initialUrl: images[0].url, onResolveRemoteMedia: resolver }); });
    expect(resolver).not.toHaveBeenCalled();
    expect(images.map((image) => image.url)).toEqual(['https://example.invalid/ok.png']);
  });

  it('prefetches an inside-workdir neighbor with the Host realpath constraint', async () => {
    const items = [{
      type: 'message', key: 'm1',
      message: {
        key: 'm1', kind: 'assistant', role: 'assistant', align: 'agent', label: 'assistant',
        source: { clientId: 'm1', role: 'assistant', content: '', createdAt: '2026-10-01T00:00:00Z' },
        body: '![ok](https://example.invalid/ok.png)\n\n![local](xdt-file://open?path=%2Frepo%2Fphoto.png&baseDir=%2F "title")',
      },
    }] as MobileMessageRenderItem[];
    const gallery = collectMobileMessageGalleryImages(items, '/repo');
    const images = lightboxImagesForPayload(gallery, gallery[0].payload);
    const resolver = vi.fn(async (_media: { url: string }) => ({
      url: 'file:///download.png', previewable: true, ossKey: 'download.png',
      mimeType: 'image/png', size: 1, expiresAt: '2099-01-01T00:00:00Z',
    }));
    await act(async () => { mount({ images, initialUrl: images[0].url, onResolveRemoteMedia: resolver }); });
    expect(images).toHaveLength(2);
    expect(resolver).toHaveBeenCalledTimes(2);
    for (const [media] of resolver.mock.calls) {
      expect(new URL(media.url).searchParams.get('path')).toBe('/repo/photo.png');
      expect(new URL(media.url).searchParams.getAll('baseDir')).toEqual(['/repo']);
    }
  });

  const remoteImage = (key: string): ImageLightboxProps['images'][number] => {
    const url = `xdt-image://cache/${key}.png`;
    return {
      key,
      title: key,
      url,
      payload: { kind: 'media', title: key, body: '', media: { kind: 'image', url, previewable: false } },
    };
  };

  const previewableImage = (key: string): ImageLightboxProps['images'][number] => {
    const url = `https://example.invalid/${key}.png`;
    return {
      key,
      title: key,
      url,
      payload: { kind: 'media', title: key, body: '', media: { kind: 'image', url, previewable: true } },
    };
  };

  const resolvedFile = (name: string): MobileResolvedRemoteMedia => ({
    url: `file:///${name}.png`,
    ossKey: '',
    mimeType: 'image/png',
    size: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    previewable: true,
  });

  it.each([
    { name: 'replaced', next: ['c'], queuedAfter: 1 },
    { name: 'dropped', next: [], queuedAfter: 0 },
    { name: 'shifted', next: ['c', 'd', 'b'], queuedAfter: 1 },
  ])('cancels a queued neighbor prefetch when the list is $name', async ({ next, queuedAfter }) => {
    const a = previewableImage('a');
    const b = remoteImage('b');
    const done = Promise.withResolvers<MobileResolvedRemoteMedia>();
    const queue = createRemoteMediaResolveQueue({ resolve: () => done.promise }, { maxConcurrent: 1 });
    const block = queue.request({ kind: 'image', url: 'busy' });
    const signals = new Map<string, AbortSignal[]>();
    const onResolveRemoteMedia: NonNullable<ImageLightboxProps['onResolveRemoteMedia']> = (media, opts) => {
      if (!media.thumbnail && opts?.signal) {
        const list = signals.get(media.url) ?? [];
        list.push(opts.signal);
        signals.set(media.url, list);
      }
      return queue.request(media, opts);
    };
    let view!: ReturnType<typeof mount>;
    try {
      await act(async () => {
        view = mount({ images: [a, b], initialUrl: a.url, onResolveRemoteMedia });
      });
      expect(queue.stats()).toEqual({ inFlight: 1, queued: 1 });
      expect(signals.get(b.url)?.[0]?.aborted).toBe(false);
      await act(async () => {
        view.props.images = [a, ...next.map(remoteImage)];
        view.render();
      });
      expect(signals.get(b.url)?.[0]?.aborted).toBe(true);
      expect(queue.stats()).toEqual({ inFlight: 1, queued: queuedAfter });
    } finally {
      await act(async () => {
        queue.releaseAll();
        done.resolve(resolvedFile('busy'));
        await block.catch(() => undefined);
      });
    }
  });

  it('ignores late settlement after removal and re-prefetches when sliding or restoring the image', async () => {
    const a = previewableImage('a');
    const b = remoteImage('b');
    const c = remoteImage('c');
    const calls: Array<{ url: string; signal?: AbortSignal; deferred: PromiseWithResolvers<MobileResolvedRemoteMedia> }> = [];
    const onResolveRemoteMedia: NonNullable<ImageLightboxProps['onResolveRemoteMedia']> = (media, opts) => {
      if (media.thumbnail || opts?.cachedOnly) return Promise.reject(new Error('cache miss'));
      const deferred = Promise.withResolvers<MobileResolvedRemoteMedia>();
      calls.push({ url: media.url, signal: opts?.signal, deferred });
      return deferred.promise;
    };
    let view!: ReturnType<typeof mount>;
    await act(async () => {
      view = mount({ images: [a, b], initialUrl: a.url, onResolveRemoteMedia });
    });
    const firstB = calls.find((call) => call.url === b.url)!;
    await act(async () => {
      view.props.images = [a, c];
      view.render();
    });
    expect(firstB.signal?.aborted).toBe(true);
    await act(async () => {
      view.props.images = [a, b];
      view.render();
    });
    const secondB = calls.filter((call) => call.url === b.url)[1]!;
    expect(secondB.signal?.aborted).toBe(false);
    await act(async () => {
      firstB.deferred.resolve(resolvedFile('stale-b'));
      await firstB.deferred.promise;
    });
    await act(async () => {
      view.props.images = [a, c];
      view.render();
    });
    expect(secondB.signal?.aborted).toBe(true);
    await act(async () => {
      view.props.images = [a, b];
      view.render();
    });
    const thirdB = calls.filter((call) => call.url === b.url)[2]!;
    await act(async () => {
      secondB.deferred.reject(new Error('stale error'));
      await secondB.deferred.promise.catch(() => undefined);
    });
    await act(async () => {
      runtime.renderPageIndex = 1;
      runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } });
    });
    expect(isMounted('message.imageLightboxRetryButton')).toBe(false);
    await act(async () => {
      thirdB.deferred.resolve(resolvedFile('fresh-b'));
      await thirdB.deferred.promise;
    });
    expect(runtime.nodes.get('Image').source.uri).toBe('file:///fresh-b.png');
  });

  it('protects shared queued and in-flight image downloads when a removed neighbor is cancelled', async () => {
    const a = previewableImage('a');
    const b = remoteImage('b');
    const c = remoteImage('c');
    const pending = new Map<string, PromiseWithResolvers<MobileResolvedRemoteMedia>>();
    const download = vi.fn((media: { url: string }) => {
      const deferred = Promise.withResolvers<MobileResolvedRemoteMedia>();
      pending.set(media.url, deferred);
      return deferred.promise;
    });
    const queue = createRemoteMediaResolveQueue({ resolve: download }, { maxConcurrent: 1 });
    const busy = queue.request({ kind: 'image', url: 'busy' });
    const sharedQueued = queue.request({ kind: 'image', url: b.url });
    const signals: AbortSignal[] = [];
    const onResolveRemoteMedia: NonNullable<ImageLightboxProps['onResolveRemoteMedia']> = (media, opts) => {
      if (media.url === b.url && !media.thumbnail && opts?.signal) signals.push(opts.signal);
      return queue.request(media, opts);
    };
    let view!: ReturnType<typeof mount>;
    try {
      await act(async () => {
        view = mount({ images: [a, b], initialUrl: a.url, onResolveRemoteMedia });
      });
      await act(async () => {
        view.props.images = [a, c];
        view.render();
      });
      expect(signals[0]?.aborted).toBe(true);
      expect(queue.stats()).toEqual({ inFlight: 1, queued: 2 });
      await act(async () => {
        view.props.images = [a, b];
        view.render();
      });
      await act(async () => {
        pending.get('busy')!.resolve(resolvedFile('busy'));
        await busy;
        await Promise.resolve();
      });
      expect(queue.stats()).toEqual({ inFlight: 1, queued: 0 });
      await act(async () => {
        view.props.images = [a, c];
        view.render();
      });
      expect(signals[1]?.aborted).toBe(true);
      expect(queue.stats()).toEqual({ inFlight: 1, queued: 1 });
      await act(async () => {
        pending.get(b.url)!.resolve(resolvedFile('shared-b'));
        expect(await sharedQueued).toEqual(resolvedFile('shared-b'));
      });
      expect(download.mock.calls.filter(([media]) => media.url === b.url)).toHaveLength(1);
    } finally {
      await act(async () => {
        queue.releaseAll();
        for (const [url, deferred] of pending) deferred.resolve(resolvedFile(url));
        await Promise.allSettled([busy, sharedQueued]);
      });
    }
  });

  it('keeps an in-flight video request alive when the video is removed from the list', async () => {
    const url = 'xdt-video://cache/clip.mp4';
    const video: ImageLightboxProps['images'][number] = {
      key: 'clip',
      title: 'clip.mp4',
      url,
      payload: { kind: 'media', title: 'clip.mp4', body: '', media: { kind: 'video', url, previewable: false } },
    };
    const a = previewableImage('a');
    const c = previewableImage('c');
    let videoSignal: AbortSignal | undefined;
    const onResolveRemoteMedia: NonNullable<ImageLightboxProps['onResolveRemoteMedia']> = (media, opts) => {
      if (media.url === url && !media.thumbnail) videoSignal = opts?.signal;
      return new Promise<MobileResolvedRemoteMedia>(() => undefined);
    };
    let view!: ReturnType<typeof mount>;
    await act(async () => {
      view = mount({ images: [video, a, c], initialUrl: url, onResolveRemoteMedia });
    });
    expect(videoSignal?.aborted).toBe(false);
    await act(async () => {
      runtime.renderPageIndex = 1;
      runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } });
    });
    await act(async () => {
      view.props.images = [a, c];
      view.render();
    });
    expect(videoSignal?.aborted).toBe(false);
  });
});

describe('SVG images in the shared lightbox', () => {
  it.each([
    { name: 'diagram', mimeType: 'image/svg+xml; charset=utf-8' },
    { name: 'diagram.svg' },
  ])('keeps opaque SVG attachment URLs unannotatable: %j', async (metadata) => {
    const url = 'https://example.invalid/download?id=1';
    const attachment = svgAttachmentForDisplay({
      kind: 'file', path: url, previewable: false, ...metadata,
    });
    const payload = buildAttachmentPayload(attachment);
    if (payload.kind !== 'media') throw new Error('Expected an image payload');
    const onShareImage = vi.fn();
    mount({
      images: [{ key: 'svg', title: attachment.name, url, payload }], initialUrl: url,
      annotation: { submitLabel: 'Send', onSubmit: vi.fn() }, onShareImage,
    });
    expect(runtime.nodes.has('message.imageLightboxAnnotateButton')).toBe(false);
    await act(async () => runtime.nodes.get('message.imageLightboxShareButton').onPress());
    expect(onShareImage).toHaveBeenCalledWith(payload.media, url, 'image/svg+xml', undefined);
  });

  it.each([
    'https://example.invalid/diagram.svg?version=2',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'file:///cache/diagram.svg',
  ])('loads %s with image gestures and without raster annotation', (url) => {
    const image = {
      key: 'svg', title: 'Diagram', url,
      payload: { kind: 'media', media: { kind: 'image', url, previewable: true } },
    } as ImageLightboxProps['images'][number];
    mount({ images: [image], initialUrl: url, annotation: { submitLabel: 'Send', onSubmit: vi.fn() } });
    const props = runtime.nodes.get('Image');
    expect(props.source.uri).toBe(url);
    expect(props.contentFit).toBe('contain');
    act(() => props.onLoad({ source: { width: 1600, height: 900 } }));
    doubleTapAtCorner();
    finishAnimations();
    expect(transform().scale).toBe(2.5);
    expect(transform().y).toBe(0);
    expect(runtime.nodes.has('message.imageLightboxAnnotateButton')).toBe(false);
  });
});

function gestures(node = runtime.gesture!): GestureNode[] {
  return node.children ? node.children.flatMap(gestures) : [node];
}
const doubleTap = () =>
  gestures().find((g) => g.kind === "Tap" && g.options.numberOfTaps === 2)!;
const pan = () =>
  gestures().find((g) => g.kind === "Pan" && "minPointers" in g.options)!;
const pinch = () => gestures().find((g) => g.kind === "Pinch")!;
function fire(gesture: GestureNode, name: string, event = {}, success = true) {
  act(() => gesture.handlers[name]?.(event, success));
}
function advanceAnimationsHalfway() {
  for (const cell of runtime.values) {
    const animation = cell.animation;
    if (!animation) continue;
    cell.animation = undefined;
    cell.value = (cell.value + animation.target) / 2;
    cell.animation = animation;
  }
}
function finishAnimations() {
  act(() => {
    for (const cell of runtime.values) {
      const animation = cell.animation;
      if (!animation) continue;
      cell.animation = undefined;
      cell.value = animation.target;
      animation.done?.(true);
    }
  });
}
function transform() {
  const style = runtime.nodes.get("message.imageLightboxTransformLayer").style[1].current;
  return {
    x: style.transform[0].translateX,
    y: style.transform[1].translateY,
    scale: style.transform[4].scale,
  };
}
function visual() {
  const t = runtime.nodes.get("message.imageLightboxTransformLayer").style[1].current.transform;
  const scale = t[4].scale;
  return {
    x: t[0].translateX + t[2].translateX * (1 - scale),
    y: t[1].translateY + t[3].translateY * (1 - scale),
    scale,
  };
}
const press = (id: string) =>
  act(() => runtime.nodes.get(id).onPress({ stopPropagation: vi.fn() }));
const doubleTapAtCorner = () => fire(doubleTap(), "onEnd", { x: 330, y: 650 });

describe("dragging the image away", () => {
  const drag = () => gestures().find((g) => g.kind === "Pan" && "activeOffsetY" in g.options)!;
  const touch = () => {
    const state = { fail: vi.fn() };
    act(() => drag().handlers.onTouchesDown({}, state));
    return state.fail;
  };
  const move = (translationY: number) => fire(drag(), "onUpdate", { translationY });
  const release = (translationY: number, velocityY: number) => {
    fire(drag(), "onEnd", { translationY, velocityY });
    fire(drag(), "onFinalize", {}, true);
  };
  const pull = (translationY: number, velocityY: number, releasedY = translationY) => {
    touch();
    fire(drag(), "onStart");
    move(translationY);
    release(releasedY, velocityY);
  };
  const backdrop = () => runtime.backdrop!.current.opacity;
  const flight = () => runtime.values.find((v) => v.animation?.velocity !== undefined)?.animation;

  it.each([
    ["down", 180, 300, 1000],
    ["up", -180, -300, -1000],
    ["down on a short flick", 30, 1200, 1000],
    ["up when flicked back past the start", 150, -1200, -1000],
  ])("keeps going %s at the speed of the hand and closes once it is gone", (_name, y, velocity, target) => {
    const { props } = mount();
    const touchable = () => runtime.nodes.get("message.imageLightbox").pointerEvents;
    expect(touchable()).toBe("auto");
    pull(y, velocity);
    expect(touchable()).toBe("none");
    expect(transform().y).toBe(y);
    expect(flight()).toMatchObject({ velocity, target });
    expect(props.onClose).not.toHaveBeenCalled();
    advanceAnimationsHalfway();
    const opacity = backdrop();
    expect(touch()).toHaveBeenCalledOnce();
    fire(drag(), "onFinalize", {}, false);
    expect(flight()?.target).toBe(target);
    finishAnimations();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(backdrop()).toBe(0);
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
  });

  it("counts the distance up to where the finger lifted", () => {
    mount();
    pull(100, 300, 130);
    expect(flight()?.target).toBe(1000);
    finishAnimations();
    expect(runtime.nodes.get("message.imageLightbox").pointerEvents).toBe("none");
  });

  it("adds a second drag to where the first one was caught", () => {
    mount();
    pull(110, 0);
    advanceAnimationsHalfway();
    pull(70, 0);
    expect(flight()?.target).toBe(1000);
  });

  it("springs back with the speed of the hand, and can be caught on the way", () => {
    const { props } = mount();
    pull(100, 400);
    expect(flight()).toMatchObject({ velocity: 400, target: 0 });
    advanceAnimationsHalfway();
    touch();
    expect(transform().y).toBe(50);
    fire(drag(), "onStart");
    move(0);
    expect(transform().y).toBe(50);
    move(30);
    expect(transform().y).toBe(80);
    release(30, 0);
    finishAnimations();
    expect(transform().y).toBe(0);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("finishes the way back when the catching touch turns out not to be a drag", () => {
    mount();
    pull(100, 0);
    advanceAnimationsHalfway();
    touch();
    expect(flight()).toBeUndefined();
    fire(drag(), "onFinalize", {}, false);
    expect(transform().y).toBe(50);
    finishAnimations();
    expect(transform().y).toBe(0);
  });

  it("lets go instead of closing when a second finger takes the drag over", () => {
    const { props } = mount();
    pull(100, 0);
    advanceAnimationsHalfway();
    touch();
    fire(drag(), "onStart");
    move(80);
    fire(drag(), "onEnd", { translationY: 80, velocityY: 0 }, false);
    fire(drag(), "onFinalize", {}, false);
    advanceAnimationsHalfway();
    expect(transform().y).toBe(65);
    fire(pinch(), "onStart", { focalX: 200, focalY: 400, numberOfPointers: 2 });
    expect(transform().y).toBe(65);
    finishAnimations();
    expect(transform().y).toBe(0);
    expect(backdrop()).toBe(1);
    expect(runtime.nodes.get("message.imageLightbox").pointerEvents).toBe("auto");
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each(["loading", "failed", "cached"])("fades the %s message together with the controls", async (state) => {
    const url = "xdt-image://cache/away.png";
    const file = { url: "file:///away.png", previewable: true, mimeType: "image/png", cachedOriginalFallback: state === "cached" };
    await act(async () => { mount({
      images: [{ key: "away", url, payload: { kind: "media", media: { kind: "image", url, previewable: false } } } as never],
      initialUrl: url,
      onResolveRemoteMedia: ((media: { thumbnail?: boolean }) => {
        if (state === "loading") return new Promise(() => undefined);
        if (state === "failed" && !media.thumbnail) return Promise.reject(new Error("offline"));
        return Promise.resolve(file);
      }) as never,
    }); });
    if (state === "cached") act(() => runtime.nodes.get("Image").onLoad({ source: { width: 400, height: 800 } }));
    const shown = () => {
      const message = state === "cached"
        ? [...container.querySelectorAll("div")].findLast((node) => node.textContent === "message.lightbox.cachedOriginal")!
        : container.querySelector(`[data-testid="message.imageLightbox${state === "failed" ? "OriginalNotice" : "Loading"}"]`)!;
      let opacity = 1;
      for (let node: Element | null = message; node; node = node.parentElement) {
        for (const style of [runtime.styles.get(node)].flat()) opacity *= style?.current?.opacity ?? 1;
      }
      return opacity;
    };
    expect(shown()).toBe(1);
    pull(180, 300);
    advanceAnimationsHalfway();
    expect(shown()).toBe(0.5);
    finishAnimations();
    expect(shown()).toBe(0);
  });

  it.each([
    ["springs back", 80, false, 0],
    ["flies away", 180, false, 1],
    ["closes in place with reduced motion", 180, true, 1],
  ])("keeps the file preview below covered while the image %s", (_name, y, reduceMotion, left) => {
    runtime.reduceMotion = reduceMotion;
    const embedded = { onDragAway: vi.fn(), onZoomChange: vi.fn(), width: 400 };
    const { props } = mount({ embedded });
    touch();
    fire(drag(), "onStart");
    move(y);
    expect(backdrop()).toBe(1);
    release(y, 0);
    advanceAnimationsHalfway();
    expect(backdrop()).toBe(1);
    finishAnimations();
    expect(backdrop()).toBe(1);
    expect(embedded.onDragAway).toHaveBeenCalledTimes(left);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("closes in place with reduced motion", () => {
    runtime.reduceMotion = true;
    const { props } = mount();
    pull(180, 300);
    expect(transform().y).toBe(180);
    expect(flight()).toBeUndefined();
    expect(props.onClose).toHaveBeenCalledOnce();
  });
});

describe("image viewer gesture lifecycle", () => {
  it.each(["before", "after"])(
    "recenters when an unactivated pan finalizes %s the second double tap",
    (order) => {
      mount();
      doubleTapAtCorner();
      finishAnimations();
      expect(transform()).toEqual({ x: -195, y: -375, scale: 2.5 });
      if (order === "before") fire(pan(), "onFinalize", {}, false);
      doubleTapAtCorner();
      if (order === "after") fire(pan(), "onFinalize", {}, false);
      expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
      finishAnimations();
      expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
      expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
    },
  );

  it("keeps horizontal motion in sync with zoom on a wide image with no vertical travel", () => {
    mount();
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 1800, height: 780 } }));
    const tap = () => fire(doubleTap(), "onEnd", { x: 330, y: 410 });
    const fit = { x: 0, y: 0, scale: 1 };
    const zoomed = { x: -195, y: 0, scale: 2.5 };
    for (const [start, end] of [[fit, zoomed], [zoomed, fit]]) {
      tap();
      expect(transform()).toEqual(start);
      advanceAnimationsHalfway();
      expect(transform()).toEqual({ x: -97.5, y: 0, scale: 1.75 });
      finishAnimations();
      expect(transform()).toEqual(end);
    }
  });

  it("rapid double taps toggle the animation destination even before the first frame", () => {
    mount();
    doubleTapAtCorner();
    doubleTapAtCorner();
    finishAnimations();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it.each(["pan", "pinch"])(
    "%s takes over all transform animations at the visible frame",
    (kind) => {
      mount();
      doubleTapAtCorner();
      finishAnimations();
      doubleTapAtCorner();
      advanceAnimationsHalfway();
      const gesture = kind === "pan" ? pan() : pinch();
      fire(gesture, "onStart", { focalX: 200, focalY: 400 });
      if (kind === "pan")
        fire(gesture, "onChange", { changeX: 20, changeY: 10 });
      else fire(gesture, "onChange", { focalX: 200, focalY: 400, scale: 1.2 });
      fire(gesture, "onFinalize");
      const takenOver = transform();
      finishAnimations();
      expect(transform()).toEqual(takenOver);
      expect(transform().scale).toBeGreaterThan(1);
      expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
    },
  );

  it("supports immediate animation completion for reduced motion", () => {
    runtime.immediate = true;
    mount();
    doubleTapAtCorner();
    expect(transform()).toEqual({ x: -195, y: -375, scale: 2.5 });
    doubleTapAtCorner();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("reclamps an in-flight zoom when a landscape image finishes loading", () => {
    mount();
    doubleTapAtCorner();
    act(() =>
      runtime.nodes
        .get("Image")
        .onLoad({ source: { width: 1600, height: 900 } }),
    );
    finishAnimations();
    expect(transform().y).toBe(0);
    expect(transform().x).toBe(-195);
  });

  it("keeps following a zoomed pan past the image edge and springs back on release", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pan(), "onStart");
    fire(pan(), "onChange", { changeX: -200, changeY: 0 });
    const stretched = transform().x;
    expect(stretched).toBeLessThan(-300);
    expect(stretched).toBeGreaterThan(-395);
    fire(pan(), "onChange", { changeX: 200, changeY: 0 });
    expect(transform().x).toBeCloseTo(-195, 6);
    fire(pan(), "onChange", { changeX: -200, changeY: 0 });
    fire(pan(), "onFinalize", { velocityX: 0, velocityY: 0 });
    finishAnimations();
    expect(transform()).toEqual({ x: -300, y: -375, scale: 2.5 });
  });

  it("flings with inertia inside the bounds and a touch catches it in place", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pan(), "onStart");
    fire(pan(), "onChange", { changeX: 10, changeY: 0 });
    fire(pan(), "onFinalize", { velocityX: 1500, velocityY: 0 });
    const fling = runtime.values.find((v) => v.animation?.decay)?.animation?.decay;
    expect(fling).toEqual({ velocity: 1500, clamp: [-300, 300], rubberBandEffect: true });
    const fail = vi.fn();
    act(() => pan().handlers.onTouchesDown({}, { fail }));
    expect(fail).not.toHaveBeenCalled();
    expect(runtime.values.some((v) => v.animation?.decay)).toBe(false);
    const caught = transform();
    fire(pan(), "onFinalize", {}, false);
    finishAnimations();
    expect(transform()).toEqual(caught);
  });

  it("lets a pinch overshoot the max zoom and settles back around the fingers", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 2.4 });
    expect(transform().scale).toBeGreaterThan(4);
    expect(transform().scale).toBeLessThan(6);
    fire(pinch(), "onFinalize");
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
    finishAnimations();
    const settled = transform();
    expect(settled.scale).toBe(4);
    expect(settled.x + 98 * settled.scale).toBeCloseTo(50, 6);
    expect(settled.y + 110 * settled.scale).toBeCloseTo(-100, 6);
  });

  it("zooms a second pinch around the fingers, not the stale screen focal", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2 });
    fire(pinch(), "onFinalize");
    finishAnimations();
    const after = transform();
    expect(after.scale).toBe(3);
    expect(after.x + 98 * after.scale).toBeCloseTo(50, 6);
    expect(after.y + 110 * after.scale).toBeCloseTo(-100, 6);
  });

  it("does not jump when the fingers lift one at a time", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2, numberOfPointers: 2 });
    const pinched = visual();
    fire(pinch(), "onChange", { focalX: 330, focalY: 300, scale: 1.2, numberOfPointers: 1 });
    expect(visual().x).toBeCloseTo(pinched.x, 6);
    expect(visual().y).toBeCloseTo(pinched.y, 6);
    expect(visual().scale).toBeCloseTo(pinched.scale, 6);
    fire(pan(), "onStart");
    fire(pan(), "onChange", { changeX: 40, changeY: 0 });
    expect(visual().x).toBeCloseTo(pinched.x, 6);
    fire(pinch(), "onFinalize");
    fire(pan(), "onFinalize", { velocityX: 2000, velocityY: 0 });
    expect(runtime.values.some((v) => v.animation?.decay)).toBe(false);
    finishAnimations();
    const after = transform();
    expect(after.scale).toBe(3);
    expect(after.x + 98 * after.scale).toBeCloseTo(50, 6);
    expect(after.y + 110 * after.scale).toBeCloseTo(-100, 6);
  });

  it("keeps the pinch in charge when a pan that started first ends mid-pinch", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pan(), "onStart");
    fire(pan(), "onChange", { changeX: 10, changeY: 0 });
    fire(pinch(), "onStart", { focalX: 250, focalY: 300, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2, numberOfPointers: 2 });
    const pinched = visual();
    fire(pan(), "onChange", { changeX: 40, changeY: 0 });
    fire(pan(), "onFinalize", { velocityX: 2000, velocityY: 0 });
    expect(runtime.values.some((v) => v.animation?.decay)).toBe(false);
    expect(visual().x).toBeCloseTo(pinched.x, 6);
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2, numberOfPointers: 2 });
    expect(visual().x).toBeCloseTo(pinched.x, 6);
    expect(visual().y).toBeCloseTo(pinched.y, 6);
    fire(pinch(), "onFinalize");
    finishAnimations();
    const after = transform();
    expect(after.scale).toBe(3);
    expect(after.x + 94 * after.scale).toBeCloseTo(50, 6);
    expect(after.y + 110 * after.scale).toBeCloseTo(-100, 6);
  });

  it("lets the remaining finger keep dragging after the first one lifts", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 330, focalY: 300, scale: 1.2, numberOfPointers: 1 });
    const lifted = visual();
    fire(pinch(), "onChange", { focalX: 330, focalY: 290, scale: 1.2, numberOfPointers: 1 });
    expect(visual().y).toBeCloseTo(lifted.y - 10, 6);
    expect(visual().x).toBeCloseTo(lifted.x, 6);
  });

  it("settles an over-zoom around the two-finger focal, not the last remaining finger", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 2.4, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 330, focalY: 300, scale: 2.4, numberOfPointers: 1 });
    fire(pinch(), "onFinalize");
    finishAnimations();
    const settled = transform();
    expect(settled.scale).toBe(4);
    expect(settled.x + 98 * settled.scale).toBeCloseTo(50, 6);
    expect(settled.y + 110 * settled.scale).toBeCloseTo(-100, 6);
  });

  it("re-anchors when the gesture's own scale baseline resets with the pointer count", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300, numberOfPointers: 2 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 1.2, numberOfPointers: 2 });
    const before = visual();
    fire(pinch(), "onChange", { focalX: 330, focalY: 300, scale: 1, numberOfPointers: 1 });
    expect(visual().scale).toBeCloseTo(before.scale, 6);
    expect(visual().x).toBeCloseTo(before.x, 6);
  });

  it("keeps the point under the fingers when pinching during an edge rebound", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pan(), "onStart");
    fire(pan(), "onChange", { changeX: -200, changeY: 0 });
    fire(pan(), "onFinalize", { velocityX: 0, velocityY: 0 });
    const start = transform();
    expect(start.x).toBeLessThan(-300);
    const pointX = -start.x / 2.5;
    fire(pinch(), "onStart", { focalX: 200, focalY: 400 });
    fire(pinch(), "onChange", { focalX: 200, focalY: 400, scale: 1.6 });
    fire(pinch(), "onFinalize");
    finishAnimations();
    const settled = transform();
    expect(settled.scale).toBe(4);
    expect(settled.x + pointX * settled.scale).toBeCloseTo(0, 6);
  });

  it("lets a pinch shrink below 1x and springs back to the fitted image", () => {
    mount();
    fire(pinch(), "onStart", { focalX: 200, focalY: 400 });
    fire(pinch(), "onChange", { focalX: 220, focalY: 420, scale: 0.5 });
    expect(transform().scale).toBeLessThan(1);
    expect(transform().scale).toBeGreaterThan(0.5);
    fire(pinch(), "onFinalize");
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
    finishAnimations();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
  });

  it("unlocks paging after a synchronous settle under reduced motion", () => {
    runtime.immediate = true;
    mount();
    fire(pinch(), "onStart", { focalX: 200, focalY: 400 });
    fire(pinch(), "onChange", { focalX: 220, focalY: 420, scale: 0.5 });
    fire(pinch(), "onFinalize");
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
  });

  it("keeps settling into the new bounds when the image size arrives mid-spring", () => {
    mount();
    doubleTapAtCorner();
    finishAnimations();
    fire(pinch(), "onStart", { focalX: 250, focalY: 300 });
    fire(pinch(), "onChange", { focalX: 250, focalY: 300, scale: 2.4 });
    fire(pinch(), "onFinalize");
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 1600, height: 900 } }));
    finishAnimations();
    const settled = transform();
    expect(settled.scale).toBe(4);
    expect(Math.abs(settled.y)).toBeLessThanOrEqual(50);
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
  });

  it("unlocks paging when the image size arrives during a translation-only settle at 1x", () => {
    mount();
    fire(pinch(), "onStart", { focalX: 200, focalY: 400 });
    fire(pinch(), "onChange", { focalX: 260, focalY: 400, scale: 1 });
    fire(pinch(), "onFinalize");
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 1600, height: 900 } }));
    finishAnimations();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
  });

  it("keeps the native edge bounce available for a single image at 1x", () => {
    const url = "https://example.invalid/solo.png";
    mount({
      images: [{
        key: "solo", url, title: "Solo", subtitle: "",
        payload: { kind: "media", media: { kind: "image", url, previewable: true } },
      } as ImageLightboxProps["images"][number]],
      initialUrl: url,
    });
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
  });

  it("does not accept dragging as the second tap", () => {
    mount();
    expect(doubleTap().options.maxDistance).toBe(12);
    fire(doubleTap(), "onEnd", { x: 330, y: 650 }, false);
    finishAnimations();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
  });
});

describe("image viewer actions", () => {
  it('keeps gestures stable when a parent replaces only its close callback', () => {
    const harness = mount();
    const originalGesture = runtime.gesture;
    harness.props.onClose = vi.fn();
    harness.render();
    expect(runtime.gesture).toBe(originalGesture);
    press('message.imageLightboxCloseButton');
    expect(harness.props.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([2, 3])('opens the last of %i images on its own page while the modal still has another screen\'s width', (count) => {
    const images = Array.from({ length: count }, (_, index) => ({
      key: String(index), title: `${index}.jpg`, url: `https://example.org/${index}.jpg`,
      payload: { kind: 'media', media: { kind: 'image', url: `https://example.org/${index}.jpg`, previewable: true } },
    }) as ImageLightboxProps['images'][number]);
    const landedPage = (modalWidth: number) => {
      const list = runtime.nodes.get('FlatList');
      const pageWidth = list.getItemLayout(null, 0).length;
      const lastOffset = count * pageWidth - (list.style.width ?? modalWidth);
      return Math.min(runtime.scrollToOffset.mock.lastCall![0].offset, lastOffset) / pageWidth;
    };
    runtime.dimensions = { width: 669, height: 951 };
    const view = mount({ images, initialUrl: images[count - 1].url });
    expect(landedPage(951)).toBe(count - 1);
    runtime.dimensions = { width: 466, height: 678 };
    view.render();
    expect(landedPage(669)).toBe(count - 1);
  });

  it('realigns a later video page without releasing the stream or paging on stale rotation momentum', async () => {
    const url = 'xdt-video://cache/rotate.mp4';
    const video = { key: 'rotate', title: 'rotate.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const release = vi.fn();
    const resolve = vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:12345/stream', previewable: true,
      mimeType: 'video/mp4', ossKey: '', size: 1024, expiresAt: '2099-01-01T00:00:00Z', protectLocalFile: () => release });
    const images = [0, 1].map(key => ({ ...video, key: String(key), url: 'https://example.org/' + key + '.jpg',
      payload: { ...video.payload, media: { kind: 'image' as const, url: 'https://example.org/' + key + '.jpg', previewable: true } } }));
    runtime.renderPageIndex = 2;
    let view!: ReturnType<typeof mount>;
    await act(async () => { view = mount({ images: [...images, video], initialUrl: url, onResolveRemoteMedia: resolve }); });
    const list = () => runtime.nodes.get('FlatList');
    const momentum = () => list().onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 800 } } });
    runtime.renderPageIndex = 1;
    runtime.dimensions = { width: 800, height: 400 };
    view.props.images = [...view.props.images];
    view.render();
    expect(list().getItemLayout(null, 2).length).toBe(800);
    expect(isMounted('message.imageLightboxVideoPage')).toBe(true);
    act(() => { list().onContentSizeChange(); momentum(); });
    expect(runtime.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1600 });
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').visible).toBe(true);
    expect(release).not.toHaveBeenCalled();
    expect(resolve.mock.calls.filter(([request]) => !request.thumbnail)).toHaveLength(1);
    act(() => { list().onScrollBeginDrag(); momentum(); });
    expect(release).toHaveBeenCalledOnce();
  });

  it('closes an unused stream that finishes opening after a swipe and resolves it again on return', async () => {
    const url = 'xdt-video://cache/late-page.mp4';
    const video = { key: 'late', title: 'late.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const next = 'https://example.org/photo.jpg';
    const images = [video, { ...video, key: 'photo', url: next,
      payload: { ...video.payload, media: { kind: 'image' as const, url: next, previewable: true } } }];
    let finish!: (media: MobileResolvedRemoteMedia) => void;
    const closeUnusedStream = vi.fn();
    const resolved = { url: 'http://127.0.0.1:12345/late', previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 16, expiresAt: '2099-01-01T00:00:00Z', closeUnusedStream };
    const resolve = vi.fn().mockImplementationOnce(() => new Promise<MobileResolvedRemoteMedia>(ready => { finish = ready; }))
      .mockResolvedValue({ ...resolved, url: 'http://127.0.0.1:12345/new' });
    await act(async () => { mount({ images, initialUrl: url, onResolveRemoteMedia: resolve, resolveOpaqueSource: true }); });
    const go = (x: number) => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x } } });
    await act(async () => { go(400); });
    await act(async () => { finish(resolved); });
    expect(closeUnusedStream).toHaveBeenCalledOnce();
    await act(async () => { go(0); });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe('http://127.0.0.1:12345/new');
  });

  it('applies the resume position of a mid-play switch only once, not after swiping away and back', async () => {
    const ios = vi.spyOn(Platform, 'OS', 'get').mockReturnValue('ios');
    const url = 'xdt-video://cache/resume-once.mp4';
    const video = { key: 'resume', title: 'resume.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const next = 'https://example.org/next.jpg';
    const images = [video, { ...video, key: 'next', url: next,
      payload: { ...video.payload, media: { kind: 'image' as const, url: next, previewable: true } } }];
    const media = (name: string, extra = {}) => ({ url: 'https://cdn.invalid/' + name, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 1, expiresAt: '2099-01-01T00:00:00Z', closeUnusedStream: vi.fn(), ...extra });
    const small = media('small.mp4', { playbackPreview: 'mobile' });
    const resolve = vi.fn(async (request: { thumbnail?: boolean; adaptivePlayback?: unknown }) => {
      if (request.thumbnail) throw new Error('no thumb');
      return request.adaptivePlayback === 'stalled' ? small : media('original.mp4');
    });
    await act(async () => { mount({ images, initialUrl: url, onResolveRemoteMedia: resolve as never }); });
    const player = () => runtime.nodes.get('message.imageLightboxVideoPlayer');
    await act(async () => { player().onSlowStart({ needed: () => true, playRequested: () => true, startAt: () => 41.5 }); });
    expect(runtime.resumes).toEqual([{ url: small.url, startAt: 41.5 }]);
    const go = (x: number) => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x } } });
    await act(async () => { go(400); });
    await act(async () => { go(0); });
    expect(player()).toMatchObject({ url: small.url, startAt: undefined });
    expect(runtime.resumes).toEqual([{ url: small.url, startAt: 41.5 }]);
    ios.mockRestore();
  });

  it('reopens a closed video using normal cache validation after leaving the page', async () => {
    const url = 'xdt-video://cache/closed.mp4';
    const video = { key: 'closed', title: 'closed.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const next = 'https://example.org/next.jpg';
    const images = [video, { ...video, key: 'next', url: next,
      payload: { ...video.payload, media: { kind: 'image' as const, url: next, previewable: true } } }];
    const refresh: boolean[] = [];
    await act(async () => {
      mount({ images, initialUrl: url, onResolveRemoteMedia: async (request, opts) => {
        if (request.thumbnail) throw new Error('no thumbnail');
        refresh.push(!!opts?.forceRefresh);
        let open = true;
        return { url: 'http://127.0.0.1:12345/stream' + refresh.length, previewable: true,
          mimeType: 'video/mp4', ossKey: '', size: 16, expiresAt: '2099-01-01T00:00:00Z',
          isAvailable: () => open, protectLocalFile: () => {
            if (!open) throw new Error('closed');
            return () => { open = false; };
          } };
      } });
    });
    const go = (x: number) => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x } } });
    await act(async () => { go(400); });
    await act(async () => { go(0); });
    expect(refresh).toEqual([false, false]);
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe('http://127.0.0.1:12345/stream2');
  });

  it('reclamps zoom after rotation and still returns to the centered image', () => {
    const harness = mount();
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    doubleTapAtCorner(); finishAnimations();
    runtime.dimensions = { width: 800, height: 400 };
    runtime.insets = { top: 0, bottom: 20, left: 59, right: 0 };
    harness.props.onClose = vi.fn();
    harness.render();
    const chromeBounds = () => Object.assign({}, ...runtime.nodes.get("preview.header").style);
    expect(chromeBounds().paddingLeft).toBeGreaterThanOrEqual(59);
    expect(chromeBounds().paddingRight).toBeLessThan(59);
    expect(transform().x).toBeCloseTo(0);
    expect(transform().y).toBe(-300);
    expect(transform().scale).toBe(2.5);
    doubleTapAtCorner(); finishAnimations();
    expect(transform()).toEqual({ x: 0, y: 0, scale: 1 });
    runtime.insets = { top: 0, bottom: 20, left: 0, right: 59 };
    harness.props.onClose = vi.fn();
    harness.render();
    expect(chromeBounds().paddingLeft).toBeLessThan(59);
    expect(chromeBounds().paddingRight).toBeGreaterThanOrEqual(59);
  });

  it.each(["", "12 KB · 2026-01-01"])(
    "keeps long file names and actions in one scroll area on a short tablet (detail: %s)",
    (metaLabel) => {
      runtime.dimensions = { width: 1024, height: 240 };
      runtime.insets = { top: 24, bottom: 24, left: 0, right: 0 };
      const name = "landscape-preview-".repeat(12) + "wide.png";
      const images = buildFileBrowserGalleryImages([{
        key: "file:" + name, kind: "file", name, relPath: name, thumb: "image",
        metaLabel, sizeBytes: 12288, mtimeMs: 0,
      }], (path) => "/docs/" + path);
      mount({
        images, initialUrl: images[0]!.url,
        extraActions: [{ key: "copyPath", label: "Copy path", icon: () => null, onPress: vi.fn() }],
      });
      press("preview.more");
      const menu = container.querySelector('[data-native-name="ScrollView"]');
      expect(menu?.textContent).toContain("Copy path");
      expect(menu?.textContent).toContain("message.attachmentPreview.actualSize");
      expect(menu?.textContent).toContain(name);
      if (metaLabel) expect(menu?.textContent).toContain(metaLabel);
    },
  );

  it('includes the visible unfinished stroke and ignores drawing delivered after submit', async () => {
    let complete!: () => void;
    const onSubmit = vi.fn(() => new Promise<void>((resolve) => { complete = resolve; }));
    mount({ annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = gestures().find(
      (g) => g.kind === 'Pan' && g.options.minDistance === 0)!;
    fire(draw, 'onStart', { x: 100, y: 200 });
    press('message.imageLightboxAnnotationSubmit');
    fire(draw, 'onUpdate', { x: 300, y: 600 });
    fire(draw, 'onFinalize');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0]).toEqual(expect.arrayContaining([
      [{ points: [{ x: 0.25, y: 0.25 }] }],
    ]));
    await act(async () => { complete(); });
  });

  it('preserves the unfinished stroke when submission fails and drawing resumes', async () => {
    let reject!: (error: Error) => void;
    const onSubmit = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    mount({ annotation: { submitLabel: 'Send', onSubmit } });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 400, height: 800 } }));
    press('message.imageLightboxAnnotateButton');
    const draw = () => gestures().find((g) => g.kind === 'Pan' && g.options.minDistance === 0)!;
    fire(draw(), 'onStart', { x: 100, y: 200 });
    press('message.imageLightboxAnnotationSubmit');
    fire(draw(), 'onFinalize');
    await act(async () => { await Promise.resolve(); });
    await act(async () => { reject(new Error('offline')); });
    fire(draw(), 'onStart', { x: 300, y: 600 });
    fire(draw(), 'onFinalize');
    press('message.imageLightboxAnnotationSubmit');
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[1]).toEqual(expect.arrayContaining([
      [{ points: [{ x: 0.25, y: 0.25 }] }, { points: [{ x: 0.75, y: 0.75 }] }],
    ]));
    await act(async () => { reject(new Error('offline')); });
  });

  it("offers an accessible close while zoomed and handles accessibility escape", () => {
    const { props } = mount();
    doubleTapAtCorner();
    finishAnimations();
    expect(
      runtime.nodes.get("message.imageLightboxCloseButton").accessibilityRole,
    ).toBe("button");
    press("message.imageLightboxCloseButton");
    act(() =>
      runtime.nodes.get("message.imageLightbox").onAccessibilityEscape(),
    );
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("retries a direct image in place after a native load failure", () => {
    const { props } = mount();
    act(() => runtime.nodes.get("Image").onError());
    expect(runtime.nodes.has("message.imageLightboxRetryButton")).toBe(true);
    press("message.imageLightboxRetryButton");
    act(() =>
      runtime.nodes
        .get("Image")
        .onLoad({ source: { width: 400, height: 800 } }),
    );
    expect(props.onClose).not.toHaveBeenCalled();
    expect(runtime.nodes.get("Image").source.uri).toBe(props.initialUrl);
  });

  it("saves the original directly from the toolbar without a share handler", async () => {
    const { props } = mount();
    expect(runtime.nodes.get("message.imageLightboxSave").disabled).toBe(true);
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 400, height: 800 } }));
    await act(async () => { await runtime.nodes.get("message.imageLightboxSave").onPress(); });
    expect(runtime.savePreviewImage).toHaveBeenCalledWith(props.initialUrl, undefined, "Image");
  });

  it('keeps the displayed cache file protected through a pending save and releases it on failure', async () => {
    const cache = await import('@/session/remoteMediaDiskCache');
    const release = vi.fn();
    const retain = vi.spyOn(cache, 'retainProtectedRemoteMediaFile').mockReturnValueOnce(release);
    const pending = Promise.withResolvers<void>();
    try {
      const { props } = mount({ onSaveFile: () => pending.promise });
      press('message.imageLightboxSaveFile');
      expect(retain).toHaveBeenCalledExactlyOnceWith(props.initialUrl);
      expect(release).not.toHaveBeenCalled();
      await act(async () => { pending.reject(new Error('disk full')); });
      expect(release).toHaveBeenCalledOnce();
    } finally {
      retain.mockRestore();
    }
  });

  it('cancels an unfinished image save download when the lightbox closes', async () => {
    const pending = Promise.withResolvers<void>();
    const onSaveFile = vi.fn<NonNullable<ImageLightboxProps['onSaveFile']>>(() => pending.promise);
    mount({ onSaveFile });
    press('message.imageLightboxSaveFile');
    await act(async () => { await Promise.resolve(); });
    const signal = onSaveFile.mock.calls[0]![3];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    act(() => root.render(null));
    expect(signal?.aborted).toBe(true);
    await act(async () => { pending.resolve(); });
  });

  it('does not report an account change during image save as a write failure', async () => {
    mount({ onSaveFile: vi.fn().mockRejectedValue(new Error('FILE_SAVE_CANCELLED')) });
    await act(async () => { press('message.imageLightboxSaveFile'); });
    expect(runtime.alerts).toEqual([]);
    expect(runtime.nodes.get('message.imageLightboxSaveFile').disabled).toBe(false);
  });

  it("shows save-to-phone busy state on the lightbox button and alerts inside the lightbox on failure", async () => {
    let reject!: (error: Error) => void;
    const onSaveFile = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    mount({ onSaveFile });
    const button = () => runtime.nodes.get("message.imageLightboxSaveFile");
    expect(button()).toBeTruthy();
    expect(button().disabled).toBe(false);
    press("message.imageLightboxSaveFile");
    await act(async () => { await Promise.resolve(); });
    expect(onSaveFile).toHaveBeenCalledOnce();
    expect(button().disabled).toBe(true);
    await act(async () => { reject(new Error("disk full")); });
    expect(runtime.alerts.at(-1)?.[0]).toBe("files.preview.saveFailed");
    expect(button().disabled).toBe(false);
  });

  it("keeps save-to-phone disabled until the active image is ready", () => {
    const image = {
      key: "remote",
      url: "xdt-image://cache/remote.png",
      title: "remote.png",
      payload: { kind: "media" as const, media: { kind: "image" as const, url: "xdt-image://cache/remote.png", previewable: false } },
    } as unknown as ImageLightboxProps["images"][number];
    mount({ images: [image], initialUrl: image.url, onSaveFile: vi.fn() });
    expect(runtime.nodes.get("message.imageLightboxSaveFile").disabled).toBe(true);
  });

  it.each(['replace', 'close'])('does not alert for a pending share after the image has left (%s)', async mode => {
    let reject!: (error: Error) => void;
    const onShareImage = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const { props, render } = mount({ onShareImage });
    press('message.imageLightboxShareButton');
    await act(async () => { await Promise.resolve(); });
    expect(onShareImage).toHaveBeenCalledOnce();
    if (mode === 'close') {
      act(() => root.render(null));
    } else {
      props.images = [props.images[1]];
      render();
    }
    await act(async () => { reject(new Error('share failed')); });
    expect(runtime.alerts).toHaveLength(0);
  });

  it("deduplicates sharing and restores its button after rejection", async () => {
    let reject!: (error: Error) => void;
    const onShareImage = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    mount({ onShareImage });
    press("message.imageLightboxShareButton");
    press("message.imageLightboxShareButton");
    await act(async () => {
      await Promise.resolve();
    });
    expect(onShareImage).toHaveBeenCalledTimes(1);
    expect(runtime.nodes.get("message.imageLightboxShareButton").disabled).toBe(
      true,
    );
    await act(async () => {
      reject(new Error("offline"));
    });
    expect(runtime.nodes.get("message.imageLightboxShareButton").disabled).toBe(
      false,
    );
  });

  it.each([false, true])(
    "freezes gestures and closing during submission (annotating=%s)",
    async (annotating) => {
      let complete!: () => void;
      const onSubmit = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            complete = resolve;
          }),
      );
      const { props } = mount({
        annotation: { allowDirectSubmit: true, submitLabel: "Send", onSubmit },
      });
      if (annotating) {
        act(() => runtime.nodes.get("Image").onLoad({ source: { width: 400, height: 800 } }));
        press("message.imageLightboxAnnotateButton");
      }
      const submitId = annotating
        ? "message.imageLightboxAnnotationSubmit"
        : "message.imageLightboxSendToChatButton";
      press(submitId);
      press(submitId);
      await act(async () => {
        await Promise.resolve();
      });
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(gestures().every((g) => g.options.enabled === false)).toBe(true);
      expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
      act(() => runtime.nodes.get("Modal").onRequestClose());
      expect(props.onClose).not.toHaveBeenCalled();
      await act(async () => {
        complete();
      });
      expect(props.onClose).toHaveBeenCalledTimes(1);
    },
  );

  it("recovers from a synchronously throwing submit callback", async () => {
    mount({
      annotation: {
        allowDirectSubmit: true,
        submitLabel: "Send",
        onSubmit: () => {
          throw new Error("offline");
        },
      },
    });
    press("message.imageLightboxSendToChatButton");
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      runtime.nodes.get("message.imageLightboxSendToChatButton").disabled,
    ).toBe(false);
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(true);
  });
});

describe("annotation drawing", () => {
  const drawGesture = () => gestures().find((g) => g.kind === "Pan" && g.options.minDistance === 0)!;
  const load = () => act(() => runtime.nodes.get("Image").onLoad({ source: { width: 400, height: 800 } }));
  const annotating = () => runtime.nodes.get("FlatList").scrollEnabled === false;
  const submittedStrokes = async (onSubmit: ReturnType<typeof vi.fn>) => {
    press("message.imageLightboxAnnotationSubmit");
    await act(async () => { await Promise.resolve(); });
    return onSubmit.mock.calls.at(-1)?.[2];
  };

  it("disables the pen until the image size is known, then enters annotate mode", () => {
    mount({ annotation: { submitLabel: "Send", onSubmit: vi.fn() } });
    expect(runtime.nodes.get("message.imageLightboxAnnotateButton").disabled).toBe(true);
    press("message.imageLightboxAnnotateButton");
    expect(annotating()).toBe(false);
    load();
    expect(runtime.nodes.get("message.imageLightboxAnnotateButton").disabled).toBe(false);
    press("message.imageLightboxAnnotateButton");
    expect(annotating()).toBe(true);
  });

  it("explains why the pen is unavailable when the host blocks annotation (pending replacement)", () => {
    let reason: string | undefined = "Still uploading";
    mount({ annotation: { submitLabel: "Save", onSubmit: vi.fn(), annotationBlockedReason: () => reason } });
    load();
    const pen = () => runtime.nodes.get("message.imageLightboxAnnotateButton");
    expect(pen().disabled).toBe(false);
    expect(pen().accessibilityLabel).toBe("message.lightbox.annotateImageUnavailable");
    expect(pen().accessibilityHint).toBe("Still uploading");
    press("message.imageLightboxAnnotateButton");
    expect(runtime.alerts).toEqual([["message.lightbox.annotateUnavailableTitle", "Still uploading"]]);
    expect(annotating()).toBe(false);
    reason = undefined;
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 401, height: 800 } }));
    expect(pen().accessibilityLabel).toBe("message.lightbox.annotateImage");
    press("message.imageLightboxAnnotateButton");
    expect(annotating()).toBe(true);
  });

  it("drops the stray dot left when a second finger starts a pinch, but keeps taps and real strokes", async () => {
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    mount({ annotation: { submitLabel: "Send", onSubmit } });
    load();
    press("message.imageLightboxAnnotateButton");
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onUpdate", { x: 104, y: 203 });
    fire(drawGesture(), "onFinalize", {}, false);
    expect(runtime.nodes.get("message.imageLightboxAnnotationUndo").disabled).toBe(true);
    fire(drawGesture(), "onStart", { x: 200, y: 400 });
    fire(drawGesture(), "onFinalize", {}, true);
    fire(drawGesture(), "onStart", { x: 100, y: 100 });
    fire(drawGesture(), "onUpdate", { x: 140, y: 100 });
    fire(drawGesture(), "onFinalize", {}, false);
    const strokes = await submittedStrokes(onSubmit);
    expect(strokes).toEqual([
      { points: [{ x: 0.5, y: 0.5 }] },
      { points: [{ x: 0.25, y: 0.125 }, { x: 0.35, y: 0.125 }] },
    ]);
  });

  it("ignores drawing before the image size is known", async () => {
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    mount({ annotation: { submitLabel: "Send", onSubmit }, autoAnnotate: true });
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onFinalize", {}, true);
    expect(await submittedStrokes(onSubmit)).toEqual([]);
  });

  it("samples points by screen distance so zoomed drawing keeps precision", async () => {
    const onSubmit = vi.fn(() => new Promise<void>(() => undefined));
    mount({ annotation: { submitLabel: "Send", onSubmit } });
    load();
    press("message.imageLightboxAnnotateButton");
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onUpdate", { x: 100, y: 201 });
    fire(drawGesture(), "onUpdate", { x: 100, y: 202 });
    fire(drawGesture(), "onFinalize", {}, true);
    expect(await submittedStrokes(onSubmit)).toEqual([
      { points: [{ x: 0.25, y: 0.25 }, { x: 0.25, y: 0.2525 }] },
    ]);
  });

  it("asks before discarding changed strokes and exits immediately when unchanged", () => {
    mount({ annotation: { submitLabel: "Send", onSubmit: vi.fn() } });
    load();
    press("message.imageLightboxAnnotateButton");
    press("message.imageLightboxAnnotationCancel");
    expect(runtime.alerts).toHaveLength(0);
    expect(annotating()).toBe(false);

    press("message.imageLightboxAnnotateButton");
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onFinalize", {}, true);
    press("message.imageLightboxAnnotationCancel");
    expect(runtime.alerts).toHaveLength(1);
    const [title, , buttons] = runtime.alerts[0];
    expect(title).toBe("message.lightbox.discardAnnotationTitle");
    expect(buttons.map((b) => b.style)).toEqual(["cancel", "destructive"]);
    act(() => buttons[0].onPress?.());
    expect(annotating()).toBe(true);
    act(() => runtime.nodes.get("Modal").onRequestClose());
    expect(runtime.alerts).toHaveLength(2);
    act(() => runtime.alerts[1][2][1].onPress?.());
    expect(annotating()).toBe(false);
    press("message.imageLightboxAnnotateButton");
    expect(runtime.nodes.get("message.imageLightboxAnnotationUndo").disabled).toBe(true);
  });

  it("does not ask when the only change was undone back to the existing strokes", () => {
    const existing = [{ points: [{ x: 0.1, y: 0.1 }] }];
    mount({ annotation: { submitLabel: "Save", onSubmit: vi.fn(), initialStrokesFor: () => existing } });
    load();
    press("message.imageLightboxAnnotateButton");
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onFinalize", {}, true);
    press("message.imageLightboxAnnotationUndo");
    press("message.imageLightboxAnnotationCancel");
    expect(runtime.alerts).toHaveLength(0);
    expect(annotating()).toBe(false);
  });

  it("autoAnnotate opens in annotate mode and discarding closes the viewer", () => {
    const { props } = mount({ annotation: { submitLabel: "Send", onSubmit: vi.fn() }, autoAnnotate: true });
    expect(runtime.nodes.has("message.imageLightboxAnnotationCancel")).toBe(true);
    press("message.imageLightboxAnnotationCancel");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("autoAnnotate confirms before closing when strokes were drawn", () => {
    const { props } = mount({ annotation: { submitLabel: "Send", onSubmit: vi.fn() }, autoAnnotate: true });
    load();
    fire(drawGesture(), "onStart", { x: 100, y: 200 });
    fire(drawGesture(), "onFinalize", {}, true);
    act(() => runtime.nodes.get("message.imageLightbox").onAccessibilityEscape());
    expect(props.onClose).not.toHaveBeenCalled();
    act(() => runtime.alerts[0][2][1].onPress?.());
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("prewarms the host while annotating and releases it on exit", () => {
    const release = vi.fn();
    const prewarm = vi.fn(() => release);
    mount({ annotation: { submitLabel: "Send", onSubmit: vi.fn(), prewarm } });
    load();
    expect(prewarm).not.toHaveBeenCalled();
    press("message.imageLightboxAnnotateButton");
    expect(prewarm).toHaveBeenCalledTimes(1);
    press("message.imageLightboxAnnotationCancel");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("passes the decoded image size with the submission", async () => {
    const onSubmit = vi.fn((..._args: unknown[]) => new Promise<void>(() => undefined));
    mount({ annotation: { submitLabel: "Send", allowDirectSubmit: true, onSubmit } });
    load();
    press("message.imageLightboxSendToChatButton");
    await act(async () => { await Promise.resolve(); });
    expect(onSubmit.mock.calls[0][3]).toMatchObject({ naturalWidth: 400, naturalHeight: 800 });
  });
});

describe("chrome toggle, loading and video pages", () => {
  const singleTap = () =>
    gestures().find((g) => g.kind === "Tap" && g.options.numberOfTaps === 1)!;
  const chrome = () => runtime.nodes.get("message.imageLightboxChrome");
  const chromeOpacity = () => chrome().style[1].current.opacity;

  it("toggles the chrome on single tap instead of closing, at any zoom", () => {
    const { props } = mount();
    fire(singleTap(), "onEnd", {}, true);
    finishAnimations();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(isMounted("message.imageLightboxCloseButton")).toBe(false);

    doubleTapAtCorner();
    finishAnimations();
    fire(singleTap(), "onEnd", {}, true);
    finishAnimations();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(isMounted("message.imageLightboxCloseButton")).toBe(true);
  });

  it("lets the placeholder zoom and shows a loading bar instead of the tools while the original is loading", async () => {
    const url = "xdt-image://cache/photo.png";
    const image = {
      key: "remote", title: "Photo", url,
      payload: { kind: "media", media: { kind: "image", url, previewable: false } },
    } as ImageLightboxProps["images"][number];
    let finish!: (media: unknown) => void;
    const resolver = vi.fn((media: { thumbnail?: boolean }) =>
      media.thumbnail
      ? Promise.resolve({ url: "file:///thumb.png", previewable: true })
      : new Promise((resolve) => { finish = resolve; }));
    runtime.gesture = null;
    await act(async () => {
      mount({
        images: [image], initialUrl: url, onResolveRemoteMedia: resolver as never, onShareImage: vi.fn(),
        annotation: { submitLabel: "Send", allowDirectSubmit: true, onSubmit: vi.fn() },
      });
    });

    expect(runtime.gesture).not.toBeNull();
    const preview = () => runtime.nodes.get("message.imageLightboxPreviewLayer");
    expect(preview().source.uri).toBe("file:///thumb.png");
    expect(isMounted("message.imageLightboxLoadingBar")).toBe(true);
    expect(
      runtime.nodes.get("message.imageLightboxLoadingBar").accessibilityLabel,
    ).toBe("message.lightbox.loadingOriginal");
    expect(isMounted("message.imageLightboxShareButton")).toBe(false);
    expect(isMounted("message.imageLightboxSendToChatButton")).toBe(false);
    expect(isMounted("message.imageLightboxAnnotateButton")).toBe(false);

    act(() => preview().onLoad({ source: { width: 160, height: 90 } }));
    doubleTapAtCorner();
    finishAnimations();
    expect(runtime.nodes.get("message.imageLightboxTransformLayer").style[1].current.transform[4].scale).toBe(2.5);

    await act(async () => {
      finish({ url: "file:///full.png", previewable: true, mimeType: "image/png" });
    });
    expect(isMounted("message.imageLightboxLoadingBar")).toBe(true);
    act(() => runtime.nodes.get("Image").onLoad({ source: { width: 1600, height: 900 } }));
    expect(isMounted("message.imageLightboxLoadingBar")).toBe(false);
    expect(runtime.nodes.get("message.imageLightboxShareButton").disabled).toBe(false);
    expect(runtime.nodes.get("message.imageLightboxSendToChatButton").disabled).toBe(false);
    expect(runtime.nodes.get("message.imageLightboxAnnotateButton").disabled).toBe(false);
  });

  it("zooms the container and leaves both image layers without an animated style, so a GIF is not reloaded", async () => {
    const url = "xdt-image://cache/loop.gif";
    const image = {
      key: "loop", title: "Loop", url, previewUri: "file:///thumb.webp",
      payload: { kind: "media", media: { kind: "image", url, previewable: false } },
    } as ImageLightboxProps["images"][number];
    await act(async () => {
      mount({ images: [image], initialUrl: url, onResolveRemoteMedia: (async (media: { thumbnail?: boolean }) => {
        if (media.thumbnail) throw new Error("not cached");
        return { url: "file:///loop.gif", previewable: true, mimeType: "image/gif" };
      }) as never });
    });
    doubleTapAtCorner();
    finishAnimations();
    expect(transform().scale).toBe(2.5);
    for (const layer of ["message.imageLightboxPreviewLayer", "Image"]) {
      expect([runtime.nodes.get(layer).style].flat().some((style) => "current" in style)).toBe(false);
    }
  });

  it("backs a sent image with its local copy from the first frame when no remote thumbnail is cached", async () => {
    const url = "xdt-image://cache/sent.png";
    const image = {
      key: "sent", title: "Sent", url, previewUri: "file:///sent-local.jpg",
      payload: { kind: "media", media: { kind: "image", url, previewable: false } },
    } as ImageLightboxProps["images"][number];
    const resolver = vi.fn((media: { thumbnail?: boolean }) =>
      media.thumbnail
      ? Promise.reject(new Error("not cached"))
      : new Promise(() => undefined));
    await act(async () => {
      mount({ images: [image], initialUrl: url, onResolveRemoteMedia: resolver as never });
    });
    expect(runtime.nodes.get("message.imageLightboxPreviewLayer").source.uri).toBe("file:///sent-local.jpg");
    expect(runtime.nodes.has("message.imageLightboxRetryButton")).toBe(false);
  });

  it.each([
    [Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' }), 'message.lightbox.deviceOffline'],
    [new DeviceLinkError('MEDIA_FETCH_FAILED', 'AGENT_NET_MEDIA_PEER_UNAVAILABLE'), 'message.lightbox.agentNetUnavailable'],
  ] as const)('keeps the zoomed preview through %s and retries until the original paints', async (failure, messageKey) => {
    const url = "xdt-image://cache/broken.png";
    const image = {
      key: "broken", title: "Broken", url,
      payload: { kind: "media", media: { kind: "image", url, previewable: false } },
    } as ImageLightboxProps["images"][number];
    const failures = new Map<string, (error: Error) => void>();
    let finish!: (media: unknown) => void;
    const resolver = vi.fn((media: { url: string; thumbnail?: boolean }) =>
      media.thumbnail
      ? Promise.resolve({ url: "file:///thumb.png", previewable: true })
      : new Promise((resolve, reject) => { finish = resolve; failures.set(media.url, reject); }));
    const fail = (error: Error) => failures.get(url)!(error);
    await act(async () => {
      const nextUrl = "xdt-image://cache/next.png";
      const next = {
        key: "next", title: "Next", url: nextUrl,
        payload: { kind: "media", media: { kind: "image", url: nextUrl, previewable: false } },
      } as ImageLightboxProps["images"][number];
      mount({ images: [image, next], initialUrl: url, onResolveRemoteMedia: resolver as never,
        onShareImage: vi.fn(), annotation: { submitLabel: 'Send', allowDirectSubmit: true, onSubmit: vi.fn() } });
    });
    act(() => runtime.nodes.get("message.imageLightboxPreviewLayer").onLoad({ source: { width: 160, height: 90 } }));
    doubleTapAtCorner();
    finishAnimations();
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);

    await act(async () => { fail(failure); });
    const preview = () => runtime.nodes.get('message.imageLightboxPreviewLayer');
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(true);
    expect(preview().source.uri).toBe('file:///thumb.png');
    expect(runtime.nodes.get("message.imageLightboxTransformLayer").style[1].current.transform[4].scale).toBe(2.5);
    expect(container.textContent).toContain('message.lightbox.originalUnavailable');
    expect(container.textContent).toContain(messageKey);
    expect(container.textContent).not.toContain('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    expect(runtime.nodes.has("message.imageLightboxRetryButton")).toBe(true);
    expect(runtime.nodes.get("FlatList").scrollEnabled).toBe(false);
    expect(isMounted('message.imageLightboxLoadingBar')).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxShareButton').disabled).toBe(true);
    expect(runtime.nodes.get('message.imageLightboxSendToChatButton').disabled).toBe(true);

    fire(singleTap(), 'onEnd', {}, true);
    finishAnimations();
    expect(isMounted('message.imageLightboxOriginalNotice')).toBe(false);
    fire(singleTap(), 'onEnd', {}, true);
    finishAnimations();
    press('message.imageLightboxRetryButton');
    const callsWhileLoading = resolver.mock.calls.length;
    press('message.imageLightboxRetryButton');
    expect(resolver.mock.calls).toHaveLength(callsWhileLoading);
    expect(runtime.nodes.get('message.imageLightboxRetryButton').disabled).toBe(true);
    expect(runtime.nodes.get("message.imageLightboxTransformLayer").style[1].current.transform[4].scale).toBe(2.5);
    expect(resolver).toHaveBeenLastCalledWith(expect.objectContaining({ url }), { front: true, forceRefresh: true, signal: expect.any(AbortSignal) });
    await act(async () => { fail(new Error('still offline')); });
    expect(preview().source.uri).toBe('file:///thumb.png');
    expect(runtime.nodes.get('message.imageLightboxRetryButton').disabled).toBe(false);
    press('message.imageLightboxRetryButton');
    await act(async () => { finish({ url: 'file:///full.png', previewable: true, mimeType: 'image/png' }); });
    expect(preview()).toBeDefined();
    expect(runtime.nodes.get('message.imageLightboxRetryButton').disabled).toBe(true);
    expect(isMounted('message.imageLightboxLoadingBar')).toBe(true);
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 1600, height: 900 } }));
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(false);
    expect(isMounted('message.imageLightboxOriginalNotice')).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxTransformLayer').style[1].current.transform[4].scale).toBe(2.5);
    expect(runtime.nodes.get('message.imageLightboxShareButton').disabled).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxAnnotateButton').disabled).toBe(false);
  });

  it('shows a terminal error when both the original request and its preview fail', async () => {
    const url = 'xdt-image://cache/missing.png';
    let fail!: (error: Error) => void;
    const resolver = vi.fn((media: { thumbnail?: boolean }) => media.thumbnail
      ? Promise.resolve({ url: 'file:///thumb.png', previewable: true })
      : new Promise((_resolve, reject) => { fail = reject; }));
    await act(async () => { mount({ images: [{ key: 'missing', url,
      payload: { kind: 'media', media: { kind: 'image', url, previewable: false } } } as never],
      initialUrl: url, onResolveRemoteMedia: resolver as never }); });
    await act(async () => { fail(new Error('offline')); });
    act(() => runtime.nodes.get('message.imageLightboxPreviewLayer').onError());
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(false);
    expect(isMounted('message.imageLightboxLoading')).toBe(false);
    expect(isMounted('message.imageLightboxOriginalNotice')).toBe(false);
    expect(runtime.nodes.has('message.imageLightboxRetryButton')).toBe(true);
    expect(runtime.nodes.get('FlatList').scrollEnabled).toBe(true);
  });

  it('retains the preview after native decode and refresh fail, and can reload the same repaired path', async () => {
    const url = 'xdt-image://cache/repair.png';
    const full = { url: 'file:///full.png', previewable: true, mimeType: 'image/png' };
    let fail!: (error: Error) => void;
    const resolver = vi.fn((media: { thumbnail?: boolean }) => media.thumbnail
      ? Promise.resolve({ url: 'file:///thumb.png', previewable: true })
      : Promise.resolve(full));
    await act(async () => { mount({ images: [{ key: 'repair', url,
      payload: { kind: 'media', media: { kind: 'image', url, previewable: false } } } as never],
      initialUrl: url, onResolveRemoteMedia: resolver as never, onShareImage: vi.fn() }); });
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 1600, height: 900 } }));
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(false);
    resolver.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    await act(async () => { runtime.nodes.get('Image').onError(); });
    await act(async () => { fail(new Error('offline')); });
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(true);
    expect(isMounted('message.imageLightboxOriginalNotice')).toBe(true);
    expect(container.querySelector('[data-native-name="Image"]:not([data-testid])')).toBeNull();
    expect(runtime.nodes.get('message.imageLightboxShareButton').disabled).toBe(true);

    resolver.mockResolvedValue({ ...full });
    await act(async () => { press('message.imageLightboxRetryButton'); });
    expect(container.querySelector('[data-native-name="Image"]:not([data-testid])')).not.toBeNull();
    act(() => runtime.nodes.get('Image').onLoad({ source: { width: 1600, height: 900 } }));
    expect(isMounted('message.imageLightboxPreviewLayer')).toBe(false);
    expect(isMounted('message.imageLightboxOriginalNotice')).toBe(false);
    expect(runtime.nodes.get('message.imageLightboxShareButton').disabled).toBe(false);
  });

  it.each(['swap', 'caught up', 'opaque'])('moves a stalled full-screen video to a smaller one and back to the original (%s)', async mode => {
    vi.spyOn(Platform, 'OS', 'get').mockReturnValue('ios');
    const url = 'xdt-video://cache/stalled.mp4';
    const video = { key: 'stalled', title: 'stalled.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const open = new Set<string>();
    const media = (name: string, extra = {}) => ({ url: 'https://cdn.invalid/' + name, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 1, expiresAt: '2099-01-01T00:00:00Z', closeUnusedStream: vi.fn(),
      protectLocalFile: () => { open.add(name); return () => { open.delete(name); }; }, ...extra });
    const small = media('small.mp4', { playbackPreview: 'mobile' });
    const resolve = vi.fn(async (request: { thumbnail?: boolean; adaptivePlayback?: unknown }) => {
      if (request.thumbnail) throw new Error('no thumb');
      return request.adaptivePlayback === 'stalled' ? small : media('original.mp4');
    });
    await act(async () => { mount({ images: [video], initialUrl: url, onResolveRemoteMedia: resolve as never, resolveOpaqueSource: mode === 'opaque' }); });
    const player = () => runtime.nodes.get('message.imageLightboxVideoPlayer');
    const menu = () => (runtime.nodes.get('preview.menu').actions as Array<{ id: string }>).map(action => action.id);
    const slow = { needed: () => mode !== 'caught up', playRequested: () => true, startAt: () => 41.5 };
    const asked = () => resolve.mock.calls.filter(([request]) => request.adaptivePlayback === 'stalled').length;
    expect(menu()).not.toContain('original');
    await act(async () => { player().onSlowStart(slow); player().onSlowStart(slow); });
    expect(asked()).toBe(mode === 'opaque' ? 0 : 1);
    if (mode !== 'swap') {
      expect(player().url).toContain('original.mp4');
      expect(small.closeUnusedStream).toHaveBeenCalledTimes(mode === 'opaque' ? 0 : 1);
      await act(async () => { await player().onSlowStart({ ...slow, needed: () => true }); });
      if (mode === 'caught up') {
        expect(player().url).toBe(small.url);
        expect(runtime.resumes).toContainEqual({ url: small.url, startAt: 41.5 });
      }
      else expect(asked()).toBe(0);
      return;
    }
    expect(player()).toMatchObject({ url: small.url, autoPlay: true });
    expect(runtime.resumes).toContainEqual({ url: small.url, startAt: 41.5 });
    expect([...open]).toEqual(['small.mp4']);
    expect((await runtime.nodes.get('message.videoDownload').resolveOriginal(new AbortController().signal)).url).toContain('original.mp4');
    open.clear();
    open.add('small.mp4');
    await act(async () => runtime.nodes.get('preview.menu').onAction('original'));
    expect(player()).toMatchObject({ autoPlay: true });
    expect(player().url).toContain('original.mp4');
    expect([...open]).toEqual(['original.mp4']);
    expect(menu()).not.toContain('original');
    await act(async () => player().onSlowStart(slow));
    expect(asked()).toBe(1);
  });

  it('uses a preview that finishes preparing after a mid-play stall replaces the earlier startup wait', async () => {
    vi.spyOn(Platform, 'OS', 'get').mockReturnValue('ios');
    const url = 'xdt-video://cache/startup-then-stalled.mp4';
    const video = { key: 'startup-then-stalled', title: 'startup-then-stalled.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const media = (name: string, extra = {}) => ({ url: 'https://cdn.invalid/' + name, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 1, expiresAt: '2099-01-01T00:00:00Z', closeUnusedStream: vi.fn(), ...extra });
    const small = media('small.mp4', { playbackPreview: 'mobile' });
    let finish!: (value: typeof small) => void;
    const resolve = vi.fn((request: { thumbnail?: boolean; adaptivePlayback?: unknown }) => {
      if (request.thumbnail) return Promise.reject(new Error('no thumb'));
      if (request.adaptivePlayback === 'stalled') return new Promise<typeof small>(done => { finish = done; });
      return Promise.resolve(media('original.mp4'));
    });
    await act(async () => { mount({ images: [video], initialUrl: url, onResolveRemoteMedia: resolve as never }); });
    const player = () => runtime.nodes.get('message.imageLightboxVideoPlayer');
    const asked = () => resolve.mock.calls.filter(([request]) => request.adaptivePlayback === 'stalled').length;
    let waitingAtStart = true;
    const startupWait = { needed: () => waitingAtStart, playRequested: () => true, startAt: () => 0 };
    await act(async () => { player().onSlowStart(startupWait); });
    expect(asked()).toBe(1);
    waitingAtStart = false;
    const stalledMidPlay = { needed: () => true, playRequested: () => true, startAt: () => 41.5 };
    await act(async () => { await player().onSlowStart(stalledMidPlay); });
    expect(asked()).toBe(1);
    await act(async () => { finish(small); });
    expect(player().url).toBe(small.url);
    expect(runtime.resumes).toContainEqual({ url: small.url, startAt: 41.5 });
    expect(small.closeUnusedStream).not.toHaveBeenCalled();
  });

  it('requests adaptive playback on iOS full-screen open and drops it when switching to original', async () => {
    vi.spyOn(Platform, 'OS', 'get').mockReturnValue('ios');
    const url = 'xdt-video://cache/route-slow.mp4';
    const video = { key: 'route-slow', title: 'route-slow.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const media = (name: string, extra = {}) => ({ url: 'https://cdn.invalid/' + name, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 1, expiresAt: '2099-01-01T00:00:00Z', closeUnusedStream: vi.fn(),
      protectLocalFile: () => () => undefined, ...extra });
    const small = media('small.mp4', { playbackPreview: 'mobile' });
    const original = media('original.mp4');
    const resolve = vi.fn(async (request: { thumbnail?: boolean; adaptivePlayback?: unknown }) => {
      if (request.thumbnail) throw new Error('no thumb');
      return request.adaptivePlayback ? small : original;
    });
    await act(async () => { mount({ images: [video], initialUrl: url, onResolveRemoteMedia: resolve as never }); });
    const videoCalls = () => resolve.mock.calls.filter(([req]) => !req.thumbnail).map(([req]) => req.adaptivePlayback);
    expect(videoCalls()).toEqual([true]);
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe(small.url);
    expect((runtime.nodes.get('preview.menu').actions as Array<{ id: string }>).map(action => action.id)).toContain('original');
    await act(async () => runtime.nodes.get('preview.menu').onAction('original'));
    expect(videoCalls()).toEqual([true, undefined]);
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe(original.url);
  });

  it("plays video pages with the native player, falls back to the web player and releases on close", async () => {
    const url = "xdt-video://cache/clip.mp4";
    const video = {
      key: "video", title: "clip.mp4", url,
      payload: { kind: "media", media: { kind: "video", url, previewable: false } },
    } as ImageLightboxProps["images"][number];
    let consumers = 0;
    const resolved = { url: "https://cdn.invalid/clip.mp4", previewable: true, mimeType: "video/mp4",
      protectLocalFile: () => { consumers++; return () => { consumers--; }; } };
    const resolver = vi.fn(async (media: { thumbnail?: boolean }) => {
      if (media.thumbnail) throw new Error("no thumb");
      return resolved;
    });
    const onReleaseRemoteMedia = vi.fn();
    const onShareImage = vi.fn();
    await act(async () => {
      mount({
        images: [video], initialUrl: url, onResolveRemoteMedia: resolver as never,
        onReleaseRemoteMedia, onShareImage,
      });
    });
    const player = runtime.nodes.get("message.imageLightboxVideoPlayer");
    expect(runtime.nodes.get('message.videoDownload')).toMatchObject({ source: resolved.url, mimeType: 'video/mp4',
    });
    expect(runtime.nodes.get('message.imageLightboxVideoPage').style).toMatchObject({
      height: runtime.dimensions.height,
      paddingTop: runtime.insets.top + 64,
      paddingBottom: runtime.insets.bottom + 56,
    });
    expect(player.url).toBe(resolved.url);
    expect(player.visible).toBe(true);
    expect(consumers).toBe(1);
    expect(runtime.nodes.has("message.imageLightboxShareButton")).toBe(false);
    expect(runtime.nodes.get("message.imageLightboxCloseButton")).toBeTruthy();

    act(() => player.onError("decode failed"));
    const web = runtime.nodes.get("message.imageLightboxVideoWebPlayer");
    expect(web.url).toBe(resolved.url);
    expect(consumers).toBe(1);

    runtime.nodes.delete("message.imageLightboxVideoPlayer");
    act(() => web.onStatusChange({ type: "xdt-media-player/status", state: "error", error: "decode" }));
    expect(runtime.nodes.has("message.imageLightboxRetryButton")).toBe(true);
    expect(runtime.nodes.get('message.videoDownload').source).toBe(resolved.url);
    expect(consumers).toBe(1);
    await act(async () => press("message.imageLightboxRetryButton"));
    expect(resolver).toHaveBeenLastCalledWith(
      expect.objectContaining({ url }),
      expect.objectContaining({ forceRefresh: true }),
    );
    expect(runtime.nodes.get("message.imageLightboxVideoPlayer").url).toBe(resolved.url);
    expect(consumers).toBe(1);

    act(() => root.unmount());
    expect(onReleaseRemoteMedia).toHaveBeenCalledWith(url, resolved);
    expect(consumers).toBe(0);
    root = createRoot(document.createElement("div"));
  });

  it.each([
    ['file:///cache/clip.mp4', true, false],
    ['http://127.0.0.1:12345/clip', true, false],
    ['https://cdn.invalid/clip.mp4', false, false],
    ['https://cdn.invalid/clip.mp4', false, true],
  ] as const)('preserves available exports across failed video refresh (%s, lease=%s, expired=%s)', async (source, leased, expired) => {
    const url = 'xdt-video://cache/retry.mp4';
    const video = { key: 'retry', title: 'retry.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    let consumers = 0;
    const resolved: MobileResolvedRemoteMedia = { url: source, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 16, expiresAt: expired ? '2000-01-01T00:00:00Z' : '2099-01-01T00:00:00Z',
      ...(leased ? { protectLocalFile: () => { consumers++; return () => { consumers--; }; } } : {}) };
    const resolver = vi.fn(async () => resolved);
    await act(async () => { mount({ images: [video], initialUrl: url, resolveOpaqueSource: true,
      onResolveRemoteMedia: resolver }); });
    expect(consumers).toBe(leased ? 1 : 0);
    act(() => runtime.nodes.get('message.imageLightboxVideoPlayer').onError('unsupported codec'));
    act(() => runtime.nodes.get('message.imageLightboxVideoWebPlayer').onStatusChange({ state: 'error' }));
    let reject!: (error: Error) => void;
    resolver.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await act(async () => press('message.imageLightboxRetryButton'));
    expect(runtime.nodes.get('message.videoDownload').source).toBe(expired ? null : source);
    expect(consumers).toBe(leased ? 1 : 0);
    await act(async () => reject(new Error('REMOTE_OFFLINE')));
    expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
    expect(runtime.nodes.get('message.videoDownload').source).toBe(expired ? null : source);
    expect(consumers).toBe(leased ? 1 : 0);
    resolver.mockResolvedValue({ ...resolved, expiresAt: '2099-01-01T00:00:00Z' });
    await act(async () => press('message.imageLightboxRetryButton'));
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe(source);
    expect(runtime.nodes.get('message.videoDownload').source).toBe(source);
    expect(consumers).toBe(leased ? 1 : 0);
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    expect(consumers).toBe(0);
  });

  it('keeps an active gallery stream past idle expiry and releases it on paging and close', async () => {
    vi.useFakeTimers();
    const stream = await openNativeByteStream({
      command: async <T,>(command: Record<string, unknown>) =>
        (command.op === 'httpMediaStart' ? { url: `http://127.0.0.1:12345/${'a'.repeat(43)}` } : []) as T,
      destroy: async () => undefined,
    }, 'video/mp4', async () => ({ size: 16, read: async () => undefined, close: async () => undefined }));
    const url = 'xdt-video://cache/lease.mp4';
    const video = { key: 'lease', title: 'lease.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    const resolved: MobileResolvedRemoteMedia = { url: stream.url, previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 16, expiresAt: '2099-01-01T00:00:00Z', protectLocalFile: stream.retain };
    try {
      await act(async () => { mount({ images: [video, { ...video, key: 'next', url: 'https://example.invalid/next.png',
        payload: { ...video.payload, media: { kind: 'image', url: 'https://example.invalid/next.png', previewable: true } } }],
        initialUrl: url, onResolveRemoteMedia: async () => resolved }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(308_000); });
      expect(stream.isOpen()).toBe(true);
      act(() => runtime.nodes.get('message.imageLightboxVideoPlayer').onError('decode'));
      act(() => runtime.nodes.get('message.imageLightboxVideoWebPlayer').onStatusChange({ state: 'error' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(308_000); });
      expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
      expect(runtime.nodes.get('message.videoDownload').source).toBe(stream.url);
      expect(stream.isOpen()).toBe(true);
      act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(stream.isOpen()).toBe(true);
      act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(308_000); });
      expect(stream.isOpen()).toBe(true);
      const releaseOther = stream.retain!();
      act(() => root.unmount());
      root = createRoot(document.createElement('div'));
      await vi.advanceTimersByTimeAsync(308_000);
      expect(stream.isOpen()).toBe(true);
      releaseOther();
      await vi.advanceTimersByTimeAsync(308_000);
      expect(stream.isOpen()).toBe(false);
    } finally { await stream.close(); vi.useRealTimers(); }
  });

  it.each(['success', 'stale', 'rejected'] as const)('ignores late inactive results and refreshes an expired stream (%s)', async (refreshResult) => {
    const url = 'xdt-video://cache/late.mp4';
    const video = { key: 'late', title: 'late.mp4', url,
      payload: { kind: 'media', media: { kind: 'video', url, previewable: false } } } as ImageLightboxProps['images'][number];
    let finish!: (media: MobileResolvedRemoteMedia) => void;
    let reject!: (error: Error) => void;
    let consumers = 0;
    let expired = false;
    const protectLocalFile = vi.fn(() => {
      if (expired) throw new Error('MEDIA_CLOSED');
      consumers++;
      return () => { consumers--; };
    });
    const resolved: MobileResolvedRemoteMedia = { url: 'http://127.0.0.1:12345/late', previewable: true, mimeType: 'video/mp4',
      ossKey: '', size: 16, expiresAt: '2099-01-01T00:00:00Z', protectLocalFile };
    const resolver = vi.fn(() => new Promise<MobileResolvedRemoteMedia>((resolve, rejectPromise) => {
      finish = resolve;
      reject = rejectPromise;
    }));
    await act(async () => { mount({ images: [video, { ...video, key: 'next', url: 'https://example.invalid/next.mp4',
      payload: { ...video.payload, media: { kind: 'video', url: 'https://example.invalid/next.mp4', previewable: true } } }],
      initialUrl: url, resolveOpaqueSource: true, onResolveRemoteMedia: resolver }); });
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
    await act(async () => { finish(resolved); });
    expect(protectLocalFile).not.toHaveBeenCalled();
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
    expect(consumers).toBe(1);
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
    expect(consumers).toBe(0);
    expired = true;
    act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
    expect(resolver).toHaveBeenLastCalledWith(expect.objectContaining({ url }), expect.objectContaining({ forceRefresh: true }));
    const freshProtect = vi.fn(() => { consumers++; return () => { consumers--; }; });
    const fresh = { ...resolved, protectLocalFile: freshProtect };
    await act(async () => {
      if (refreshResult === 'rejected') reject(new Error('REMOTE_OFFLINE'));
      else finish(refreshResult === 'stale' ? resolved : fresh);
    });
    if (refreshResult !== 'success') {
      expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
      expect(isMounted('message.imageLightboxVideoPlayer')).toBe(false);
      expect(isMounted('message.imageLightboxVideoWebPlayer')).toBe(false);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(consumers).toBe(0);
      expect(runtime.nodes.get('message.videoDownload').source).toBe(null);
      if (refreshResult === 'rejected') {
        act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
        act(() => runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 0 } } }));
        await act(async () => { reject(new Error('REMOTE_OFFLINE')); });
        expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
        expect(isMounted('message.imageLightboxVideoPlayer')).toBe(false);
        expect(isMounted('message.imageLightboxVideoWebPlayer')).toBe(false);
        expect(resolver).toHaveBeenCalledTimes(3);
        expect(consumers).toBe(0);
        expect(runtime.nodes.get('message.videoDownload').source).toBe(null);
      }
      resolver.mockResolvedValue(fresh);
      await act(async () => press('message.imageLightboxRetryButton'));
    }
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe(resolved.url);
    expect(runtime.nodes.get('message.videoDownload').source).toBe(resolved.url);
    expect(consumers).toBe(1);
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    expect(consumers).toBe(0);
  });
});

it('navigates mixed attachments by title buttons or a title swipe while leaving the PDF canvas in control', async () => {
  const image = { key: 'photo', title: 'photo.png', url: 'https://example.invalid/photo.png',
    payload: buildAttachmentPayload({ kind: 'image', name: 'photo.png', uri: 'https://example.invalid/photo.png', previewable: true }) };
  if (image.payload.kind !== 'media') throw new Error('not an image');
  const photo = { ...image, payload: image.payload };
  const documentPage = { key: 'pdf', title: 'notes.pdf', url: 'document:pdf', ownsHorizontalPan: true,
    renderDocument: vi.fn(() => <div data-testid="test.pdf"><PreviewHeader name="notes.pdf" onClose={vi.fn()} /></div>) };
  const images = [photo, documentPage, { ...photo, key: 'last' }];
  const list = () => runtime.nodes.get('FlatList');
  act(() => root.render(<ImageLightbox images={images} initialUrl={photo.url} onClose={vi.fn()} />));
  expect(runtime.nodes.get('preview.previous').disabled).toBe(true);
  expect(documentPage.renderDocument).not.toHaveBeenCalled();
  runtime.renderPageIndex = 1;
  press('preview.next');
  expect(isMounted('test.pdf')).toBe(true);
  expect(list().scrollEnabled).toBe(false);
  expect(runtime.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 400 });
  runtime.renderPageIndex = 2;
  const title = runtime.nodes.get('preview.pageTitle');
  act(() => {
    title.onTouchStart({ nativeEvent: { pageX: 180, pageY: 36 } });
    title.onTouchEnd({ nativeEvent: { pageX: 70, pageY: 38 } });
  });
  expect(list().scrollEnabled).toBe(true);
  expect(isMounted('test.pdf')).toBe(false);
  expect(runtime.nodes.get('preview.next').disabled).toBe(true);
  expect(runtime.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 800 });
});

describe('document pages during a pager swipe', () => {
  const photo = (key: string) => {
    const url = `https://example.invalid/${key}.png`;
    return { key, title: `${key}.png`, url,
      payload: buildAttachmentPayload({ kind: 'image', name: `${key}.png`, uri: url, previewable: true }) };
  };
  const documentPage = (key: string) => ({ key, title: `${key}.pdf`, url: `document:${key}`, ownsHorizontalPan: true,
    renderDocument: vi.fn(() => <div data-testid={`test.${key}`}><PreviewHeader name={`${key}.pdf`} onClose={vi.fn()} /></div>) });
  const list = () => runtime.nodes.get('FlatList');
  const open = (pages: any[], initialUrl: string) =>
    act(() => root.render(<ImageLightbox images={pages} initialUrl={initialUrl} onClose={vi.fn()} />));
  const beginDrag = () => act(() => { list().onScrollBeginDrag(); });
  const drag = (x: number) => act(() => { list().onScroll?.({ nativeEvent: { contentOffset: { x } } }); });
  const settle = (x: number) => act(() => { list().onMomentumScrollEnd({ nativeEvent: { contentOffset: { x } } }); });
  const mountedDocuments = () => list().data.flatMap((item: any, index: number) => {
    const row = list().renderItem({ item, index });
    return row.props.testID === 'preview.documentPage' && row.props.children ? [item.key] : [];
  });
  const pagePosition = () => runtime.nodes.get('preview.position').children;

  it('mounts the incoming document page once the swipe passes half a page, before momentum ends', () => {
    const pdf = documentPage('notes');
    const pages = [photo('photo'), pdf, photo('last')];
    runtime.renderPageIndex = 1;
    open(pages, pages[0].url);
    expect(pdf.renderDocument).not.toHaveBeenCalled();
    beginDrag();
    drag(0.4 * 400);
    expect(pdf.renderDocument).not.toHaveBeenCalled();
    drag(0.6 * 400);
    expect(pdf.renderDocument).toHaveBeenCalledOnce();
    expect(isMounted('test.notes')).toBe(true);
    const renders = pdf.renderDocument.mock.calls.length;
    drag(0.7 * 400);
    drag(0.9 * 400);
    expect(pdf.renderDocument).toHaveBeenCalledTimes(renders);
    expect(activePosition()).toBe('1 / 3');
    settle(400);
    expect(pagePosition()).toEqual([2, ' / ', 3]);
    expect(mountedDocuments()).toEqual(['notes']);
  });

  it('keeps a single document mounted once the pager settles, even when the swipe turns back without another scroll event', () => {
    const first = documentPage('first');
    const second = documentPage('second');
    const pages = [first, second, photo('last')];
    open(pages, pages[0].url);
    expect(mountedDocuments()).toEqual(['first']);
    beginDrag();
    drag(240);
    expect(mountedDocuments()).toEqual(['first', 'second']);
    settle(0);
    expect(mountedDocuments()).toEqual(['first']);
    drag(260);
    expect(mountedDocuments()).toEqual(['first', 'second']);
    settle(400);
    expect(mountedDocuments()).toEqual(['second']);
  });

  it('ignores scroll events from a relayout until the next drag begins', () => {
    const pdf = documentPage('notes');
    const pages = [photo('photo'), pdf, photo('last')];
    runtime.renderPageIndex = 1;
    open(pages, pages[0].url);
    runtime.dimensions = { width: 800, height: 400 };
    open(pages, pages[0].url);
    drag(0.6 * 800);
    expect(pdf.renderDocument).not.toHaveBeenCalled();
    beginDrag();
    drag(0.6 * 800);
    expect(pdf.renderDocument).toHaveBeenCalledOnce();
    expect(isMounted('test.notes')).toBe(true);
  });

  it('keeps only the active document mounted when earlier pages leave the gallery while it is open', () => {
    const pdf = documentPage('notes');
    const last = documentPage('last');
    open([photo('photo'), pdf, last], pdf.url);
    expect(mountedDocuments()).toEqual(['notes']);
    open([pdf, last], pdf.url);
    expect(mountedDocuments()).toEqual(['notes']);
  });
});

it('keeps markup strokes on their original page and blocks swipes during annotation', () => {
  mount({ annotation: { submitLabel: 'Send', onSubmit: vi.fn() } });
  act(() => runtime.nodes.get('Image').onLoad({ source: { width: 800, height: 400 } }));
  press('message.imageLightboxAnnotateButton');
  expect(isMounted('preview.next')).toBe(false);
  const list = runtime.nodes.get('FlatList');
  expect(list.scrollEnabled).toBe(false);
  act(() => list.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }));
  expect(activePosition()).toBe('1 / 2');
});

describe('gallery failure copy', () => {
  const fetchFailed = 'deviceLink.remoteError.mediaFetchFailed';
  const unavailable = 'files.presentation.preview.failure.default';
  const notFound = 'files.presentation.preview.failure.notFound';
  const item = (kind: 'image' | 'video', name: string) => {
    const url = 'xdt-file://open?path=%2Ffixture%2F' + name;
    return { key: name, title: name, url,
      payload: { kind: 'media', media: { kind, url, previewable: false } } } as ImageLightboxProps['images'][number];
  };
  const video = item('video', 'clip.mp4');
  const photo = item('image', 'photo.png');
  const playable: MobileResolvedRemoteMedia = { url: 'file:///fixture/clip.mp4', previewable: true, mimeType: 'video/mp4',
    ossKey: '', size: 16, expiresAt: '2099-01-01T00:00:00Z' };
  const shown = () => [fetchFailed, unavailable, notFound, 'files.preview.playbackFailed', 'files.preview.unsupportedType', 'message.lightbox.loadFailed', 'message.lightbox.sourceMissing',
    'message.lightbox.deviceOffline', 'message.lightbox.agentNetUnavailable'].filter(key => container.textContent?.includes(key));
  const failPlayback = () => {
    act(() => runtime.nodes.get('message.imageLightboxVideoPlayer').onError('decode'));
    act(() => runtime.nodes.get('message.imageLightboxVideoWebPlayer').onStatusChange({ state: 'error' }));
  };

  it.each([
    ['INVOKE_TIMEOUT', fetchFailed, 'message.lightbox.loadFailed'],
    ['[MEDIA_SOURCE_MISSING] gone', notFound, 'message.lightbox.sourceMissing'],
    ['NOT_CONNECTED', 'message.lightbox.deviceOffline', 'message.lightbox.deviceOffline'],
    ['AGENT_NET_MEDIA_PEER_UNAVAILABLE', 'message.lightbox.agentNetUnavailable', 'message.lightbox.agentNetUnavailable'],
  ])('describes %s for the media on each page of a mixed gallery', async (code, videoCopy, imageCopy) => {
    const resolver = vi.fn(async () => { throw new Error(code); });
    await act(async () => { mount({ images: [video, photo], initialUrl: video.url, onResolveRemoteMedia: resolver }); });
    expect(shown()).toEqual([videoCopy]);
    expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
    runtime.renderPageIndex = 1;
    await act(async () => { runtime.nodes.get('FlatList').onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 400 } } }); });
    expect(shown()).toEqual([imageCopy]);
    expect(isMounted('message.imageLightboxRetryButton')).toBe(true);
  });

  it('separates a playback failure from the failed refetch that follows it', async () => {
    const resolver = vi.fn(async () => playable);
    await act(async () => { mount({ images: [video], initialUrl: video.url, onResolveRemoteMedia: resolver }); });
    failPlayback();
    expect(shown()).toEqual([unavailable]);
    resolver.mockRejectedValue(new Error('INVOKE_TIMEOUT'));
    await act(async () => press('message.imageLightboxRetryButton'));
    expect(shown()).toEqual([fetchFailed]);
    resolver.mockResolvedValue(playable);
    await act(async () => press('message.imageLightboxRetryButton'));
    expect(shown()).toEqual([]);
    expect(runtime.nodes.get('message.imageLightboxVideoPlayer').url).toBe(playable.url);
  });

  it('describes a fetched file that cannot be played without promising an action', async () => {
    const resolver = vi.fn(async () => ({ ...playable, previewable: false, mimeType: 'application/octet-stream' }));
    await act(async () => { mount({ images: [video], initialUrl: video.url, onResolveRemoteMedia: resolver }); });
    expect(shown()).toEqual([unavailable]);
  });

  it('describes a video without any source without promising a retry, an export or a type problem', async () => {
    const url = 'https://example.invalid/clip.mp4';
    const resolver = vi.fn(async () => playable);
    await act(async () => { mount({ images: [{ ...video, url,
      payload: { ...video.payload, media: { kind: 'video', url, previewable: false } } }], initialUrl: url,
      onResolveRemoteMedia: resolver }); });
    expect(shown()).toEqual([unavailable]);
    expect(isMounted('message.imageLightboxRetryButton')).toBe(false);
    expect(runtime.nodes.get('message.videoDownload').source).toBe(null);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('tells the video when its header menu opens and closes', async () => {
    const url = 'https://example.invalid/menu.mp4';
    await act(async () => { mount({ images: [{ ...video, url,
      payload: { ...video.payload, media: { kind: 'video', url, previewable: true } } }], initialUrl: url }); });
    const menuOpen = () => runtime.nodes.get('message.imageLightboxVideoPlayer').preview.menuOpen;
    expect(menuOpen()).toBe(false);
    press('preview.more');
    expect(menuOpen()).toBe(true);
    act(() => runtime.nodes.get('preview.menu').onAction('preview.fileInfo'));
    expect(menuOpen()).toBe(false);
  });

  it('keeps the retry for a direct video that fails to play', async () => {
    const url = 'https://example.invalid/direct.mp4';
    await act(async () => { mount({ images: [{ ...video, url,
      payload: { ...video.payload, media: { kind: 'video', url, previewable: true } } }], initialUrl: url }); });
    failPlayback();
    expect(shown()).toEqual([unavailable]);
    await act(async () => press('message.imageLightboxRetryButton'));
    expect(shown()).toEqual([]);
  });
});
