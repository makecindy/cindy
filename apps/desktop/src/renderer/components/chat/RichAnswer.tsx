import '@/styles/chatContentDirection.css';
import {
  Mail,
  CalendarDays,
  Folder,
  ChartColumn,
  Check,
  Info,
  Clock,
  MapPin,
  Coffee,
  Image,
  Users,
  Star,
  Plus,
  X,
  Maximize2,
  ExternalLink,
  CornerDownLeft,
} from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Fragment,
  cloneElement,
  createContext,
  isValidElement,
  type ReactElement,
  useMemo,
  useContext,
  useId,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  type ReactNode,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  richVisualStyle,
  richWrappedHeight,
  richColor,
  RichAnswerStream,
  RichInteractionMemory,
  RichSubmissionController,
  RichCallController,
  richSendPreview,
  richCallPreview,
  richCallOptions,
  richTableColumns,
  richTableRows,
  richSteps,
  richDisplay,
  richAwaitedResults,
  richReadsAwaited,
  type RichCallIssue,
  type RichCallRequest,
  type RichData,
  type RichStepStatus,
  RICH_EXPRESSION_ARGUMENT_LIMIT,
  RICH_WIDTH,
  type RichSendIssue,
  richAction,
  richChart,
  richLinePlot,
  richWithWidth,
  richLaidOut,
  richShownLayout,
  richHidden,
  richResolvedValues,
  richCalculationUnavailable,
  richLabel,
  richMarkdown,
  richNumber,
  richOptions,
  richRange,
  richString,
  type RichNode,
  type RichPalette,
  richNumberInput,
  richRepeat,
  richRepeatScope,
  richOpenTarget,
  richSafeUrl,
  richMediaSource,
  richMarksValue,
  type RichValues,
} from '@cindy/maker-shared/rich-answer';
import { RichAnnotate, type RichImageResolver } from './RichAnnotate';
import { RICH_ANSWER_PALETTE, RichVectorSvg } from './RichVectorSvg';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useAuth } from '@/contexts/AuthContext';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';
import { useSessionQuickSend } from './SessionQuickSendContext';
import { COMPOSER_IMAGE_PREVIEW_LONG_EDGE } from '../../../shared/composerImagePreview';
import './rich-answer.css';

export function isInvalidRichImageSource(source: string): boolean {
  return /^cindy-media:/i.test(source)
    && !/^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-zA-Z0-9]+$/.test(source)
    && !/^cindy-media:\/\/client-wallpaper\/[a-f0-9]{64}\.(webp|mp4)$/.test(source);
}

const palette: RichPalette = RICH_ANSWER_PALETTE;
const answerIcons = {
  mail: Mail,
  calendar: CalendarDays,
  folder: Folder,
  chart: ChartColumn,
  check: Check,
  info: Info,
  clock: Clock,
  location: MapPin,
  coffee: Coffee,
  image: Image,
  users: Users,
  star: Star,
};

const RICH_STATE_STORAGE_KEY = 'cindy.richAnswer.viewState.v1';

const memory = new RichInteractionMemory({
  async read() {
    return localStorage.getItem(RICH_STATE_STORAGE_KEY);
  },
  readSync() {
    return localStorage.getItem(RICH_STATE_STORAGE_KEY);
  },
  writeSync(value) {
    localStorage.setItem(RICH_STATE_STORAGE_KEY, value);
  },
  async write(value) {
    localStorage.setItem(RICH_STATE_STORAGE_KEY, value);
  },
});
const submissions = new RichSubmissionController(memory);
const calls = new RichCallController(memory);
let mountedRichAnswers = 0;
const handlePageHide = () => memory.flushSync();
const handleStorage = (event: StorageEvent) => {
  if (event.storageArea && event.storageArea !== localStorage) return;
  if (event.key !== null && event.key !== RICH_STATE_STORAGE_KEY) return;
  void memory.reload();
};

function RichCallAction({ node, request, issue, stateKey, receiptKey, ready }: {
  node: RichNode; request?: RichCallRequest; issue?: RichCallIssue; stateKey: string; receiptKey: string; ready: boolean;
}) {
  const { t } = useTranslation();
  const caller = useSessionQuickSend()?.callPlugin;
  const state = useSyncExternalStore(calls.subscribe, () => calls.state(receiptKey, request));
  const { result, once } = richCallOptions(node);
  const busy = state.status === 'calling';
  const spent = once && state.status === 'done';
  const disabled = !ready || !caller || !request || busy || spent;
  return <div className="rich-answer-layout rich-answer-stack rich-answer-send">
    <Button type="button" variant="secondary" className="rich-answer-button" loading={busy} disabled={disabled}
      onClick={() => {
        if (disabled || !request || !caller) return;
        void calls.call(receiptKey, { stateKey, result, once }, request, caller);
      }}>
      {spent ? t('richAnswer.callDone') : richString(node, 'label', richString(node, 'text')) || t('richAnswer.run')}
    </Button>
    {ready && caller && issue && <p className="rich-answer-caption" role="status">
      {t(`richAnswer.${issue}`, { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
    </p>}
    {(state.status === 'failed' || state.errorCode) && <p className="rich-answer-caption" role="alert">
      {state.error ?? t(`richAnswer.${state.errorCode ?? 'callFailed'}`)}
    </p>}
  </div>;
}

const STEP_ICONS: Record<RichStepStatus, ReactNode> = {
  done: <Check size={12} strokeWidth={2.25} aria-hidden="true" />,
  current: <span className="rich-answer-step-dot" aria-hidden="true" />,
  pending: null,
  failed: <X size={12} strokeWidth={2.25} aria-hidden="true" />,
};

const SHOWN_LAYOUT_KINDS = new Set(['stack', 'row', 'grid', 'group', 'tabs']);

function useAnswerWidth(): [number | undefined, (element: HTMLDivElement | null) => void] {
  const [width, setWidth] = useState<number>();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || undefined);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [element]);
  return [width, setElement];
}

function RichExpandable({ label, body, children }: { label: string; body: (width?: number) => ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [width, measure] = useAnswerWidth();
  return (
    <div className="rich-answer-expandable">
      {children}
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild>
          <Button type="button" variant="secondary" tone="quiet" size="md" compact className="rich-answer-expand"
            aria-label={t('richAnswer.expand')} title={t('richAnswer.expand')}>
            <Maximize2 size={14} aria-hidden="true" />
          </Button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE}>
            <Dialog.Content className="modal-panel rich-answer-expanded fixed inset-0 z-modal m-auto flex flex-col p-4"
              style={WINDOW_NO_DRAG_STYLE} aria-describedby={undefined}
              onPointerDownOutside={(event) => event.preventDefault()}>
              <div className="rich-answer-expanded-head">
                <Dialog.Title className="rich-answer-heading">{label}</Dialog.Title>
                <Dialog.Close asChild>
                  <Button type="button" variant="secondary" tone="quiet" size="md" compact aria-label={t('richAnswer.close')} title={t('richAnswer.close')}>
                    <X size={14} aria-hidden="true" />
                  </Button>
                </Dialog.Close>
              </div>
              <div ref={measure} className="rich-answer rich-answer-expanded-body">{open && body(width)}</div>
            </Dialog.Content>
          </Dialog.Overlay>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

function RichSendPreview({ text, id }: { text: string; id?: string }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [foldable, setFoldable] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setFoldable(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (typeof requestAnimationFrame === 'undefined') {
        measure();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [text, open]);
  return <div className="rich-answer-send-preview">
    <p id={id} ref={ref} className="rich-answer-caption" data-folded={open ? undefined : ''}>{text}</p>
    {(foldable || open) && <button type="button" className="rich-answer-more" aria-expanded={open}
      onClick={() => setOpen(value => !value)}>
      {open ? t('richAnswer.showLess') : t('richAnswer.showMore')}
    </button>}
  </div>;
}

const SendChoiceGroup = createContext(false);

function ChoiceLabel({ text }: { text: string }) {
  const words = text.split(/(?<=[a-z0-9])(?=[A-Z])/);
  return <span className="rich-answer-choice-label">{words.map((word, index) => (
    <Fragment key={index}>{index > 0 && <wbr />}{word}</Fragment>
  ))}</span>;
}

function RichSendAction({ node, text, issue, receiptKey, ready, style }: {
  node: RichNode; text?: string; issue?: RichSendIssue; receiptKey: string; ready: boolean;
  style?: CSSProperties;
}) {
  const { t } = useTranslation();
  const sender = useSessionQuickSend();
  const choice = useContext(SendChoiceGroup);
  const previewId = useId();
  const status = useSyncExternalStore(submissions.subscribe, () => submissions.status(receiptKey, text));
  const disabled = !ready || !sender || !text || status === 'sending' || status === 'sent';
  const preview = text && <RichSendPreview text={text} id={previewId} />;
  const label = richString(node, 'label', richString(node, 'text')) || t('richAnswer.send');
  const feedback = status === 'sending' ? t('richAnswer.sending') : status === 'sent' ? t('richAnswer.sent') : '';
  const messages = <>
    {ready && sender && issue && <p className="rich-answer-caption" role="status">
      {t(`richAnswer.${issue}`, { limit: RICH_EXPRESSION_ARGUMENT_LIMIT })}
    </p>}
    {status === 'failed' && <p className="rich-answer-caption" role="alert">{t('richAnswer.sendFailed')}</p>}
  </>;
  return <div className="rich-answer-layout rich-answer-stack rich-answer-send" data-choice={choice || undefined} style={style}>
    {!choice && preview}
    <Button type="button" variant="secondary" className="rich-answer-button" disabled={disabled} aria-busy={status === 'sending' || undefined}
      aria-describedby={choice && text ? previewId : undefined}
      onClick={() => { if (!disabled) void submissions.submit(receiptKey, text, value => sender.send(value, { literalText: true, independent: true })); }}>
      {choice ? <ChoiceLabel text={label} /> : feedback || label}
      {choice && (status === 'sent' ? <Check size={14} aria-hidden="true" /> : <CornerDownLeft size={14} aria-hidden="true" />)}
      {choice && feedback && <span className="sr-only">{feedback}</span>}
    </Button>
    {choice ? <div className="rich-answer-choice-details">{preview}{messages}</div> : messages}
  </div>;
}
export type RichMediaRenderOptions = {
  preserveOriginal?: boolean;
};

const RICH_MEDIA_SIZE_KEYS = ['width', 'height', 'minHeight', 'maxHeight'] as const;
type RichMediaSize = Partial<Record<(typeof RICH_MEDIA_SIZE_KEYS)[number], string | number>>;

function mergeRichMediaSize(
  inherited: RichMediaSize,
  visual: ReturnType<typeof richVisualStyle>,
): RichMediaSize {
  let next: RichMediaSize | undefined;
  for (const key of RICH_MEDIA_SIZE_KEYS) {
    if (visual[key] !== undefined) {
      next ??= { ...inherited };
      next[key] = visual[key];
    }
  }
  return next ?? inherited;
}

function needsOriginalRichMediaSize(size: RichMediaSize, answerWidth: number | undefined): boolean {
  const { width, height, minHeight, maxHeight } = size;
  const boundedWidth = width === undefined || width === 'auto'
    ? (answerWidth ?? 0) <= COMPOSER_IMAGE_PREVIEW_LONG_EDGE
    : typeof width === 'number' && width <= 480;
  const boundedMaxHeight = maxHeight === undefined || (typeof maxHeight === 'number' && maxHeight <= 420);
  const boundedMinHeight = minHeight === undefined || (typeof minHeight === 'number' && minHeight <= 420);
  const boundedHeight = height === undefined || height === 'auto' ||
    (typeof height === 'number' && height <= 420 && typeof width === 'number' && width <= 480);
  return !(boundedWidth && boundedMaxHeight && boundedMinHeight && boundedHeight);
}

export function RichAnswer({
  source,
  complete,
  stateKey,
  renderMarkdown,
  renderMedia,
  resolveImage,
}: {
  source: string;
  complete: boolean;
  stateKey: string;
  renderMedia?: (node: RichNode, options?: RichMediaRenderOptions) => ReactNode;
  resolveImage?: RichImageResolver;
  renderMarkdown: (source: string, id: string) => ReactNode;
}) {
  const { user } = useAuth();
  return (
    <RichAnswerDocument
      key={`${user?.id ?? 'signed-out'}:${stateKey}`}
      source={source}
      complete={complete}
      stateKey={`${user?.id ?? 'signed-out'}:${stateKey}`}
      renderMarkdown={renderMarkdown}
      renderMedia={renderMedia}
      resolveImage={resolveImage}
    />
  );
}
function wrappedRowHeight(node: RichNode, width: number | undefined) {
  if (width === undefined || width > 600 || (node.kind !== 'row' && node.kind !== 'grid') || richString(node, 'layout') === 'aside') return undefined;
  const visual = richVisualStyle(node, palette);
  const weights = Array.isArray(node.props.weights)
    ? node.props.weights.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
    : [];
  const grid = node.kind === 'grid' || Array.isArray(node.props.weights);
  const wideColumns = grid
    ? Math.max(1, Math.round(weights.length || richNumber(node, 'columns', 2)))
    : Math.max(1, node.children.length);
  const narrowColumns = grid
    ? Math.max(1, Math.round(richNumber(node, 'mobileColumns', 1)))
    : visual.flexDirection === 'row' || visual.flexDirection === 'row-reverse'
      ? wideColumns
      : 1;
  return richWrappedHeight(
    visual,
    node.children.length,
    narrowColumns,
    wideColumns,
  );
}
function RichAnswerDocument({
  source,
  complete,
  stateKey,
  renderMarkdown,
  renderMedia,
  resolveImage,
}: {
  source: string;
  complete: boolean;
  stateKey: string;
  renderMedia?: (node: RichNode, options?: RichMediaRenderOptions) => ReactNode;
  resolveImage?: RichImageResolver;
  renderMarkdown: (source: string, id: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const parser = useRef(new RichAnswerStream());
  const doc = useMemo(() => parser.current.update(source, complete), [source, complete]);
  const edited = useSyncExternalStore(memory.subscribe, () => memory.get(stateKey));
  useEffect(() => {
    if (mountedRichAnswers === 0) {
      window.addEventListener('pagehide', handlePageHide);
      window.addEventListener('storage', handleStorage);
      void memory.reload();
    } else {
      void memory.load();
    }
    mountedRichAnswers += 1;
    return () => {
      mountedRichAnswers -= 1;
      if (mountedRichAnswers === 0) {
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('storage', handleStorage);
      }
      void memory.flush();
    };
  }, []);
  const needsWidth = useMemo(() => {
    if (source.includes(RICH_WIDTH) || source.includes('\\u')) return true;
    for (const node of doc.nodes.values()) {
      if (node.kind === 'image') return true;
      if (node.kind !== 'row' && node.kind !== 'grid') continue;
      if (typeof richVisualStyle(node, palette).height === 'number') return true;
      const style = node.props.style;
      const height = style && typeof style === 'object' && !Array.isArray(style)
        ? (style as Record<string, unknown>).height
        : undefined;
      if (height && typeof height === 'object' && !Array.isArray(height) &&
        (typeof (height as Record<string, unknown>).ref === 'string' || typeof (height as Record<string, unknown>).op === 'string'))
        return true;
    }
    return false;
  }, [doc, source]);
  const [answerWidth, measureAnswer] = useAnswerWidth();
  const rootValues = richResolvedValues(doc, needsWidth ? richWithWidth(edited, answerWidth) : edited);
  const change = (key: string, v: RichData) => memory.set(stateKey, { [key]: v });
  const nodeAt = (id: string, values: RichValues): RichNode | undefined => {
    const found = doc.nodes.get(id);
    return found && richLaidOut(found, values);
  };
  const shownNode = (found: RichNode, values: RichValues): RichNode =>
    SHOWN_LAYOUT_KINDS.has(found.kind) ? richShownLayout(found, (child) => {
      const shown = nodeAt(child, values);
      return !!shown && richHidden(shown);
    }) : found;
  const awaited = richAwaitedResults(doc, rootValues);
  const apply = (node: RichNode, values: RichValues) => memory.set(stateKey, richAction(node, values));
  const render = (
    id: string,
    values: RichValues = rootValues,
    path = '',
    width = answerWidth,
    inheritedMediaSize: RichMediaSize = {},
    expanded = false,
  ): ReactNode => {
    const node = nodeAt(id, values);
    if (!node || richHidden(node)) return null;
    const visual = richVisualStyle(node, palette);
    const mediaSize = mergeRichMediaSize(inheritedMediaSize, visual);
    const content = renderContent(id, values, path, width, mediaSize, expanded);
    const result = node.props.expand === true && isValidElement(content)
      ? <RichExpandable label={richString(node, 'label')} body={(dialogWidth) => renderContent(id, richWithWidth(values, dialogWidth), path, dialogWidth, mediaSize, true)}>{content}</RichExpandable>
      : content;
    if (!isValidElement(result) || !Object.keys(visual).length) return result;
    const element = result as ReactElement<{ style?: CSSProperties }>;
    const media = ['image', 'video', 'audio'].includes(node.kind);
    const box = { ...visual };
    if (media) for (const key of ['height', 'minHeight', 'maxHeight']) delete box[key];
    const wrappedHeight = node.kind === 'row' || node.kind === 'grid'
      ? wrappedRowHeight(shownNode(node, values), width)
      : undefined;
    if (wrappedHeight) {
      box.height = wrappedHeight.height;
      box.minHeight = `${wrappedHeight.minHeight}px`;
    }
    if (typeof box.width === 'number' && box.maxWidth === undefined) box.maxWidth = '100%';
    if (typeof box.minWidth === 'number') box.minWidth = `min(${box.minWidth}px, 100%)`;
    const variables: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(visual))
      variables[`--rich-${key}`] =
        typeof value === 'number' &&
        !['fontWeight', 'opacity', 'flexGrow', 'flexShrink'].includes(key) &&
        !(key === 'lineHeight' && value <= 4)
          ? `${value}px`
          : value;
    return cloneElement(element, {
      style: {
        ...element.props.style,
        ...box,
        lineHeight:
          typeof visual.lineHeight === 'number' && visual.lineHeight > 4
            ? `${visual.lineHeight}px`
            : visual.lineHeight,
        ...variables,
      } as CSSProperties,
    });
  };
  const renderContent = (
    id: string,
    values: RichValues,
    path: string,
    width: number | undefined = answerWidth,
    mediaSize: RichMediaSize,
    expanded: boolean,
  ): ReactNode => {
    const found = nodeAt(id, values);
    if (!found || richHidden(found)) return null;
    const node = shownNode(found, values);
    const imageSource = node.kind === 'image' ? richString(node, 'src').trim() : '';
    if (isInvalidRichImageSource(imageSource)) {
      const message = t('richAnswer.requestImageAgainMessage', {
        name: JSON.stringify(richString(node, 'alt', id)),
        source: JSON.stringify(imageSource),
      });
      return <div data-rich-node={id} className="rich-answer-layout rich-answer-stack" style={{ overflowWrap: 'anywhere' }}>
        <p className="rich-answer-caption" role="status">{complete ? t('richAnswer.invalidImageReference') : '…'}</p>
        {complete && <RichSendAction
          node={{ ...node, kind: 'button', props: { label: t('richAnswer.requestImageAgain') } }}
          text={message.length <= 16_000 ? message : undefined}
          receiptKey={`${stateKey}:invalid-image:${id}`} ready
        />}
        {richString(node, 'caption') && <p className="rich-answer-caption">{richString(node, 'caption')}</p>}
      </div>;
    }
    if (richReadsAwaited(node, awaited)) return null;
    if (richCalculationUnavailable(node, values))
      return (
        <p className="rich-answer-caption" role="status">
          {complete ? t('richAnswer.calculationUnavailable') : '…'}
        </p>
      );
    const bind = richString(node, 'bind', id),
      label = richString(node, 'label');
    const children = node.children.map((child) => <Fragment key={child}>{render(child, values, path, width, mediaSize, expanded)}</Fragment>);
    if (['image', 'video', 'audio'].includes(node.kind) && renderMedia) {
      const dynamic = node.props.src !== null && typeof node.props.src === 'object';
      const src = dynamic ? richMediaSource(node, values) : null;
      if (dynamic && !src) return null;
      return (
        <div className="rich-answer-content rich-answer-media">
          {renderMedia(
            dynamic ? { ...node, props: { ...node.props, src } } : node,
            { preserveOriginal: expanded || needsOriginalRichMediaSize(mediaSize, width) },
          )}
          {richString(node, 'caption') && (
            <div className="rich-answer-caption">{richString(node, 'caption')}</div>
          )}
        </div>
      );
    }
    const md = richMarkdown(node);
    if (md !== null)
      return (
        <div data-rich-node={id} className="rich-answer-content">
          {renderMarkdown(md, id)}
          {richString(node, 'caption') && (
            <div className="rich-answer-caption">{richString(node, 'caption')}</div>
          )}
        </div>
      );
    switch (node.kind) {
      case 'svg':
        return <RichVectorSvg node={node} label={label || richString(node, 'alt')} />;
      case 'heading':
        return <h3 className="rich-answer-heading">{richLabel(node, values)}</h3>;
      case 'text':
        return <p className="rich-answer-text">{richLabel(node, values)}</p>;
      case 'icon': {
        const name = richString(node, 'name');
        const Icon = Object.prototype.hasOwnProperty.call(answerIcons, name)
          ? answerIcons[name as keyof typeof answerIcons]
          : Info;
        return (
          <div className="rich-answer-icon-row">
            <Icon
              size={richNumber(node, 'size', 20)}
              strokeWidth={richNumber(node, 'strokeWidth', 1.75)}
              aria-hidden="true"
            />
            <div>
              <strong>{label || name}</strong>
              {richString(node, 'text') && (
                <p className="rich-answer-text">{richString(node, 'text')}</p>
              )}
            </div>
          </div>
        );
      }
      case 'divider':
        return <hr className="rich-answer-divider" />;
      case 'stack':
      case 'row':
      case 'grid':
      case 'group': {
        const choices = (node.kind === 'row' || node.kind === 'grid') && node.children.length > 1 && node.children.every(child => {
          const item = nodeAt(child, values);
          return item?.kind === 'button' && 'send' in item.props && !('open' in item.props || 'call' in item.props);
        });
        return (
          <div
            data-rich-node={id}
            data-choice-layout={choices ? (node.props.weights || node.props.layout === 'aside' ? 'fixed' : 'flow') : undefined}
            className={`rich-answer-layout rich-answer-${node.kind}${Array.isArray(node.props.weights) ? ' rich-answer-grid' : ''}${richString(node, 'layout') === 'aside' ? ' rich-answer-aside' : ''}`}
            style={
              {
                '--rich-mobile-columns': richNumber(node, 'mobileColumns', 1),
                '--rich-ratio': Array.isArray(node.props.weights)
                  ? node.props.weights
                      .filter((v) => typeof v === 'number' && v > 0)
                      .map((v) => `minmax(0, ${v}fr)`)
                      .join(' ')
                  : undefined,
                '--rich-columns': Math.round(Math.max(1, richNumber(node, 'columns', 2))),
              } as CSSProperties
            }
          >
            <SendChoiceGroup.Provider value={choices}>{children}</SendChoiceGroup.Provider>
          </div>
        );
      }
      case 'stat':
        return (
          <div className="rich-answer-stat">
            <div className="rich-answer-caption">{label}</div>
            <output>{richLabel(node, values)}</output>
          </div>
        );
      case 'range': {
        const range = richRange(node, values[bind]);
        return (
          <TrackbarRow
            label={label}
            value={
              <output className="w-[min(10ch,30cqi)] min-w-0 text-right tabular-nums">
                {range.value}{richString(node, 'suffix')}
              </output>
            }
          >
            <Slider
              data-chat-copy-exclude
              aria-label={label}
              min={range.min}
              max={range.max}
              step={range.step}
              value={[range.value]}
              onValueChange={(v) => change(bind, v[0])}
            />
          </TrackbarRow>
        );
      }
      case 'input': {
        const type = richString(node, 'type');
        const current = richDisplayValue(values[bind]);
        return (
          <label className="rich-answer-control">
            {label}
            {type === 'textarea' ? (
              <Textarea
                aria-label={label}
                value={current}
                placeholder={richString(node, 'placeholder')}
                maxLength={4096}
                rows={3}
                onChange={(value) => change(bind, value)}
              />
            ) : (
              <Input
                aria-label={label}
                type={type === 'number' || type === 'date' ? type : 'text'}
                value={current}
                placeholder={richString(node, 'placeholder')}
                maxLength={4096}
                onChange={(value) => change(bind, type === 'number' ? richNumberInput(value) : value)}
              />
            )}
          </label>
        );
      }
      case 'check':
        return (
          <label className="rich-answer-check">
            <input
              type="checkbox"
              checked={Boolean(values[bind])}
              onChange={(event) => change(bind, event.target.checked)}
            />
            <span>{label || richString(node, 'text')}</span>
          </label>
        );
      case 'select':
        return (
          <label className="rich-answer-control">
            {label}
            <select
              className="rich-answer-select"
              value={String(values[bind] ?? '')}
              onChange={(event) => change(bind, event.target.value)}
            >
              {!richOptions(node).some((option) => option.value === '') && (
                <option value="" disabled>
                  {richString(node, 'placeholder', label)}
                </option>
              )}
              {richOptions(node).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        );
      case 'button':
        if (Object.prototype.hasOwnProperty.call(node.props, 'open')) {
          const url = richOpenTarget(node, values);
          return (
            <Button type="button" variant="secondary" tone="quiet" className="rich-answer-button" disabled={!url} title={url}
              onClick={() => { if (url) void window.electronAPI.openExternal(url); }}>
              <span className="rich-answer-button-label">{label || richString(node, 'text')}</span>
              <ExternalLink size={14} aria-hidden="true" />
            </Button>
          );
        }
        if (Object.prototype.hasOwnProperty.call(node.props, 'call'))
          return <RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={complete && !doc.issues} />;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={complete && !doc.issues} />;
        return (
          <Button type="button" variant="secondary" tone="quiet" className="rich-answer-button" onClick={() => apply(node, values)}>
            {label || richString(node, 'text')}
          </Button>
        );
      case 'form':
        if (Object.prototype.hasOwnProperty.call(node.props, 'call'))
          return <div className="rich-answer-layout rich-answer-stack">{children}<RichCallAction node={node} {...richCallPreview(node, values)} stateKey={stateKey} receiptKey={`${stateKey}:call:${id}${path}`} ready={complete && !doc.issues} /></div>;
        if (Object.prototype.hasOwnProperty.call(node.props, 'send'))
          return <div className="rich-answer-layout rich-answer-stack">{children}<RichSendAction node={node} {...richSendPreview(node, values)} receiptKey={`${stateKey}:sent:${id}${path}`} ready={complete && !doc.issues} /></div>;
        return (
          <form
            className="rich-answer-layout rich-answer-stack"
            onSubmit={(event) => {
              event.preventDefault();
              apply(node, values);
            }}
          >
            {children}
            {label && (
              <Button type="submit" variant="secondary" className="rich-answer-button">
                {label}
              </Button>
            )}
          </form>
        );
      case 'details':
        return (
          <details
            open={Boolean(values[bind])}
            onToggle={(event) => {
              if (Boolean(values[bind]) !== event.currentTarget.open)
                change(bind, event.currentTarget.open);
            }}
          >
            <summary>{label}</summary>
            <div className="rich-answer-layout rich-answer-stack">{children}</div>
          </details>
        );
      case 'tabs': {
        const selected = node.children.includes(String(values[bind]))
          ? String(values[bind])
          : node.children[0];
        return (
          <div>
            <div className="rich-answer-tabs" role="tablist" aria-label={label}>
              {node.children.map((child) => (
                <Button
                  key={child}
                  role="tab"
                  aria-selected={selected === child}
                  variant="secondary"
                  tone="quiet"
                  className="rich-answer-button"
                  onClick={() => change(bind, child)}
                >
                  {richString(doc.nodes.get(child)!, 'label', child)}
                </Button>
              ))}
            </div>
            {node.children.map((child) => (
              <div key={child} role="tabpanel" hidden={selected !== child}>
                {render(child, values, path, width, mediaSize, expanded)}
              </div>
            ))}
          </div>
        );
      }
      case 'repeat': {
        const { items, as } = richRepeat(node, values);
        if (!items.length) return label ? <p className="rich-answer-caption">{richString(node, 'empty') || label}</p> : null;
        return (
          <div data-rich-node={id} className="rich-answer-layout rich-answer-stack rich-answer-repeat">
            {label && <div className="rich-answer-caption">{label}</div>}
            {items.map((item, index) => {
              const scope = richRepeatScope(values, as, item, index, items.length);
              return (
                <div key={index} className="rich-answer-layout rich-answer-stack rich-answer-repeat-item">
                  {node.children.map((child) => <Fragment key={child}>{render(child, scope, `${path}#${index}`, width, mediaSize, expanded)}</Fragment>)}
                </div>
              );
            })}
          </div>
        );
      }
      case 'annotate':
        return <RichAnnotate node={node} src={richMediaSource(node, values)} value={values[bind]} resolveImage={resolveImage}
          onChange={(marks) => change(bind, richMarksValue(marks))} />;
      case 'badge':
        return <Badge size="md" className="rich-answer-badge">{richLabel(node, values)}</Badge>;
      case 'steps': {
        const steps = richSteps(node, values);
        return (
          <figure className="rich-answer-steps-figure">
            {label && <figcaption>{label}</figcaption>}
            <ol className="rich-answer-steps" data-direction={richString(node, 'direction') === 'row' ? 'row' : undefined}>
              {steps.map((step, index) => (
                <li key={index} data-status={step.status} aria-current={step.status === 'current' ? 'step' : undefined}>
                  <span className="rich-answer-step-mark">{STEP_ICONS[step.status]}</span>
                  <div className="rich-answer-step-body">
                    <span className="rich-answer-step-label">
                      {step.label}
                      <span className="sr-only">{`, ${t(`richAnswer.step.${step.status}`)}`}</span>
                    </span>
                    {step.detail && <span className="rich-answer-caption">{step.detail}</span>}
                  </div>
                </li>
              ))}
            </ol>
          </figure>
        );
      }
      case 'table': {
        const columns = richTableColumns(node);
        const rows = richTableRows(node, values);
        const editable = typeof node.props.bind === 'string';
        const computed = new Set(columns.filter((column) => column.value !== undefined).map((column) => column.key));
        const numeric = new Set(columns.filter((column) => !(editable && column.input) &&
          rows.length > 0 && rows.every((row) => typeof cellOf(row, column.key) === 'number' || cellOf(row, column.key) === undefined)).map((column) => column.key));
        const raw = () => rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, RichData>).filter(([key]) => !computed.has(key))));
        const setCell = (index: number, key: string, v: RichData) =>
          change(bind, raw().map((row, i) => (i === index ? { ...row, [key]: v } : row)));
        return (
          <div className="rich-answer-table-block">
            {label && <div className="rich-answer-caption">{label}</div>}
            <table className="rich-answer-table" data-editable={editable || undefined}>
              <thead>
                <tr>
                  {columns.map((column) => <th key={column.key} data-numeric={numeric.has(column.key) || undefined} scope="col">{column.label}</th>)}
                  {editable && <th aria-hidden="true" />}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={index}>
                    {columns.map((column) => {
                      const cell = cellOf(row, column.key);
                      const input = editable && column.input && !computed.has(column.key);
                      return (
                        <td key={column.key} data-label={column.label} data-numeric={numeric.has(column.key) || undefined}>
                          {!input ? (column.link && richSafeUrl(cellOf(row, column.link))
                            ? <a href={richSafeUrl(cellOf(row, column.link))} className="rich-answer-link"
                                onClick={(event) => { event.preventDefault(); void window.electronAPI.openExternal(richSafeUrl(cellOf(row, column.link!))!); }}>
                                {richDisplay(cell) || richSafeUrl(cellOf(row, column.link))}
                              </a>
                            : richDisplay(cell)) : column.input === 'select' ? (
                            <select className="rich-answer-select" aria-label={column.label} value={richDisplayValue(cell)}
                              onChange={(event) => setCell(index, column.key, event.target.value)}>
                              <option value="" disabled>{column.label}</option>
                              {column.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                            </select>
                          ) : (
                            <Input size="sm" aria-label={column.label} type={column.input === 'number' || column.input === 'date' ? column.input : 'text'}
                              value={richDisplayValue(cell)} maxLength={1024}
                              onChange={(v) => setCell(index, column.key, column.input === 'number' ? richNumberInput(v) : v)} />
                          )}
                        </td>
                      );
                    })}
                    {editable && (
                      <td className="rich-answer-table-action">
                        <Button type="button" variant="secondary" tone="quiet" size="md" compact aria-label={t('richAnswer.removeRow')}
                          title={t('richAnswer.removeRow')} onClick={() => change(bind, raw().filter((_, i) => i !== index))}>
                          <X size={14} aria-hidden="true" />
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {editable && rows.length < 200 && (
              <Button type="button" variant="secondary" tone="quiet" className="rich-answer-button rich-answer-table-add"
                onClick={() => change(bind, [...raw(), {}])}>
                <Plus size={14} aria-hidden="true" />
                <span className="rich-answer-button-label">{richString(node, 'addLabel') || t('richAnswer.addRow')}</span>
              </Button>
            )}
          </div>
        );
      }
      case 'chart': {
        const data = richChart(node, values),
          min = Math.min(0, ...data.map((item) => item.value)),
          max = Math.max(0, ...data.map((item) => item.value)),
          span = max - min || 1;
        return (
          <figure className="rich-answer-chart">
            <figcaption>{label}</figcaption>
            {richString(node, 'variant') === 'line' ? (
              <AnswerLineChart
                data={data}
                label={label}
                node={node}
                color={richColor(node.props.color, palette)}
              />
            ) : null}
            {richString(node, 'variant') !== 'line' && (
              <dl>
                {data.map((item, i) => (
                  <div key={i}>
                    <div className="rich-answer-control-label">
                      <dt>{item.label}</dt>
                      <dd>{item.value}</dd>
                    </div>
                    {richString(node, 'variant') !== 'line' && (
                      <div className="rich-answer-track" data-chat-rich-bar>
                        <div
                          style={{
                            backgroundColor:
                              richColor((node.props.colors as unknown[])?.[i], palette) ??
                              richColor(node.props.color, palette),
                            marginLeft: `${((Math.min(0, item.value) - min) / span) * 100}%`,
                            width: `${(Math.abs(item.value) / span) * 100}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </dl>
            )}
          </figure>
        );
      }
      default:
        return null;
    }
  };
  return (
    <div ref={needsWidth ? measureAnswer : undefined} className="rich-answer" data-rich-answer>
      {doc.roots.map((id) => (
        <Fragment key={id}>{render(id)}</Fragment>
      ))}
      {(doc.issues > 0 || doc.rejectedCount > 0) && (
        <div className="rich-answer-caption" role="status">
          {t('richAnswer.incomplete')}
          {doc.rejectedLines.map(({ line, seq, id, reason, field }, index) => (
            <div key={index}>
              {[t('richAnswer.rejection.line', { line }), seq !== undefined && `seq=${seq}`,
                id && `id=${id}`, t(`richAnswer.rejection.${reason}`, { field })].filter(Boolean).join(' · ')}
            </div>
          ))}
          {doc.rejectedCount > doc.rejectedLines.length && (
            <div>{t('richAnswer.rejection.more', { count: doc.rejectedCount - doc.rejectedLines.length })}</div>
          )}
        </div>
      )}
      {doc.issues > 0 && complete && <RejectedBlockSource source={source} />}
    </div>
  );
}

function RejectedBlockSource({ source }: { source: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<'copied' | 'failed'>();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(source);
      setFeedback('copied');
    } catch {
      setFeedback('failed');
    }
  };
  return (
    <details onToggle={event => {
      setOpen(event.currentTarget.open);
      setFeedback(undefined);
    }}>
      <summary data-chat-copy-exclude className="rich-answer-caption">{t('richAnswer.viewSource')}</summary>
      {open && <>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all select-text rounded-lg bg-[var(--surface)] p-3 text-12">{source}</pre>
        <div data-chat-copy-exclude className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" tone="quiet" compact onClick={copy}>
            {t('richAnswer.copySource')}
          </Button>
          {feedback && <span className="rich-answer-caption" role="status">
            {feedback === 'copied' ? t('chat.messageActionBar.copied') : t('richAnswer.copySourceFailed')}
          </span>}
        </div>
      </>}
    </details>
  );
}

function AnswerLineChart({
  data,
  label,
  node,
  color = 'currentColor',
}: {
  data: { label: string; value: number }[];
  label: string;
  node: RichNode;
  color?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let rafId: number | null = null;
    let nextWidth = el.clientWidth;
    const observer = new ResizeObserver((entries) => {
      nextWidth = entries[0]?.contentRect.width ?? el.clientWidth;
      if (typeof requestAnimationFrame === 'undefined') {
        setWidth(nextWidth);
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        setWidth(nextWidth);
      });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);
  const plot = richLinePlot(data, width, node.props);
  return (
    <div ref={ref}>
      <svg
        data-chat-rich-svg="chart"
        role="img"
        aria-label={`${label}. ${data.map((item) => `${item.label}: ${item.value}`).join(', ')}`}
        viewBox={`0 0 ${plot.width} ${plot.height}`}
        style={{ height: plot.height, maxHeight: 'none' }}
      >
        {plot.ticks.map((tick) => (
          <Fragment key={tick.value}>
            {node.props.showGrid !== false && (
              <line
                x1={plot.left}
                x2={plot.width - plot.right}
                y1={tick.y}
                y2={tick.y}
                className="rich-answer-chart-guide"
              />
            )}
            <text
              x={plot.left - 6}
              y={tick.y + 4}
              textAnchor="end"
              className="rich-answer-chart-axis"
            >
              {tick.label}
            </text>
          </Fragment>
        ))}
        <polyline
          style={{ fill: 'none', stroke: color }}
          strokeWidth={richNumber(node, 'strokeWidth', 2)}
          points={plot.points.map((p) => `${p.x},${p.y}`).join(' ')}
        />
        {plot.labels.map((tick, i) => (
          <text
            key={`label-${i}`}
            x={tick.x}
            y={plot.labelY}
            textAnchor="middle"
            className="rich-answer-chart-axis"
          >
            {tick.label}
          </text>
        ))}
        {plot.points.map((p, i) => (
          <Fragment key={i}>
            {node.props.showPoints !== false && (
              <circle
                cx={p.x}
                cy={p.y}
                r={richNumber(node, 'pointRadius', 3)}
                style={{ fill: color }}
              />
            )}
            {plot.showValues && (
              <text x={p.x} y={p.y - 10} textAnchor="middle" className="rich-answer-chart-value">
                {p.value}
              </text>
            )}
          </Fragment>
        ))}
      </svg>
    </div>
  );
}

function cellOf(row: RichData, key: string): RichData | undefined {
  return row && typeof row === 'object' && !Array.isArray(row) && Object.prototype.hasOwnProperty.call(row, key)
    ? (row as Record<string, RichData>)[key] : undefined;
}
function richDisplayValue(v: RichData | undefined): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}
