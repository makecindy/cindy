import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { Button } from '@/components/ui/button';
import { RecordingAudioToggle } from './RecordingAudioToggle';
import { useTranslation } from 'react-i18next';

import i18n from '@/i18n';
import { resolveScreenshotTranslationLanguage, type ScreenshotTranslationPreference } from '../../../shared/screenshotTranslation';
import { getInitialThemeVariant } from '@/hooks/useTheme';
import { themeService } from '@/themes/theme-service';
import {
  clampIntoArea,
  isRegionArrowKey,
  normalizeRegionSelection,
  rectContains,
  regionHandleAt,
  regionSelectionToImageCrop,
  sameRegion,
  snapCandidates,
  topWindowAt,
  type RegionHandle,
  type RegionPoint,
  type RegionRect,
  type RegionScreenshotAction,
  type RegionScreenshotBegin,
  type RegionScreenshotBitmap,
  type RegionScreenshotWindow,
  type RegionScreenshotHit,
  intersectRegion,
  type RegionSize,
} from '../../../shared/regionScreenshot';
import {
  annotationAt,
  annotationBounds,
  constrainShape,
  DEFAULT_ANNOTATION_COLOR,
  DEFAULT_MARKER_COLOR,
  drawAnnotations,
  previewCanvasOptions,
  isMeaningfulAnnotation,
  moveAnnotation,
  nextStepNumber,
  TEXT_LINE_HEIGHT,
  TEXT_SIZE,
  textBounds,
  textFont,
  type Annotation,
  type AnnotationSize,
  type AnnotationSource,
  type AnnotationTool,
  type ShapeAnnotation,
  type TextAnnotation,
} from './annotations';
import { bitmapToImageData, cropOpaqueImageDataToBitmap, imageDataToBitmap, profiledDesktopBitmap, type RegionScreenshotOverlayBridge } from './bridge';
import { changedEdits, dragOnDesktop, nudgeOnDesktop, outsideDisplay, readEdits, renderCrossSelection, selectionEdits, type SelectionDrag, type SharedEdits } from './crossDisplay';
import { colorHex, colorRgb, Magnifier, type PixelColor } from './Magnifier';
import { ScreenshotAiMenu, ScreenshotModeBar, ScreenshotStyleBar, ScreenshotToolbar, TOOL_SHORTCUTS, type ScreenshotMode } from './ScreenshotToolbar';
import { SCREENSHOT_INK, SCREENSHOT_OVERLAY, type ScreenshotInk } from './screenshotColors';
import { LiveCapturePanel } from './LiveCapturePanel';
import { ScrollCaptureOverlay } from './ScrollCaptureOverlay';
import { ScreenshotEditorViewport } from './ScreenshotEditorViewport';
import { isPreciseWheel, WHEEL_GESTURE_GAP_MS } from './trackpad';
import type { RegionCaptureBegin, RegionCaptureMode } from '../../../shared/regionCapture';

const MIN_SELECTION = 4;
const DRAG_THRESHOLD = 3;
const HANDLE_TOLERANCE = 6;
const GAP = 8;
const WHEEL_STEP = 60;

interface ActiveSession {
  displayBounds?: RegionRect;
  desktopBounds?: RegionRect;
  token: string;
  scaleFactor: number;
  viewport: RegionSize;
  windows: RegionScreenshotWindow[];
  lastRegion: RegionRect | null;
  frameSize: RegionSize;
  frameData: ImageData;
  preview?: HTMLImageElement;
  safeArea: RegionRect;
}

type Drag =
  | SelectionDrag
  | { kind: 'draw'; origin: RegionPoint }
  | { kind: 'move-annotation'; original: Annotation; origin: RegionPoint; moved: boolean };

interface ToolStyle {
  color: ScreenshotInk;
  size: AnnotationSize;
}

interface Editing {
  id: string | null;
  at: RegionPoint;
  color: ScreenshotInk;
  size: AnnotationSize;
  text: string;
}

const defaultStyles = (): Record<AnnotationTool, ToolStyle> => ({
  rect: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  ellipse: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  line: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  arrow: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  pen: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  marker: { color: DEFAULT_MARKER_COLOR, size: 1 },
  text: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  mosaic: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  blur: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
  step: { color: DEFAULT_ANNOTATION_COLOR, size: 1 },
});

const HANDLE_CURSORS: Record<RegionHandle, string> = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
};

const HANDLES: RegionHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const TOOL_BY_KEY = Object.fromEntries(
  Object.entries(TOOL_SHORTCUTS).map(([tool, key]) => [key.toLowerCase(), tool as AnnotationTool]),
);

const nextId = () => crypto.randomUUID();

function handlePosition(rect: RegionRect, handle: RegionHandle): RegionPoint {
  const x = handle.includes('w') ? rect.x : handle.includes('e') ? rect.x + rect.width : rect.x + rect.width / 2;
  const y = handle.includes('n') ? rect.y : handle.includes('s') ? rect.y + rect.height : rect.y + rect.height / 2;
  return { x, y };
}

export function RegionScreenshotOverlay({ bridge, imageEditor = false }: { bridge: RegionScreenshotOverlayBridge; imageEditor?: boolean }) {
  const { t } = useTranslation();
  const isMac = window.electronAPI?.platform === 'darwin';
  const modLabel = isMac ? '⌘' : 'Ctrl+';
  const rootRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLCanvasElement>(null);
  const pixelSampler = useRef<OffscreenCanvasRenderingContext2D | null>(null);
  const annotationCanvasRef = useRef<HTMLCanvasElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const [session, setSession] = useState<ActiveSession | null>(null);
  const [crossPreview, setCrossPreview] = useState<{ kind: 'preview' | 'select'; size: RegionSize; controls: boolean } | null>(null);
  const sharedEdits = useRef<SharedEdits | null>(null);
  const [crossError, setCrossError] = useState(false);
  const crossing = useRef(false);
  const [activeDisplay, setActiveDisplay] = useState(false);
  const [modeBarCenter, setModeBarCenter] = useState<number | null>(null);
  const [live, setLive] = useState<RegionCaptureBegin | null>(null);
  const [liveError, setLiveError] = useState(false);
  const [captureMode, setCaptureMode] = useState<ScreenshotMode>('image');
  const [recordingFormat, setRecordingFormat] = useState<'video' | 'gif'>('video');
  const [recordingAudio, setRecordingAudio] = useState({ system: false, microphone: false });
  const liveRef = useRef(false);
  liveRef.current = live !== null;
  const [longResult, setLongResult] = useState<{ image: RegionSize; selection: RegionRect } | null>(null);
  const longResultRef = useRef(longResult);
  longResultRef.current = longResult;
  const [selection, setSelection] = useState<RegionRect | null>(null);
  const [hover, setHover] = useState<{ candidates: RegionRect[]; level: number; defaultRect: RegionRect } | null>(null);
  const [pointer, setPointer] = useState<RegionPoint | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragPreview = useRef<{ point: RegionPoint; rect: RegionRect } | null>(null);
  const [tool, setTool] = useState<AnnotationTool | null>(null);
  const [styles, setStyles] = useState(defaultStyles);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [undoStack, setUndoStack] = useState<Annotation[][]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[][]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [aiMenuOpen, setAiMenuOpen] = useState(false);
  const [translationPreference, setTranslationPreference] = useState<ScreenshotTranslationPreference>('ui');
  const translationPreferenceRef = useRef(translationPreference);
  translationPreferenceRef.current = translationPreference;
  const [toolbarSize, setToolbarSize] = useState<RegionSize>({ width: 640, height: 38 });
  const [overToolbar, setOverToolbar] = useState(false);

  const state = useRef({
    session,
    selection,
    hover,
    pointer,
    drag,
    tool,
    styles,
    annotations,
    undoStack,
    redoStack,
    draft,
    selectedId,
    editing,
    aiMenuOpen,
    captureMode,
  });
  state.current = {
    session,
    selection,
    hover,
    pointer,
    drag,
    tool,
    styles,
    annotations,
    undoStack,
    redoStack,
    draft,
    selectedId,
    editing,
    aiMenuOpen,
    captureMode,
  };
  const busyRef = useRef(false);
  const initialCursorRef = useRef<RegionPoint | null>(null);
  const wheelRef = useRef(0);
  const wheelGestureRef = useRef({ last: 0, stepped: false });
  const elementsRef = useRef<{
    inFlight: boolean;
    pending: RegionPoint | null;
    selectAfterHit?: (point: RegionPoint, hit: RegionScreenshotHit | null) => void;
    cache: { point: RegionPoint; hit: RegionScreenshotHit } | null;
    defaults: Map<number, RegionRect[]>;
  }>({ inFlight: false, pending: null, cache: null, defaults: new Map() });

  const viewport = session?.viewport ?? { width: window.innerWidth, height: window.innerHeight };
  const safe = session?.safeArea ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const isSelected = selection !== null && (drag === null || drag.kind !== 'select');

  const resetInteraction = useCallback(() => {
    crossing.current = false;
    sharedEdits.current = null;
    setCrossPreview(null);
    setCrossError(false);
    setLive(null);
    setCaptureMode('image');
    setRecordingFormat('video');
    setRecordingAudio({ system: false, microphone: false });
    setModeBarCenter(null);
    setLongResult(null);
    longResultRef.current = null;
    liveRef.current = false;
    setLiveError(false);
    setSelection(null);
    setHover(null);
    setPointer(null);
    setDrag(null);
    setTool(null);
    setAnnotations([]);
    setUndoStack([]);
    setRedoStack([]);
    setDraft(null);
    setSelectedId(null);
    setEditing(null);
    setAiMenuOpen(false);
    setOverToolbar(false);
    busyRef.current = false;
    wheelRef.current = 0;
    elementsRef.current = { inFlight: false, pending: null, cache: null, defaults: new Map() };
  }, []);

  useEffect(() => {
    let generation = 0;
    let previewUrl: string | undefined;
    const releasePreview = () => {
      generation++;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = undefined;
    };
    const offBegin = bridge.onBegin(async (payload: RegionScreenshotBegin) => {
      releasePreview();
      const currentGeneration = generation;
      if (payload.locale && i18n.language !== payload.locale) void i18n.changeLanguage(payload.locale);
      themeService.applyTheme(getInitialThemeVariant().theme);
      resetInteraction();
      setTranslationPreference(payload.translationPreference ?? 'ui');
      setActiveDisplay(imageEditor || payload.cursor !== null);
      const frameData = bitmapToImageData(payload.frame);
      if (imageEditor) {
        setLongResult({ image: { width: payload.frame.width, height: payload.frame.height }, selection: payload.lastRegion! });
        setSelection({ x: 0, y: 0, width: payload.frame.width, height: payload.frame.height });
      }
      initialCursorRef.current = payload.cursor ?? null;
      let preview: HTMLImageElement | undefined;
      if (payload.previewProfile) {
        previewUrl = URL.createObjectURL(profiledDesktopBitmap(payload.frame, payload.previewProfile));
        preview = new Image();
        preview.src = previewUrl;
        try { await preview.decode(); } catch { preview = undefined; }
        if (generation !== currentGeneration) return;
      }
      setSession({
        token: payload.token,
        scaleFactor: payload.scaleFactor,
        viewport: payload.viewport,
        displayBounds: payload.displayBounds,
        desktopBounds: payload.desktopBounds,
        windows: payload.windows,
        lastRegion: payload.lastRegion,
        frameSize: { width: payload.frame.width, height: payload.frame.height },
        frameData,
        preview,
        safeArea: payload.safeArea ?? { x: 0, y: 0, width: payload.viewport.width, height: payload.viewport.height },
      });
    });
    const offTranslation = bridge.onTranslationLanguageChanged?.(({ token, preference }) => {
      if (state.current.session?.token !== token) return;
      translationPreferenceRef.current = preference;
      setTranslationPreference(preference);
    });
    const offLocale = bridge.onLocaleChanged?.(({ token, locale }) => {
      if (state.current.session?.token !== token) return;
      if (i18n.language !== locale) void i18n.changeLanguage(locale);
    });
    const offEnd = bridge.onEnd(() => {
      releasePreview();
      resetInteraction();
      setActiveDisplay(false);
      setSession(null);
      const canvas = frameRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    const offCrossPreview = bridge.onCrossPreview?.(preview => {
      if (state.current.session?.token !== preview.token) return;
      if ('data' in preview) {
        const previous = preview.kind === 'edits' ? sharedEdits.current : null;
        if (preview.kind === 'edits' && !previous) return;
        const update = readEdits(preview.data, preview.offset, previous);
        if (!update) {
          if (preview.kind !== 'edits') {
            resetInteraction();
            setCrossError(true);
          }
          return;
        }
        sharedEdits.current = { ...(previous ?? selectionEdits(state.current)), ...update };
        if (update.annotations) setAnnotations(update.annotations);
        if (update.undoStack) setUndoStack(update.undoStack);
        if (update.redoStack) setRedoStack(update.redoStack);
        if (update.draft !== undefined) setDraft(update.draft);
        if (update.tool !== undefined) setTool(update.tool);
        if (update.styles) setStyles(update.styles);
        if (update.selectedId !== undefined) setSelectedId(update.selectedId);
        if (preview.kind === 'edits') return;
      }
      if (preview.kind === 'single') {
        crossing.current = false;
        sharedEdits.current = null;
        setCrossPreview(null);
        setSelection(preview.rect);
        setHover(null);
        setActiveDisplay(true);
        return;
      }
      if (preview.local && !crossing.current) return;
      if (!preview.local) {
        setSelection(preview.rect);
        setHover(null);
        setCaptureMode('image');
      }
      crossing.current = true;
      setCrossPreview({ kind: preview.kind, size: preview.size, controls: preview.controls });
    });
    const offClear = bridge.onClear(() => {
      crossing.current = false;
      sharedEdits.current = null;
      setCrossPreview(null);
      setCrossError(false);
      setDrag(null);
      setHover(null);
      setSelection(null);
      setTool(null);
      setAnnotations([]);
      setUndoStack([]);
      setRedoStack([]);
      setDraft(null);
      setSelectedId(null);
      setEditing(null);
      setAiMenuOpen(false);
    });
    const onFocus = () => {
      const current = state.current.session;
      if (current) bridge.focused(current.token);
    };
    const onBlur = () => setAiMenuOpen(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    bridge.abandon();
    bridge.shellReady();
    return () => {
      releasePreview();
      offBegin();
      offEnd();
      offClear();
      offCrossPreview?.();
      offTranslation?.();
      offLocale?.();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, [bridge, resetInteraction, imageEditor]);

  useLayoutEffect(() => {
    const canvas = frameRef.current;
    if (!canvas || !session || live) return;
    canvas.width = session.frameData.width;
    canvas.height = session.frameData.height;
    canvas.getContext('2d')?.putImageData(session.frameData, 0, 0);
    if (imageEditor) bridge.painted(session.token);
  }, [session, live, longResult, bridge, imageEditor]);

  useLayoutEffect(() => {
    if (!session || crossPreview?.kind !== 'select') return;
    const next = { annotations, draft, undoStack, redoStack, selectedId, styles, tool };
    const data = changedEdits(sharedEdits.current, next);
    sharedEdits.current = next;
    if (data) void bridge.crossDisplay(session.token, { kind: 'edits', data }).catch(() => false);
  }, [session, crossPreview, annotations, draft, undoStack, redoStack, selectedId, styles, tool, bridge]);

  const annotationSource = useCallback((): AnnotationSource | null => {
    const frame = frameRef.current;
    const current = state.current.session;
    if (!frame || !current) return null;
    const rect = state.current.selection;
    if (longResultRef.current && rect) return {
      frame, ratioX: frame.width / rect.width, ratioY: frame.height / rect.height,
      offsetX: rect.x, offsetY: rect.y,
    };
    return {
      frame,
      ratioX: current.frameSize.width / current.viewport.width,
      ratioY: current.frameSize.height / current.viewport.height,
    };
  }, []);

  useEffect(() => {
    const canvas = annotationCanvasRef.current;
    if (!canvas) return;
    const dpr = imageEditor ? 1 : window.devicePixelRatio || 1;
    const width = Math.round(viewport.width * dpr);
    const height = Math.round(viewport.height * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const preview = !longResultRef.current && session?.preview;
    const ctx = canvas.getContext('2d', preview ? previewCanvasOptions : undefined);
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const source = annotationSource();
    if (!source) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const visible = annotations.filter((a) => !(editing?.id && a.id === editing.id));
    drawAnnotations(ctx, draft ? [...visible, draft] : visible, preview ? { ...source, frame: preview, profiledPreview: true } : source);
  }, [annotations, draft, editing?.id, viewport.width, viewport.height, annotationSource, session, imageEditor]);

  const commitAnnotations = useCallback((next: Annotation[]) => {
    const { annotations: previous, undoStack: stack } = state.current;
    const nextStack = [...stack, previous];
    setUndoStack(nextStack);
    setRedoStack([]);
    setAnnotations(next);
    state.current.annotations = next;
    state.current.undoStack = nextStack;
    state.current.redoStack = [];
  }, []);

  const undo = useCallback(() => {
    const { undoStack: stack, redoStack: redoList, annotations: list } = state.current;
    if (stack.length === 0) return;
    setUndoStack(stack.slice(0, -1));
    setRedoStack([...redoList, list]);
    setAnnotations(stack[stack.length - 1]);
    setSelectedId(null);
  }, []);

  const redo = useCallback(() => {
    const { undoStack: stack, redoStack: redoList, annotations: list } = state.current;
    if (redoList.length === 0) return;
    setRedoStack(redoList.slice(0, -1));
    setUndoStack([...stack, list]);
    setAnnotations(redoList[redoList.length - 1]);
    setSelectedId(null);
  }, []);

  const commitEditing = useCallback((): Annotation[] => {
    const current = state.current.editing;
    const list = state.current.annotations;
    if (!current) return list;
    setEditing(null);
    state.current.editing = null;
    const text = current.text.replace(/\s+$/, '');
    const existing = current.id ? list.find((a) => a.id === current.id) : undefined;
    let next: Annotation[] | null = null;
    if (existing && existing.kind === 'text') {
      if (!text) next = list.filter((a) => a.id !== existing.id);
      else if (text !== existing.text || current.color !== existing.color || current.size !== existing.size)
        next = list.map((a) =>
          a.id === existing.id ? { ...existing, text, color: current.color, size: current.size } : a,
        );
    } else if (text) {
      const created: TextAnnotation = {
        id: nextId(),
        kind: 'text',
        at: current.at,
        text,
        color: current.color,
        size: current.size,
      };
      next = [...list, created];
    }
    if (next) commitAnnotations(next);
    return next ?? list;
  }, [commitAnnotations]);

  const refreshHover = useCallback((point: RegionPoint) => {
    const current = state.current.session;
    if (!current) return;
    const cache = elementsRef.current.cache;
    const hit = cache && cache.point.x === point.x && cache.point.y === point.y ? cache.hit : null;
    const rectangularWindow = topWindowAt(current.windows, point);
    const pendingHit = !hit && cache && rectangularWindow
      && cache.hit.window?.id !== rectangularWindow.id
      && topWindowAt(current.windows, cache.point)?.id === rectangularWindow.id
      && (!cache.hit.window || rectContains(cache.hit.window.rect, point)) ? cache.hit : null;
    const window = hit ? hit.window : pendingHit ? pendingHit.window : rectangularWindow;
    const snapshot = current.windows.find((candidate) => candidate.id === window?.id);
    const remembered = window && elementsRef.current.defaults.get(window.id)?.find((rect) => rectContains(rect, point));
    const native = snapshot?.snapRects?.find((rect) => rectContains(rect, point));
    const preferred = native && window && !sameRegion(native, window.rect) ? native
      : remembered ?? hit?.preferredRect
        ?? (snapshot?.snapRects ? window?.rect : undefined);
    const elements = [...(hit?.rects ?? []), ...(snapshot?.snapRects ?? []), ...(preferred ? [preferred] : [])]
      .sort((a, b) => a.width * a.height - b.width * b.height);
    const candidates = snapCandidates(point, window, elements, current.viewport);
    const clipped = preferred && intersectRegion(preferred, current.viewport);
    const defaultLevel = clipped ? Math.max(0, candidates.findIndex((rect) => sameRegion(rect, clipped))) : 0;
    const defaultRect = candidates[defaultLevel];
    setHover((previous) => {
      const selected = previous && sameRegion(previous.defaultRect, defaultRect)
        ? candidates.findIndex((rect) => sameRegion(rect, previous.candidates[previous.level])) : -1;
      const level = selected >= 0 ? selected : defaultLevel;
      const keep = previous && previous.level === level && previous.candidates.length === candidates.length
        && previous.candidates.every((rect, index) => sameRegion(rect, candidates[index]));
      return keep && sameRegion(previous.defaultRect, defaultRect) ? previous : { candidates, level, defaultRect };
    });
  }, []);

  const requestElements = useCallback(
    (point: RegionPoint) => {
      const current = state.current.session;
      if (!current) return;
      const window = topWindowAt(current.windows, point);
      if (!window) return;
      const tracker = elementsRef.current;
      if (tracker.inFlight) {
        tracker.pending = point;
        return;
      }
      tracker.inFlight = true;
      void bridge
        .elementsAt(current.token, window.id, point.x, point.y)
        .catch(() => null)
        .then((hit) => {
          if (state.current.session?.token !== current.token || elementsRef.current !== tracker) return;
          tracker.selectAfterHit?.(point, hit);
          if (!hit) return;
          const latest = state.current.pointer;
          if (latest && latest.x === point.x && latest.y === point.y && !state.current.selection && !state.current.drag) {
            if (hit.window && hit.preferredRect && !sameRegion(hit.preferredRect, hit.window.rect)) {
              const regions = tracker.defaults.get(hit.window.id) ?? [];
              if (regions.length < 256 && !regions.some((rect) => sameRegion(rect, hit.preferredRect!))) {
                tracker.defaults.set(hit.window.id, [...regions, hit.preferredRect]
                  .sort((a, b) => a.width * a.height - b.width * b.height));
              }
            }
            tracker.cache = { point, hit };
            refreshHover(latest);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          tracker.inFlight = false;
          const pending = tracker.pending;
          tracker.pending = null;
          if (pending && elementsRef.current === tracker && state.current.session?.token === current.token && !state.current.selection) {
            requestElements(pending);
          }
        });
    },
    [bridge, refreshHover],
  );

  useLayoutEffect(() => {
    const cursor = initialCursorRef.current;
    if (!session || !cursor) return;
    initialCursorRef.current = null;
    setPointer(cursor);
    state.current.pointer = cursor;
    refreshHover(cursor);
    requestElements(cursor);
  }, [session, refreshHover, requestElements]);

  useLayoutEffect(() => {
    if (!session || imageEditor) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        bridge.painted(session.token);
        if (document.hasFocus()) bridge.focused(session.token);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [session, bridge, imageEditor]);

  const runAction = useCallback(
    async (action: RegionScreenshotAction) => {
      const current = state.current.session;
      const rect = state.current.selection;
      const frame = frameRef.current;
      if (!current || !rect || !frame || busyRef.current) return;
      const list = commitEditing();
      const long = longResultRef.current;
      const translation = action === 'translate'
        ? { translationLanguage: resolveScreenshotTranslationLanguage(translationPreferenceRef.current, i18n.resolvedLanguage || i18n.language) }
        : {};
      if (!long && outsideDisplay(rect, current.viewport)) {
        busyRef.current = true;
        setAiMenuOpen(false);
        try {
          const tiles = await bridge.crossDisplay(current.token, { kind: 'frame' });
          if (!tiles || typeof tiles === 'boolean') throw new Error('Missing screenshot tiles');
          const image = await renderCrossSelection(tiles, rect, list);
          if (state.current.session?.token !== current.token) return;
          if (!await bridge.exportImage(current.token, { action, selection: rect, image, ...translation })) {
            throw new Error('Screenshot export failed');
          }
        } catch {
          if (state.current.session?.token === current.token) {
            busyRef.current = false;
            setCrossError(true);
          }
        }
        return;
      }
      const selected = long?.selection ?? normalizeRegionSelection(rect, current.viewport, current.scaleFactor);
      if (!selected) return;
      const mapped = long ? { crop: { x: 0, y: 0, width: long.image.width, height: long.image.height }, output: { width: long.image.width, height: long.image.height } } : regionSelectionToImageCrop(
        selected,
        current.viewport,
        current.frameSize,
        current.scaleFactor,
      );
      const source = annotationSource();
      if (!mapped || !source) return;
      const { crop, output } = mapped;
      const profiledFrame = long ? undefined : current.preview;
      let image = !profiledFrame && list.length === 0 && crop.width === output.width && crop.height === output.height
        ? cropOpaqueImageDataToBitmap(current.frameData, crop)
        : null;
      if (!image) {
        const canvas = document.createElement('canvas');
        canvas.width = output.width;
        canvas.height = output.height;
        const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
        if (!ctx) return;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        const exportFrame = profiledFrame ?? frame;
        ctx.drawImage(exportFrame, crop.x, crop.y, crop.width, crop.height, 0, 0, output.width, output.height);
        const sx = output.width / rect.width;
        const sy = output.height / rect.height;
        ctx.setTransform(sx, 0, 0, sy, -rect.x * sx, -rect.y * sy);
        drawAnnotations(ctx, list, { ...source, frame: exportFrame });
        image = imageDataToBitmap(ctx.getImageData(0, 0, output.width, output.height));
      }
      busyRef.current = true;
      setAiMenuOpen(false);
      const ok = await bridge
        .exportImage(current.token, { action, selection: selected, image, ...translation })
        .catch(() => false);
      if (!ok) busyRef.current = false;
    },
    [annotationSource, bridge, commitEditing],
  );

  const cancel = useCallback(() => {
    const current = state.current.session;
    if (current) bridge.cancel(current.token);
  }, [bridge]);

  const selectRegion = useCallback(
    (rect: RegionRect) => {
      const current = state.current.session;
      if (!current) return;
      const normalized = normalizeRegionSelection(rect, current.viewport, current.scaleFactor);
      if (!normalized) return;
      bridge.selectionStarted(current.token);
      setSelection(normalized);
      setHover(null);
    },
    [bridge],
  );

  const colorAt = useCallback((point: RegionPoint | null): PixelColor | null => {
    const current = state.current.session;
    if (!current || !point) return null;
    const { frameData, frameSize, viewport: size } = current;
    const rect = longResultRef.current ? state.current.selection : null;
    if (rect && !rectContains(rect, point)) return null;
    const x = Math.min(frameSize.width - 1, Math.max(0, Math.floor(((point.x - (rect?.x ?? 0)) * frameSize.width) / (rect?.width ?? size.width))));
    const y = Math.min(frameSize.height - 1, Math.max(0, Math.floor(((point.y - (rect?.y ?? 0)) * frameSize.height) / (rect?.height ?? size.height))));
    if (current.preview && !longResultRef.current) {
      const ctx = pixelSampler.current ??= new OffscreenCanvas(1, 1).getContext('2d', {
        colorSpace: 'srgb', willReadFrequently: true,
      });
      if (!ctx) return null;
      ctx.drawImage(current.preview, x, y, 1, 1, 0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b };
    }
    const index = (y * frameSize.width + x) * 4;
    return { r: frameData.data[index], g: frameData.data[index + 1], b: frameData.data[index + 2] };
  }, []);

  const localPoint = (event: { clientX: number; clientY: number }): RegionPoint => {
    const bounds = imageEditor ? rootRef.current?.getBoundingClientRect() : null;
    return {
      x: Math.min(viewport.width, Math.max(0, bounds ? (event.clientX - bounds.left) * viewport.width / bounds.width : event.clientX)),
      y: Math.min(viewport.height, Math.max(0, bounds ? (event.clientY - bounds.top) * viewport.height / bounds.height : event.clientY)),
    };
  };

  const startEditing = (at: RegionPoint, existing: TextAnnotation | null) => {
    const style = state.current.styles.text;
    setSelectedId(null);
    setEditing(
      existing
        ? { id: existing.id, at: existing.at, color: existing.color, size: existing.size, text: existing.text }
        : { id: null, at, color: style.color, size: style.size, text: '' },
    );
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const s = state.current;
    if (!s.session || busyRef.current) return;
    if (event.button !== 0) return;
    elementsRef.current.selectAfterHit = undefined;
    setCrossError(false);
    const point = localPoint(event);
    if (s.aiMenuOpen) {
      setAiMenuOpen(false);
      return;
    }
    if (s.editing) {
      commitEditing();
      return;
    }
    rootRef.current?.setPointerCapture(event.pointerId);
    const rect = s.selection;
    dragPreview.current = rect && { point: dragPoint(event), rect };
    if (!rect) {
      setDrag({ kind: 'select', anchor: point, moved: false });
      return;
    }
    const handle = regionHandleAt(rect, point, HANDLE_TOLERANCE);
    if (handle && !longResultRef.current) {
      setDrag({ kind: 'resize', start: rect, handle });
      return;
    }
    const insideSelection = rectContains(rect, point);
    if (!insideSelection) return;
    const hit = annotationAt(s.annotations, point);
    if (s.tool === 'text') {
      startEditing(point, hit && hit.kind === 'text' ? hit : null);
      return;
    }
    if (hit && s.tool !== 'pen' && s.tool !== 'marker') {
      setSelectedId(hit.id);
      setDrag({ kind: 'move-annotation', original: hit, origin: point, moved: false });
      return;
    }
    setSelectedId(null);
    if (s.tool === 'step') {
      const style = s.styles.step;
      commitAnnotations([
        ...s.annotations,
        { id: nextId(), kind: 'step', at: point, number: nextStepNumber(s.annotations), ...style },
      ]);
      return;
    }
    if (s.tool) {
      const style = s.styles[s.tool];
      const created: Annotation =
        s.tool === 'pen' || s.tool === 'marker'
          ? { id: nextId(), kind: s.tool, points: [point], ...style }
          : { id: nextId(), kind: s.tool as ShapeAnnotation['kind'], from: point, to: point, ...style };
      setDraft(created);
      setDrag({ kind: 'draw', origin: point });
      return;
    }
    if (!longResultRef.current) setDrag({ kind: 'move', start: rect, origin: point });
  };

  const resetCrossDrag = useCallback(() => {
    const current = state.current.session;
    if (!crossing.current || !current) return;
    crossing.current = false;
    sharedEdits.current = null;
    setCrossPreview(null);
    void bridge.crossDisplay(current.token, { kind: 'clear' }).catch(() => false);
  }, [bridge]);

  const updateSelection = useCallback((rect: RegionRect, preview: boolean) => {
    const current = state.current.session;
    if (!current) return;
    if (current.displayBounds && outsideDisplay(rect, current.viewport)) {
      crossing.current = true;
      setSelection(rect);
      const edits = preview ? null : selectionEdits(state.current);
      if (edits) sharedEdits.current = edits;
      void bridge.crossDisplay(current.token, edits
        ? { kind: 'select', rect, data: changedEdits(null, edits)! }
        : { kind: 'preview', rect })
        .catch(() => false).then(ok => {
          if (ok || preview || state.current.session?.token !== current.token || !crossing.current) return;
          resetCrossDrag();
          setSelection(normalizeRegionSelection(rect, current.viewport, current.scaleFactor));
        });
    } else {
      resetCrossDrag();
      setSelection(preview ? rect : normalizeRegionSelection(rect, current.viewport, current.scaleFactor));
    }
  }, [bridge, resetCrossDrag]);

  const dragPoint = (event: ReactPointerEvent) => {
    const { session, captureMode } = state.current;
    const bounds = session?.displayBounds;
    if (!bounds || captureMode !== 'image') return localPoint(event);
    return event.screenX === 0 && event.screenY === 0
      ? { x: event.clientX, y: event.clientY }
      : { x: event.screenX - bounds.x, y: event.screenY - bounds.y };
  };

  const dragRect = (current: SelectionDrag, point: RegionPoint, square: boolean) => {
    const { session, captureMode } = state.current;
    const bounds = captureMode === 'image' && session?.desktopBounds;
    const local = { ...viewport, x: 0, y: 0 };
    const useDesktop = bounds && (current.kind === 'move' || !rectContains(local, point) ||
      (current.kind !== 'select' && outsideDisplay(current.start, viewport)));
    return dragOnDesktop(current, point, useDesktop ? bounds : local, square);
  };

  const previewDrag = (current: SelectionDrag, point: RegionPoint, square: boolean) => {
    const rect = dragRect(current, point, square);
    dragPreview.current = { point, rect };
    updateSelection(rect, true);
  };

  const releasedRect = (current: SelectionDrag, point: RegionPoint, square: boolean) => {
    const preview = dragPreview.current;
    return preview && preview.point.x === point.x && preview.point.y === point.y
      ? preview.rect
      : dragRect(current, point, square);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const s = state.current;
    if (!s.session) return;
    const point = s.drag ? dragPoint(event) : localPoint(event);
    setPointer(point);
    state.current.pointer = point;
    const current = s.drag;
    if (!current) {
      if (!s.selection && !elementsRef.current.selectAfterHit) {
        refreshHover(point);
        requestElements(point);
      }
      return;
    }
    switch (current.kind) {
      case 'select': {
        const moved = current.moved || Math.hypot(point.x - current.anchor.x, point.y - current.anchor.y) > DRAG_THRESHOLD;
        if (!moved) return;
        if (!current.moved) {
          bridge.selectionStarted(s.session.token);
          setDrag({ ...current, moved: true });
        }
        previewDrag(current, point, event.shiftKey);
        return;
      }
      case 'move':
      case 'resize':
        previewDrag(current, point, event.shiftKey);
        return;
      case 'draw': {
        const active = s.draft;
        if (!active) return;
        if ('points' in active) {
          const last = active.points[active.points.length - 1];
          if (Math.hypot(point.x - last.x, point.y - last.y) < 1.5) return;
          setDraft({ ...active, points: [...active.points, point] });
        } else if ('from' in active) {
          const to = event.shiftKey ? constrainShape(active.kind, active.from, point) : point;
          setDraft({ ...active, to });
        }
        return;
      }
      case 'move-annotation': {
        const dx = point.x - current.origin.x;
        const dy = point.y - current.origin.y;
        if (!current.moved && Math.hypot(dx, dy) < 2) return;
        if (!current.moved) setDrag({ ...current, moved: true });
        const moved = moveAnnotation(current.original, dx, dy);
        setAnnotations((list) => list.map((a) => (a.id === moved.id ? moved : a)));
        return;
      }
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const s = state.current;
    const current = s.drag;
    if (rootRef.current?.hasPointerCapture(event.pointerId)) {
      rootRef.current.releasePointerCapture(event.pointerId);
    }
    if (!current || !s.session) return;
    s.drag = null;
    setDrag(null);
    switch (current.kind) {
      case 'select': {
        const point = dragPoint(event);
        if (!current.moved && Math.hypot(point.x - current.anchor.x, point.y - current.anchor.y) <= DRAG_THRESHOLD) {
          const target = s.hover?.candidates[s.hover.level];
          if (target) selectRegion(target);
          return;
        }
        if (!current.moved) bridge.selectionStarted(s.session.token);
        const rect = releasedRect(current, point, event.shiftKey);
        if (rect.width < MIN_SELECTION || rect.height < MIN_SELECTION) {
          resetCrossDrag();
          setSelection(null);
          refreshHover(localPoint(event));
          return;
        }
        updateSelection(rect, false);
        return;
      }
      case 'move':
      case 'resize': {
        const rect = releasedRect(current, dragPoint(event), event.shiftKey);
        updateSelection(rect.width >= 1 && rect.height >= 1 ? rect : current.start, false);
        return;
      }
      case 'draw': {
        const active = s.draft;
        setDraft(null);
        if (active && isMeaningfulAnnotation(active)) commitAnnotations([...s.annotations, active]);
        return;
      }
      case 'move-annotation': {
        if (!current.moved) return;
        const before = s.annotations.map((a) => (a.id === current.original.id ? current.original : a));
        setUndoStack([...s.undoStack, before]);
        setRedoStack([]);
        return;
      }
    }
  };

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const s = state.current;
    if (!s.session || s.selection || s.drag) return;
    const gesture = wheelGestureRef.current;
    const precise = isPreciseWheel(event.nativeEvent);
    if (precise) {
      if (event.timeStamp - gesture.last > WHEEL_GESTURE_GAP_MS) {
        gesture.stepped = false;
        wheelRef.current = 0;
      }
      gesture.last = event.timeStamp;
      if (gesture.stepped) return;
    }
    wheelRef.current += event.deltaY;
    if (Math.abs(wheelRef.current) < WHEEL_STEP) return;
    const step = wheelRef.current < 0 ? 1 : -1;
    wheelRef.current = 0;
    if (precise) gesture.stepped = true;
    setHover((previous) =>
      previous
        ? {
            ...previous,
            level: Math.max(0, Math.min(previous.candidates.length - 1, previous.level + step)),
          }
        : previous,
    );
  };

  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const s = state.current;
    if (!s.selection || s.editing || s.captureMode !== 'image') return;
    const point = localPoint(event);
    const hit = annotationAt(s.annotations, point);
    if (hit?.kind === 'text') {
      startEditing(point, hit);
      return;
    }
    if (!s.tool && rectContains(s.selection, point)) void runAction('copy');
  };

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const s = state.current;
    if (!s.session) {
      bridge.abandon();
      return;
    }
    if (s.editing) {
      setEditing(null);
      return;
    }
    if (s.aiMenuOpen) {
      setAiMenuOpen(false);
      return;
    }
    if (s.selection && !longResultRef.current) {
      resetCrossDrag();
      setSelection(null);
      setTool(null);
      setAnnotations([]);
      setUndoStack([]);
      setRedoStack([]);
      setSelectedId(null);
      refreshHover(localPoint(event));
      return;
    }
    if (!imageEditor) cancel();
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (liveRef.current) return;
      const s = state.current;
      if (!s.session && event.key === 'Escape') {
        bridge.abandon();
        return;
      }
      if (!s.session || busyRef.current) return;
      const mod = isMac ? event.metaKey : event.ctrlKey;
      const key = event.key;
      if (s.editing) {
        if (key === 'Escape' || (key === 'Enter' && mod)) {
          event.preventDefault();
          commitEditing();
        }
        return;
      }
      if (key === 'Escape') {
        event.preventDefault();
        if (s.aiMenuOpen) setAiMenuOpen(false);
        else cancel();
        return;
      }
      if (crossing.current && s.drag) return;
      const rect = s.selection;
      if (!rect) {
        if (key === ' ' && !s.drag && !(event.target instanceof HTMLElement && event.target.closest('button, input, select, textarea'))) {
          event.preventDefault();
          const screenRect = { x: 0, y: 0, ...s.session.viewport };
          const point = s.pointer;
          const tracker = elementsRef.current;
          if (tracker.selectAfterHit) return;
          const cache = tracker.cache;
          if (!point || !topWindowAt(s.session.windows, point)) {
            selectRegion(screenRect);
          } else if (!tracker.inFlight && cache?.point.x === point.x && cache.point.y === point.y) {
            selectRegion(cache.hit.window?.rect ?? screenRect);
          } else {
            tracker.selectAfterHit = (queried, hit) => {
              if (queried.x !== point.x || queried.y !== point.y) return;
              tracker.selectAfterHit = undefined;
              const latest = state.current;
              if (!latest.drag && !latest.selection) {
                selectRegion(hit?.window?.rect ?? screenRect);
              }
            };
            if (!tracker.inFlight) requestElements(point);
          }
        } else if (key.toLowerCase() === 'r' && !mod && s.session.lastRegion) {
          event.preventDefault();
          selectRegion(s.session.lastRegion);
        } else if (key.toLowerCase() === 'c' && !mod) {
          const color = colorAt(s.pointer);
          if (color) bridge.copyText(s.session.token, event.shiftKey ? colorRgb(color) : colorHex(color));
        } else if (key === 'Enter') {
          const target = s.hover?.candidates[s.hover.level];
          if (target) selectRegion(target);
        }
        return;
      }
      if (mod && key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key.toLowerCase() === 'y') {
        event.preventDefault();
        redo();
        return;
      }
      if (s.captureMode !== 'image' && !isRegionArrowKey(key)) return;
      if (key === 'Enter' || (mod && key.toLowerCase() === 'c')) {
        event.preventDefault();
        void runAction('copy');
        return;
      }
      if (mod && key.toLowerCase() === 's') {
        event.preventDefault();
        void runAction('save');
        return;
      }
      if (mod && key.toLowerCase() === 't') {
        event.preventDefault();
        void runAction('pin');
        return;
      }
      if ((key === 'Delete' || key === 'Backspace') && s.selectedId) {
        event.preventDefault();
        commitAnnotations(s.annotations.filter((a) => a.id !== s.selectedId));
        setSelectedId(null);
        return;
      }
      if (isRegionArrowKey(key)) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1 / s.session.scaleFactor;
        const selectedAnnotation = s.selectedId
          ? s.annotations.find((a) => a.id === s.selectedId)
          : undefined;
        if (selectedAnnotation) {
          const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
          const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
          const moved = moveAnnotation(selectedAnnotation, dx, dy);
          commitAnnotations(s.annotations.map((a) => (a.id === moved.id ? moved : a)));
          return;
        }
        if (!longResultRef.current) {
          const area = s.captureMode === 'image' && s.session.desktopBounds || { ...s.session.viewport, x: 0, y: 0 };
          updateSelection(nudgeOnDesktop(rect, key, step, area, event.altKey), false);
        }
        return;
      }
      if (!mod && !event.altKey && key.length === 1) {
        const next = TOOL_BY_KEY[key.toLowerCase()];
        if (next) {
          event.preventDefault();
          setTool((currentTool) => (currentTool === next ? null : next));
          setSelectedId(null);
          return;
        }
        if (key.toLowerCase() === 'c') {
          const color = colorAt(s.pointer);
          if (color) bridge.copyText(s.session.token, event.shiftKey ? colorRgb(color) : colorHex(color));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bridge, cancel, colorAt, commitAnnotations, commitEditing, isMac, redo, requestElements, runAction, selectRegion, undo, updateSelection]);

  useEffect(() => {
    if (editing) textAreaRef.current?.focus();
  }, [editing?.id, editing?.at.x, editing?.at.y]);

  useLayoutEffect(() => {
    const element = toolbarRef.current;
    if (!element) return;
    const { offsetWidth: width, offsetHeight: height } = element;
    if (width !== toolbarSize.width || height !== toolbarSize.height) setToolbarSize({ width, height });
  });

  const translationProps = {
    translationPreference,
    onTranslationPreferenceChange: async (value: ScreenshotTranslationPreference) => {
      const token = state.current.session?.token;
      if (!token || !await bridge.setTranslationLanguage(token, value)) throw new Error('Translation preference not saved');
      if (state.current.session?.token === token) setTranslationPreference(value);
    },
  };

  const selectedAnnotation = selectedId ? annotations.find((a) => a.id === selectedId) ?? null : null;
  const styleTool: AnnotationTool | null = editing
    ? 'text'
    : selectedAnnotation
      ? selectedAnnotation.kind
      : tool;
  const activeStyle: ToolStyle | null = editing
    ? { color: editing.color, size: editing.size }
    : selectedAnnotation
      ? { color: selectedAnnotation.color, size: selectedAnnotation.size }
      : tool
        ? styles[tool]
        : null;

  const applyStyle = (patch: Partial<ToolStyle>) => {
    if (!styleTool) return;
    setStyles((previous) => ({ ...previous, [styleTool]: { ...previous[styleTool], ...patch } }));
    if (editing) {
      setEditing({ ...editing, ...patch });
      return;
    }
    if (selectedAnnotation) {
      commitAnnotations(
        annotations.map((a) => (a.id === selectedAnnotation.id ? ({ ...a, ...patch } as Annotation) : a)),
      );
    }
  };

  const offDisplay = session?.displayBounds && selection && !intersectRegion(selection, viewport);
  const highlight = offDisplay ? null : selection ?? hover?.candidates[hover.level] ?? null;
  const scale = session?.scaleFactor ?? 1;
  const dragging = crossPreview?.kind === 'preview' || (drag !== null && drag.kind !== 'move-annotation' && drag.kind !== 'draw');
  const showControls = crossPreview ? crossPreview.kind === 'select' && crossPreview.controls : activeDisplay;

  let cursor = 'crosshair';
  if (pointer && selection && !drag) {
    const handle = longResult ? null : regionHandleAt(selection, pointer, HANDLE_TOLERANCE);
    if (handle) cursor = HANDLE_CURSORS[handle];
    else if (rectContains(selection, pointer)) {
      if (tool === 'text') cursor = 'text';
      else if (annotationAt(annotations, pointer)) cursor = 'move';
      else cursor = tool ? 'crosshair' : longResult ? 'default' : 'move';
    } else cursor = 'default';
  } else if (drag?.kind === 'resize') cursor = HANDLE_CURSORS[drag.handle];
  else if (drag?.kind === 'move' || drag?.kind === 'move-annotation') cursor = 'move';

  const showMagnifier =
    !!session && !crossPreview && !longResult && !!pointer && !overToolbar && !editing && (!selection || dragging) && drag?.kind !== 'move';

  let toolbarStyle: CSSProperties | null = null;

  if (isSelected && selection && !dragging) {
    const bottom = selection.y + selection.height;
    const safeBottom = safe.y + safe.height;
    const extra = styleTool ? toolbarSize.height + GAP : 0;
    const below = bottom + GAP + toolbarSize.height + extra <= safeBottom;
    const above = selection.y - GAP - toolbarSize.height - extra >= safe.y;
    const top = below
      ? bottom + GAP
      : above
        ? selection.y - GAP - toolbarSize.height
        : Math.min(bottom, safeBottom) - GAP - toolbarSize.height;
    const position = clampIntoArea({ x: selection.x + selection.width - toolbarSize.width, y: top }, toolbarSize, safe);
    toolbarStyle = { left: position.x, top: position.y };
  }

  const outputSize = crossPreview?.size ?? longResult?.image;
  const sizeLabel = outputSize ? `${outputSize.width} × ${outputSize.height}` : highlight
    ? `${Math.round(highlight.width * scale)} × ${Math.round(highlight.height * scale)}`
    : null;
  const sizeLabelTop = highlight
    ? highlight.y - 28 >= safe.y ? highlight.y - 28 : Math.max(highlight.y, safe.y) + 6
    : 0;

  const editingBounds = editing
    ? textBounds({ id: '', kind: 'text', at: editing.at, text: editing.text || ' ', color: editing.color, size: editing.size })
    : null;

  async function startLive(mode: RegionCaptureMode) {
    if (!session || !selection || busyRef.current) return;
    busyRef.current = true;
    setLiveError(false);
    try {
      const begin = await bridge.startLive(session.token, mode, selection);
      if (state.current.session?.token !== session.token) return;
      if (begin) setLive(begin);
      else setLiveError(true);
    } catch { setLiveError(true); }
    finally { busyRef.current = false; }
  }

  async function finishScroll(image: RegionScreenshotBitmap) {
    if (!session || !live) return;
    if (!await bridge.restoreEditor(session.token, image)) throw new Error('Screenshot editor unavailable');
  }

  if (live && session) return live.mode === 'scroll'
    ? <ScrollCaptureOverlay begin={live} token={session.token} bridge={bridge} onEdit={finishScroll} />
    : <LiveCapturePanel begin={live} token={session.token} bridge={bridge} audioOptions={recordingAudio} />;

  const toolbar = (imageEditor || toolbarStyle) && (imageEditor || showControls) && (
        <div
          className={imageEditor ? "flex flex-col items-start gap-2" : "absolute flex flex-col items-end gap-2"}
          style={imageEditor ? undefined : toolbarStyle ?? undefined}
          onPointerEnter={() => setOverToolbar(true)}
          onPointerLeave={() => setOverToolbar(false)}
        >
          {captureMode === 'image' ? <ScreenshotToolbar
            ref={toolbarRef}
            tool={tool}
            canUndo={undoStack.length > 0}
            canRedo={redoStack.length > 0}
            shortcutMod={modLabel}
            onTool={(next) => {
              commitEditing();
              setSelectedId(null);
              setTool((current) => (current === next ? null : next));
            }}
            onUndo={undo}
            onRedo={redo}
            onAction={(action) => void runAction(action)}
            onCancel={cancel}
          /> : captureMode === 'video' ? <div ref={toolbarRef} className="pointer-events-auto flex w-[360px] max-w-screen flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-12 text-[var(--text-primary)]" onPointerDown={(event) => event.stopPropagation()}>
            <div role="group" aria-label={t('regionScreenshot.live.format')} className="flex items-center gap-1">
              <span className="mr-auto text-[var(--text-secondary)]">{t('regionScreenshot.live.format')}</span>
              {(['video', 'gif'] as const).map((format) => <Button key={format} size="xs" variant="secondary" tone={recordingFormat === format ? 'default' : 'quiet'} aria-pressed={recordingFormat === format} onClick={() => setRecordingFormat(format)}>{format === 'gif' ? 'GIF' : t('regionScreenshot.live.videoFormat')}</Button>)}
            </div>
            {recordingFormat === 'video' && <div className="flex flex-wrap items-center gap-2">
              <RecordingAudioToggle source="system" enabled={recordingAudio.system} onChange={system => setRecordingAudio(value => ({ ...value, system }))} />
              <RecordingAudioToggle source="microphone" enabled={recordingAudio.microphone} onChange={microphone => setRecordingAudio(value => ({ ...value, microphone }))} />
            </div>}
            <p className="text-[var(--text-secondary)]">{t('regionScreenshot.live.prepareHint')}</p>
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="secondary" tone="quiet" onClick={cancel}>{t('regionScreenshot.cancel')}</Button>
              <Button size="xs" variant="cta" onClick={() => void startLive(recordingFormat)}>{t('regionScreenshot.live.start')}</Button>
            </div>
          </div> : <div ref={toolbarRef} className="pointer-events-auto flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1" onPointerDown={(event) => event.stopPropagation()}>
            <Button size="xs" variant="cta" onClick={() => void startLive(captureMode)}>{t(captureMode === 'scroll' ? 'regionScreenshot.live.startScroll' : 'regionScreenshot.live.start')}</Button>
            <Button size="xs" variant="secondary" tone="quiet" onClick={cancel}>{t('regionScreenshot.cancel')}</Button>
          </div>}
          {crossError && <p role="alert" className="mt-1 rounded-xl bg-[var(--surface-elevated)] p-2 text-12 text-[var(--text-primary)]">{t('regionScreenshot.captureFailed')}</p>}
          {liveError && <p role="alert" className="mt-1 rounded-xl bg-[var(--surface-elevated)] p-2 text-12 text-[var(--text-primary)]">{t('regionScreenshot.live.noRoom')}</p>}
          {captureMode === 'image' && styleTool && activeStyle && (
            <ScreenshotStyleBar
              tool={styleTool}
              color={activeStyle.color}
              size={activeStyle.size}
              onColor={(color) => applyStyle({ color })}
              onSize={(size) => applyStyle({ size })}
            />
          )}
        </div>
      );

  const canvasContent = (
    <div
      ref={rootRef}
      className={imageEditor ? "relative h-full w-full select-none overflow-hidden" : "fixed inset-0 select-none overflow-hidden"}
      style={{ cursor, background: session && !imageEditor ? SCREENSHOT_OVERLAY.backdrop : undefined }}
      onPointerEnter={() => {
        if (!state.current.session) return;
        setActiveDisplay(true);
        if (!imageEditor) window.focus();
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onLostPointerCapture={() => {
        const interrupted = state.current.drag;
        if (!interrupted || busyRef.current) return;
        if (interrupted.kind === 'move' || interrupted.kind === 'resize') {
          setDrag(null);
          updateSelection(interrupted.start, false);
        } else if (interrupted.kind === 'select') {
          resetCrossDrag();
          setDrag(null);
          setSelection(null);
        }
      }}
      onPointerLeave={() => {
        if (!imageEditor) setActiveDisplay(false);
        setAiMenuOpen(false);
        setPointer(null);
        if (!state.current.selection && !state.current.drag) setHover(null);
      }}
      onWheel={onWheel}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
    >
      <canvas ref={frameRef} className={longResult ? 'absolute block' : 'absolute inset-0 block h-full w-full'} style={longResult && selection ? { left: selection.x, top: selection.y, width: selection.width, height: selection.height } : undefined} />
      {session?.preview && !longResult && <img alt="" draggable={false} src={session.preview.src}
        className="pointer-events-none absolute inset-0 block h-full w-full" />}
      <canvas key={session?.preview && !longResult ? 'profiled' : 'raw'} ref={annotationCanvasRef} className="pointer-events-none absolute inset-0 block h-full w-full" />
      {session && !imageEditor &&
        (highlight ? (
          <div
            className="pointer-events-none absolute"
            style={{
              left: highlight.x,
              top: highlight.y,
              width: highlight.width,
              height: highlight.height,
              outline: `${selection || crossPreview ? 1 : 2}px solid ${SCREENSHOT_OVERLAY.edge}`,
              boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}, 0 0 0 100000px ${SCREENSHOT_OVERLAY.shade}`,
            }}
          />
        ) : (
          <div className="pointer-events-none absolute inset-0" style={{ background: SCREENSHOT_OVERLAY.shade }} />
        ))}
      {session && !longResult && isSelected && selection && !offDisplay && !dragging &&
        HANDLES.map((handle) => {
          const p = handlePosition(selection, handle);
          return (
            <span
              key={handle}
              className="pointer-events-none absolute h-2 w-2 rounded-full"
              style={{
                left: p.x - 4,
                top: p.y - 4,
                background: SCREENSHOT_OVERLAY.edge,
                boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}`,
              }}
            />
          );
        })}
      {selectedAnnotation && (() => {
        const b = annotationBounds(selectedAnnotation);
        return (
          <div
            className="pointer-events-none absolute"
            style={{
              left: b.x - 4,
              top: b.y - 4,
              width: b.width + 8,
              height: b.height + 8,
              outline: `1px dashed ${SCREENSHOT_OVERLAY.edge}`,
              boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}`,
            }}
          />
        );
      })()}
      {session && !imageEditor && sizeLabel && highlight && (
        <div
          className="pointer-events-none absolute rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-12 tabular-nums text-[var(--text-primary)]"
          style={{ left: Math.max(safe.x, Math.min(highlight.x, safe.x + safe.width - 120)), top: sizeLabelTop }}
        >
          {sizeLabel}
        </div>
      )}
      {session && activeDisplay && !crossPreview && !selection && !drag && (
        <div style={{ left: safe.x + safe.width / 2, top: safe.y + 64 }} className="pointer-events-none absolute -translate-x-1/2 whitespace-nowrap rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-1.5 text-12 text-[var(--text-secondary)]">
          {session.lastRegion ? t('regionScreenshot.hintWithLast') : t('regionScreenshot.hint')}
        </div>
      )}
      {editing && editingBounds && (
        <textarea
          ref={textAreaRef}
          value={editing.text}
          spellCheck={false}
          onChange={(event) => setEditing({ ...editing, text: event.target.value })}
          onBlur={() => { if (crossing.current && !document.hasFocus()) commitEditing(); }}
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
          className="absolute resize-none overflow-hidden border-0 bg-transparent p-0 outline-none"
          style={{
            left: editing.at.x,
            top: editing.at.y,
            width: Math.max(24, editingBounds.width + TEXT_SIZE[editing.size]),
            height: editingBounds.height,
            font: textFont(editing.size),
            lineHeight: TEXT_LINE_HEIGHT,
            color: SCREENSHOT_INK[editing.color],
            caretColor: SCREENSHOT_INK[editing.color],
            outline: `1px dashed ${SCREENSHOT_OVERLAY.edge}`,
            outlineOffset: 3,
          }}
        />
      )}
      {session && !imageEditor && showControls && <div className="absolute z-page-float w-max -translate-x-1/2" style={{ left: modeBarCenter ?? safe.x + safe.width / 2, top: safe.y + 12, maxWidth: safe.width - 24 }} onPointerEnter={() => setOverToolbar(true)} onPointerLeave={() => setOverToolbar(false)}>
        <ScreenshotModeBar mode={captureMode} finished={!!longResult || !!crossPreview} canAsk={isSelected && !dragging} aiMenuOpen={aiMenuOpen}
          {...translationProps}
          area={safe} onPositionChange={setModeBarCenter}
          onMode={(mode) => { commitEditing(); setCaptureMode(mode); setTool(null); setSelectedId(null); setAiMenuOpen(false); setLiveError(false); }}
          onToggleAiMenu={() => setAiMenuOpen((open) => !open)} onAction={(action) => void runAction(action)} />
      </div>}
      {!imageEditor && toolbar}

      {showMagnifier && pointer && session && (
        <Magnifier
          frame={session.preview ?? frameRef.current}
          frameSize={session.frameSize}
          point={pointer}
          viewport={viewport}
          bounds={safe}
          color={colorAt(pointer)}
          scaleFactor={session.scaleFactor}
        />
      )}
    </div>
  );
  return imageEditor ? <ScreenshotEditorViewport key={session?.token ?? 'empty'} image={session?.frameSize ?? null} tools={toolbar} aiMenu={<ScreenshotAiMenu {...translationProps} canAsk={!!session} aiMenuOpen={aiMenuOpen} onToggleAiMenu={() => setAiMenuOpen((open) => !open)} onAction={(action) => void runAction(action)} />}
    onMinimize={() => { if (session) window.regionScreenshotEditor?.minimize(session.token); }}
    onClose={() => { if (session) bridge.cancel(session.token); }}
  >{canvasContent}</ScreenshotEditorViewport> : canvasContent;
}
