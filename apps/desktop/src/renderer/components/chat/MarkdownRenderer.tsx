import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { describeExternalLink, externalLinkLabel } from '@cindy/maker-shared/external-link';
import { GITHUB_LINK_CHIP_CLASS, GithubLinkChipBody, type GithubLinkInfo } from './GithubLinkChip';
import { SettingsLinkChip } from './SettingsLinkChip';
import '@/styles/chatContentDirection.css';
import { VideoSitePreview } from './VideoSitePreview';
import { youtubeVideo } from '@cindy/maker-shared/rich-answer';
import { splitRichAnswer, richMediaSource, richMarkdown, richString, type RichNode } from '@cindy/maker-shared/rich-answer';
import { DraftFrameCard } from './DraftFrameCard';
import { RichAnswer, type RichMediaRenderOptions } from './RichAnswer';
import { WorkspaceMediaSrc } from './useWorkspaceMediaPath';

import { Tip } from '@/components/ui/tooltip';
import { useFilePreviewLightbox } from './FilePreviewLightboxHost';
import { Spinner } from '@/components/ui/spinner';
import { parseBotGroupAttachmentLinkHref } from '../../../shared/botGroupChat';
import { useImageLoadFailure } from './useImageLoadFailure';
import { ChatLoadingImage } from './ChatLoadingImage';
import { composerImagePreviewUrl } from '../../../shared/composerImagePreview';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { CHAT_CODE_CLASS, CHAT_CODE_SURFACE_CLASS, CHAT_ICON_BUTTON_CLASS } from './chatChrome';
import { createContext, createElement, memo, useContext, useId, useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo, isValidElement, type HTMLAttributes, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Root as MarkdownRoot } from 'mdast';
import { MessageLayoutContext, MessageSpan } from '@/cindy-brain/PluginMessageSurface';
import { collectMessageBlocks, rehypeSlugWithOriginalHeadings, remarkMessageSlots } from './pluginMessageDocument';
import type { PluginMessageBlock } from '../../../shared/pluginUi';
import remarkGfm from 'remark-gfm';
import remarkFastLabelEnd from './remarkFastLabelEnd';
import { degradedAnswerParts, shouldDegradeMarkdownToPlainText, splitPlainTextChunks } from './markdownGuard';
import { remarkGroupMessageLines } from './remarkGroupMessageLines';
import { withMessageSnapshot } from './remarkMessageSnapshot';
import { remarkUnicodeListMarkers } from './remarkUnicodeListMarkers';
import { remarkTableLineBreaks } from './remarkTableLineBreaks';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkMath from 'remark-math';
import {
  DEFER_STREAMING_CODE_LENGTH,
  VIEWPORT_HIGHLIGHT_ATTR,
  VIEWPORT_HIGHLIGHT_PROP,
  rehypeHighlightShared,
  rehypeHighlightStreaming,
} from './rehypeHighlightShared';
import { useViewportCodeHighlight } from './viewportCodeHighlight';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import remarkTruncateCjkUrls from './remarkTruncateCjkUrls';
import remarkStrictInlineMath from './remarkStrictInlineMath';
import { normalizeDisplayMathFences } from './normalizeDisplayMath';
import { normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
import remarkLocalPathLinks, { BARE_PATH_ATTR } from './remarkLocalPathLinks';
import remarkHtmlImages from './remarkHtmlImages';
import remarkBareSpaceLocalDestinations from './remarkBareSpaceLocalDestinations';
import remarkPreserveRawLocalDestinations, {
  RAW_IMAGE_TARGET_PROP,
  RAW_LOCAL_IMAGE_SRC_PROP,
  RAW_LOCAL_LINK_HREF_PROP,
} from './remarkPreserveRawLocalDestinations';
import { replySectionId, type GalleryOccurrence } from './ImageGalleryContext';
import { markdownImageOccurrence } from './markdownImageTargets';
import remarkSessionLinks from './remarkSessionLinks';
import { rehypeMathBlockMarker } from './rehypeMathBlockMarker';
import { rehypeBotGroupMentions, type BotGroupMentionSegments } from './rehypeBotGroupMentions';
import { FENCED_CODE_PROP, rehypeFencedCodeMarker } from './rehypeFencedCodeMarker';
import {
  getOrCreateWordFadeState,
  releaseWordFadeState,
} from './rehypeStreamWordFade';
import { endsWithLongOpenFence, isOrdinaryFenceLanguage, repairStreamingMarkdown } from './repairStreamingMarkdown';
import { StreamingMarkdownChunk } from './StreamingMarkdownChunk';
import { splitStreamingMarkdownChunks } from './streamingMarkdownChunks';
import { assignStreamingHeadingIds, rehypeMarkHeadingSlugText } from './streamingHeadingIds';
import { useStreamingReveal } from './streamingReveal';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { isHomePath, resolveRemoteHomePath, useRemoteHomePath } from '@/hooks/useRemoteHomePath';
import { useStreamFadeEnabled } from '@/hooks/useStreamFadePreference';
import { CopyAsImageBlock, mathBlockToLatex, tableToTsv } from './CopyAsImageBlock';
import type { Components, ExtraProps, UrlTransform } from 'react-markdown';
import type { PluggableList } from 'unified';
import { Check, Copy, FolderOpen, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import {
  isFileUrlHostHref,
  isUnrequestedShareHref,
  looksLikeFilePath,
  MODEL_EXT_RE,
  normalizeMarkdownImageSrc,
  resolveLocalPath,
  resolveLocalPathSmart,
  resolveLocalPathSmartCached,
  peekResolveLocalPathSmart,
  toLocalFileUrl,
  unrequestedSharePath,
  withOpenedShareKey,
  type KnownLocalFileRef,
  type SmartResolveResult,
} from '@/lib/localPathResolver';
import {
  classifyInlineCodeTarget,
  classifyMarkdownLinkTarget,
  decideRemoteLit,
  decodeMarkdownFragment,
  markdownDocumentFallbacks,
  looksLikeBareFileReference,
  splitLocalLineSuffix,
  type MarkdownLocalKind,
  type MarkdownTarget,
} from '@/lib/markdownTarget';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import {
  hasDeepLinkPathPrefix,
  isDeepLinkProtocol,
  isDeepLinkUrl,
} from '../../../shared/deepLinkSchemes';
import {
  extractMediaPathQuery,
  isRemoteMediaUrl,
  parseRemoteMediaUrl,
  rewriteToRemoteMediaOrigin,
  toRemoteMediaManualRetryUrl,
  toRemoteMediaPreviewUrl,
  type RemoteMediaOrigin,
} from '../../../shared/remoteMediaUrl';
import { useAudioPlayback } from '@/hooks/useAudioPlayback';
import { useRemoteMediaErrorRetry } from '@/hooks/useRemoteMediaErrorRetry';
import { AudioPlaybackStatus } from './AudioPlaybackControls';
import { ChatSessionFileProvider, useChatSessionFile } from './ChatSessionFileContext';
import { LOCAL_FILE_ORIGIN, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { detectRenderable } from '@/lib/textPreview';
import { isRemoteFileOrigin, type SessionFileOrigin } from '@/lib/sessionFileOrigin';
import {
  fetchChatFileWithToasts,
  peekRemotePathVerdict,
  peekRemotePathVerdictForRender,
  remotePathVerdictKey,
  downloadRemoteChatEntry,
  subscribeRemotePathVerdictChange,
  verifyRemotePathCached,
} from '@/lib/remoteFileOpen';
import { i18n } from '@/i18n';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { openDirInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { SessionHandoffCard } from './SessionHandoffCard';
import { SessionLinkChip } from './SessionLinkChip';
import { ProjectLinkChip } from './ProjectLinkChip';
import { ImageLightbox } from './ImageLightbox';
import { MediaSidebarAction } from './MediaSidebarAction';
import { splitQuestionReferences } from '@cindy/maker-shared/interaction';
import { useImageClipboard } from './useImageClipboard';
import { ImageHoverPreview } from './ImageHoverPreview';
import { ImageMissingPlaceholder } from './ImageMissingPlaceholder';
import { ChatVideoView } from './ChatVideoView';
import { isManagedMarkdownVideoUrl, markdownMediaFilename } from './markdownMedia';
import { MarkdownDiffBlock } from './MarkdownDiffBlock';
import { MarkdownMermaidBlock } from './MarkdownMermaidBlock';
import { MarkdownSvgBlock, unclosedSvgFenceBodies } from './MarkdownSvgBlock';
import { MarkdownCarouselBlock } from './MarkdownCarouselBlock';
import { isCarouselFenceLanguage } from '@cindy/maker-shared/markdown-carousel';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ModelLightbox } from './ModelLightbox';
import { useFileChipContextMenu } from './useFileChipContextMenu';
import {
  isHtmlFilePath,
  openHtmlFileByPreference,
  activateMessageUrl,
} from './messageLinkActions';
import { useOpenWithMenu } from './useOpenWithMenu';
import { parsePrLinkUrl } from '@/features/cc-agent/PrSummaryPopoverContent';
import { PrLinkHoverPopover, type PrLinkHoverTriggerProps } from './PrLinkHoverPopover';
import { activateInlineLinkFromKeyboard, isSeparateLinkActivation } from './linkInteraction';
import { useLinkContextMenu } from './useLinkContextMenu';

function nodeToText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeToText).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return nodeToText(props?.children);
  }
  return '';
}

function omitMarkdownInternalProps(props: Record<string, unknown>): Record<string, unknown> {
  const safeProps = { ...props };
  delete safeProps.className;
  delete safeProps.node;
  return safeProps;
}

function isDiffCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  return /\b(language-)?(diff|patch)\b/.test(className);
}

function isMermaidCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  return /\b(language-)?mermaid\b/.test(className);
}

function isSvgCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  return /(?:^|\s)language-svg(?:\s|$)/i.test(className);
}

function isCarouselCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  for (const token of className.split(/\s+/)) {
    if (token.startsWith('language-') && isCarouselFenceLanguage(token.slice('language-'.length))) {
      return true;
    }
    if (isCarouselFenceLanguage(token)) return true;
  }
  return false;
}

export const REMARK_PLUGINS: PluggableList = [
  remarkUnicodeListMarkers,
  [remarkGfm, { singleTilde: false }],
  remarkTableLineBreaks,
  remarkFastLabelEnd,
  remarkCjkFriendly,
  remarkMath,
  remarkStrictInlineMath,
  remarkTruncateCjkUrls,
  remarkHtmlImages,
  remarkBareSpaceLocalDestinations,
  remarkLocalPathLinks,
  remarkPreserveRawLocalDestinations,
];
export const REMARK_PLUGINS_PRIVILEGED: PluggableList = [
  remarkUnicodeListMarkers,
  [remarkGfm, { singleTilde: false }],
  remarkTableLineBreaks,
  remarkFastLabelEnd,
  remarkCjkFriendly,
  remarkMath,
  remarkStrictInlineMath,
  remarkTruncateCjkUrls,
  remarkHtmlImages,
  remarkBareSpaceLocalDestinations,
  remarkSessionLinks,
  remarkLocalPathLinks,
  remarkPreserveRawLocalDestinations,
];
const REHYPE_PLUGINS: PluggableList = [
  rehypeSlugWithOriginalHeadings,
  [rehypeKatex, { strict: 'ignore', errorColor: 'inherit' }],
  rehypeMathBlockMarker,
  rehypeHighlightShared,
  rehypeFencedCodeMarker,
];

const STREAMING_REHYPE_PLUGINS: PluggableList = REHYPE_PLUGINS.map((plugin) => {
  if (plugin === rehypeSlugWithOriginalHeadings) return rehypeMarkHeadingSlugText;
  return plugin === rehypeHighlightShared ? rehypeHighlightStreaming : plugin;
});
const REPAIRED_FENCE_PLUGINS: PluggableList = STREAMING_REHYPE_PLUGINS.map((plugin) =>
  plugin === rehypeHighlightStreaming ? [rehypeHighlightStreaming, { syntheticCloser: true }] : plugin,
);

function wrapRawMultilineJson(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.includes('\n') && !trimmed.includes('\r')) return null;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;
  } catch {
    return null;
  }
  const normalized = content.replace(/\r\n?/g, '\n');
  let maxBackticks = 2;
  for (const match of normalized.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = '`'.repeat(maxBackticks + 1);
  const body = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
  return `${fence}json\n${body}${fence}`;
}

export function normalizeMarkdownRendererContent(
  content: string,
  preserveLineCount = false,
): string {
  if (!preserveLineCount) {
    const fencedJson = wrapRawMultilineJson(content);
    if (fencedJson !== null) return fencedJson;
  }
  const normalized = normalizeMathDelimiters(content, { preserveLineCount });
  return preserveLineCount ? normalized : normalizeDisplayMathFences(normalized);
}
export function readMessageBlocks(source: string, privileged: boolean, messageSnapshot?: object): PluginMessageBlock[] {
  if (shouldDegradeMarkdownToPlainText(source)) return [];
  const plugins = privileged ? REMARK_PLUGINS_PRIVILEGED : REMARK_PLUGINS;
  const processor = unified().use(remarkParse).use(messageSnapshot ? withMessageSnapshot(plugins, messageSnapshot) : plugins);
  const blocks: PluginMessageBlock[] = [];
  for (const part of splitRichAnswer(source)) {
    if (part.kind !== 'markdown') continue;
    if (shouldDegradeMarkdownToPlainText(part.source)) continue;
    const text = normalizeMarkdownRendererContent(part.source);
    collectMessageBlocks(processor.runSync(processor.parse(text), text) as MarkdownRoot, part.key, blocks);
  }
  return blocks;
}
const MARKDOWN_LINK_CLASS = 'underline underline-offset-2 cursor-pointer [overflow-wrap:anywhere]';
const INLINE_CODE_CLASS = 'font-mono text-14 rounded-[6px] px-[0.4em] py-[0.2em] bg-[var(--msg-md-inline-code-bg)]';
const INLINE_CODE_WRAP_CLASS = '[overflow-wrap:anywhere]';

const WINDOWS_ABSOLUTE_HREF_RE = /^[A-Za-z]:[\\/]/;

const trustedUrlTransform: UrlTransform = (url, key) => {
  if (
    url.startsWith('xdt-image://') ||
    url.startsWith('xdt-video://') ||
    url.startsWith('cindy-media://') ||
    url.startsWith('xdt-file://') ||
    url.startsWith('xdt-audio://') ||
    url.startsWith('cindy-remote-media://') ||
    isDeepLinkUrl(url) ||
    url.startsWith('file://') ||
    WINDOWS_ABSOLUTE_HREF_RE.test(url) ||
    (key === 'src' && url.startsWith('data:'))
  ) {
    return url;
  }
  return defaultUrlTransform(url);
};

const previewSafeUrlTransform: UrlTransform = (url, key) => {
  if (key === 'src') return /^https?:\/\//i.test(url) ? url : '';
  return defaultUrlTransform(url);
};

const allowlistedImageUrlTransform: UrlTransform = (url, key) => {
  if (key === 'src') return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') ? '' : url;
  return defaultUrlTransform(url);
};

export interface MarkdownInlineAttachmentInfo {
  name: string;
  state?: 'loading' | 'unavailable';
}

interface MarkdownRendererProps {
  messageSnapshot?: object;
  messagePart?: number;
  groupMentionSegments?: BotGroupMentionSegments;
  preserveGroupMessageLines?: boolean;
  renderRichAnswers?: boolean;
  galleryMessageKey?: string;
  gallerySection?: string;
  imageCaption?: string;
  workingDir: string;
  content: string;
  isStreaming?: boolean;
  mediaStreaming?: boolean;
  streamFadeKey?: string;
  localFileRefs?: readonly KnownLocalFileRef[];
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  allowPrivilegedLinks?: boolean;
  resolveImageSrc?: (src: string) => string | null;
  resolveInlineAttachment?: (attachmentId: string) => MarkdownInlineAttachmentInfo | null;
  onOpenInlineAttachment?: (attachmentId: string, trigger: HTMLElement) => void;
  readableBareLinks?: boolean;
  emitSourceLines?: boolean;
  sourceLineAnchor?: number;
  remoteMediaOrigin?: RemoteMediaOrigin;
  enableDocumentGallery?: boolean;
  insideCarousel?: boolean;
  svgPreview?: boolean;
  onPreviewOpenChange?: (open: boolean) => void;
}

function parseSessionCardHref(href: string): {
  sessionId: string;
  title: string | null;
  wake: 'resumed' | 'already-active' | 'created';
  lastActive: string | null;
} | null {
  try {
    const url = new URL(href);
    if (!isDeepLinkProtocol(url.protocol) || url.hostname !== 'session-card') return null;
    const sessionId = decodeURIComponent(url.pathname.replace(/^\/+/, '')).trim();
    if (!sessionId) return null;
    const wake = url.searchParams.get('wake');
    if (wake !== 'resumed' && wake !== 'already-active' && wake !== 'created') return null;
    const title = url.searchParams.get('title');
    const rawLastActive = url.searchParams.get('last_active');
    if (title === null || rawLastActive === null) return null;
    return {
      sessionId,
      title: title.trim() ? title : null,
      wake,
      lastActive: rawLastActive === 'null' ? null : rawLastActive,
    };
  } catch {
    return null;
  }
}

function CodeBlockPre({ children, ...props }: HTMLAttributes<HTMLPreElement>) {
  const { t } = useTranslation();
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    const text = preRef.current?.innerText ?? '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  return (
    <div className="group relative my-3">
      <pre
        ref={preRef}
        className={cn(
          CHAT_CODE_SURFACE_CLASS,
          CHAT_CODE_CLASS,
          'p-4 pt-10',
          'whitespace-pre-wrap break-all',
        )}
        {...props}
      >
        {children}
      </pre>
      <Tip text={copied ? t('chat.markdownRenderer.codeCopied') : t('chat.markdownRenderer.copyCode')}>
        <button
          type="button"
          onClick={handleCopy}
          data-chat-copy-exclude
          aria-label={copied ? t('chat.markdownRenderer.codeCopied') : t('chat.markdownRenderer.copyCode')}
          className={cn(
            CHAT_ICON_BUTTON_CLASS,
            'absolute right-2 top-2 h-7 w-7 border border-[var(--msg-code-block-border)]',
            'bg-[var(--msg-code-block-bg)] text-[var(--msg-tool-text)]',
            'transition-[color,background-color] duration-[var(--motion-fast)]',
            'enabled:hover:bg-[var(--cmd-palette-item-hover)] enabled:hover:text-[var(--msg-assistant-text)]',
          )}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </Tip>
    </div>
  );
}

const baseComponents: Components = {

  pre({ children, ...props }) {
    const firstChild = Array.isArray(children) ? children[0] : children;
    if (isDiffCodeChild(firstChild)) {
      const codeChildren = (firstChild as { props: { children?: ReactNode } })
        .props.children;
      const raw = nodeToText(codeChildren);
      return <MarkdownDiffBlock raw={raw} />;
    }
    if (isMermaidCodeChild(firstChild)) {
      const codeChildren = (firstChild as { props: { children?: ReactNode } })
        .props.children;
      const raw = nodeToText(codeChildren);
      return <MarkdownMermaidBlock raw={raw} />;
    }

    return <CodeBlockPre {...props}>{children}</CodeBlockPre>;
  },

  table({ children, ...props }) {
    return (
      <CopyAsImageBlock
        className="my-3 w-[var(--cindy-markdown-table-width,100%)] max-w-full"
        contentClassName="overflow-x-auto"
        extractPlainText={tableToTsv}
      >
        <table
          className={cn(
            'w-full border-collapse',
            'text-14',
          )}
          {...props}
        >
          {children}
        </table>
      </CopyAsImageBlock>
    );
  },

  div({ children, node, ...props }) {
    if (node?.properties && 'dataMathBlock' in node.properties) {
      return (
        <CopyAsImageBlock extractPlainText={mathBlockToLatex}>{children}</CopyAsImageBlock>
      );
    }
    return <div {...props}>{children}</div>;
  },

  th({ children, ...props }) {
    return (
      <th
        className={cn(
          'border border-[var(--msg-table-border)] px-3 py-2 text-left',
          'bg-[var(--msg-table-header-bg)] font-medium',
          'break-words [overflow-wrap:anywhere]',
          '[.chat-rail-compact_&]:whitespace-nowrap',
        )}
        {...props}
      >
        {children}
      </th>
    );
  },

  td({ children, ...props }) {
    return (
      <td
        className={cn(
          'border border-[var(--msg-table-border)] px-3 py-2',
          'break-words [overflow-wrap:anywhere]',
        )}
        {...props}
      >
        {children}
      </td>
    );
  },

  ul({ children, ...props }) {
    return (
      <ul className="my-2 list-disc space-y-1" {...props}>
        {children}
      </ul>
    );
  },

  ol({ children, ...props }) {
    return (
      <ol className="my-2 list-decimal space-y-1" {...props}>
        {children}
      </ol>
    );
  },

  li({ children, ...props }) {
    return <li dir="auto" {...props}>{children}</li>;
  },

  p({ children, ...props }) {
    return (
      <p className="my-2 first:mt-0 last:mb-0" {...props}>
        {children}
      </p>
    );
  },

  h1({ children, ...props }) {
    return <h1 className="my-3 text-20 leading-[1.4] font-medium text-[var(--md-h1-fg)]" {...props}>{children}</h1>;
  },
  h2({ children, ...props }) {
    return <h2 className="my-3 text-18 leading-[1.556] font-medium text-[var(--md-h2-fg)]" {...props}>{children}</h2>;
  },
  h3({ children, ...props }) {
    return <h3 className="my-2 text-16 leading-[1.5] font-medium text-[var(--md-h3-fg)]" {...props}>{children}</h3>;
  },
  h4({ children, ...props }) {
    return <h4 className="text-[var(--md-h4-fg)]" {...props}>{children}</h4>;
  },
  h5({ children, ...props }) {
    return <h5 className="text-[var(--md-h5-fg)]" {...props}>{children}</h5>;
  },
  h6({ children, ...props }) {
    return <h6 className="text-[var(--md-h6-fg)]" {...props}>{children}</h6>;
  },

  strong({ children, ...props }) {
    return <strong className="font-bold text-[var(--md-strong-fg)]" {...props}>{children}</strong>;
  },

  blockquote({ children, ...props }) {
    return (
      <blockquote
        className={cn(
          'my-2 border-l-2 border-[var(--msg-blockquote-border)] pl-4',
          'text-[var(--msg-blockquote-text)]',
        )}
        {...props}
      >
        {children}
      </blockquote>
    );
  },

  hr(props) {
    return <hr className="my-4 border-[var(--msg-hr-border)]" {...props} />;
  },
};

type BlockTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'p' | 'pre' | 'table' | 'ul' | 'ol' | 'li' | 'blockquote' | 'hr';

interface MdastPositionedNode {
  position?: { start?: { line?: number } };
}

function lineAttrFor(node: unknown): { 'data-source-line'?: number } {
  const line = (node as MdastPositionedNode | undefined)?.position?.start?.line;
  return typeof line === 'number' ? { 'data-source-line': line } : {};
}

function wrapWithSourceLine<T extends BlockTag>(
  tag: T,
  base: Components[T] | undefined,
): Components[T] {
  const wrapped = (props: Record<string, unknown>) => {
    const { node, children, ...rest } = props as { node?: unknown; children?: ReactNode } & Record<string, unknown>;
    const lineAttr = lineAttrFor(node);
    if (base) {
      return (base as unknown as (p: Record<string, unknown>) => ReactNode)({
        node,
        children,
        ...rest,
        ...lineAttr,
      });
    }
    return createElement(tag, { ...rest, ...lineAttr }, children);
  };
  return wrapped as unknown as Components[T];
}

function makeSourceLineWrappers(): Partial<Components> {
  return {
    h1: wrapWithSourceLine('h1', baseComponents.h1),
    h2: wrapWithSourceLine('h2', baseComponents.h2),
    h3: wrapWithSourceLine('h3', baseComponents.h3),
    h4: wrapWithSourceLine('h4', baseComponents.h4),
    h5: wrapWithSourceLine('h5', baseComponents.h5),
    h6: wrapWithSourceLine('h6', baseComponents.h6),
    p: wrapWithSourceLine('p', baseComponents.p),
    pre: wrapWithSourceLine('pre', baseComponents.pre),
    table: wrapWithSourceLine('table', baseComponents.table),
    ul: wrapWithSourceLine('ul', baseComponents.ul),
    ol: wrapWithSourceLine('ol', baseComponents.ol),
    li: wrapWithSourceLine('li', baseComponents.li),
    blockquote: wrapWithSourceLine('blockquote', baseComponents.blockquote),
    hr: wrapWithSourceLine('hr', baseComponents.hr),
  };
}

function stripPrivilegedMarkdownTarget(target: MarkdownTarget): MarkdownTarget {
  if (target.kind === 'external' || target.kind === 'anchor' || target.kind === 'plain-text') {
    return target;
  }
  return { kind: 'plain-text', href: target.href, reason: 'not-a-target' };
}

function InlineXdtAudioPlayer({ src, sessionId }: { src: string; sessionId?: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playback = useAudioPlayback(audioRef, src, { reportIdleErrors: true });
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    return registerMedia(el);
  }, []);
  return (
    <span className="inline-flex max-w-full flex-col gap-1">
      <span className="inline-flex max-w-full items-center gap-1">
        <audio
          ref={audioRef}
          controls
          preload="metadata"
          controlsList="nodownload"
          src={src}
        />
        <MediaSidebarAction kind="audio" src={src} sessionId={sessionId} mediaRef={audioRef} />
      </span>
      <AudioPlaybackStatus state={playback} onRetry={playback.retry} />
    </span>
  );
}

function markdownMediaOrigin(
  src: string | undefined,
  origin: RemoteMediaOrigin | undefined,
  workingDir: string,
): RemoteMediaOrigin | undefined {
  return src && isFileUrlHostHref(src, workingDir) ? undefined : origin;
}

export interface MarkdownImageAddressOptions {
  workingDir: string;
  allowPrivilegedLinks: boolean;
  remoteMediaOrigin: RemoteMediaOrigin | undefined;
  ownershipPending: boolean;
}

export function markdownImageAddress(
  localSrc: string | undefined,
  options: MarkdownImageAddressOptions,
): {
  normalized: string | undefined;
  mediaOrigin: RemoteMediaOrigin | undefined;
  sharePath: string | null;
  shareIsLocal: boolean;
} {
  const mediaOrigin = markdownMediaOrigin(localSrc, options.remoteMediaOrigin, options.workingDir);
  const owner = mediaOrigin ?? (options.ownershipPending || options.remoteMediaOrigin ? null : undefined);
  const normalized = normalizeMarkdownImageSrc(localSrc, options.workingDir, options.allowPrivilegedLinks, owner);
  const sharePath = options.allowPrivilegedLinks ? unrequestedSharePath(localSrc, options.workingDir, owner) : null;
  return { normalized, mediaOrigin, sharePath, shareIsLocal: Boolean(options.remoteMediaOrigin) && !mediaOrigin };
}

function imageFallbackName(src: string | undefined): string {
  if (!src) return 'image';
  const target = parseRemoteMediaUrl(src)?.origUrl ?? src;
  const queryPath = extractMediaPathQuery(target);
  const raw = queryPath ?? target.split(/[?#]/)[0];
  const name = raw.split(/[\\/]/).pop() || 'image';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function LightboxImage({
  src,
  alt,
  sessionId,
  onZoom,
  streaming = false,
  allowLocalFileOpen = false,
  documentPreview = false,
  useOriginalSize = false,
  insideCarousel = false,
  ...props
}: {
  src?: string;
  alt?: string;
  sessionId?: string;
  onZoom: (src: string) => void;
  streaming?: boolean;
  allowLocalFileOpen?: boolean;
  documentPreview?: boolean;
  useOriginalSize?: boolean;
  insideCarousel?: boolean;
  [key: string]: unknown;
}) {
  const { t } = useTranslation();
  const isRemoteSrc = isRemoteMediaUrl(src);
  const remoteRetry = useRemoteMediaErrorRetry(src ?? '', !streaming);
  const localFailure = useImageLoadFailure(isRemoteSrc ? undefined : src, streaming);
  const imageStatus = isRemoteSrc
    ? (remoteRetry.errored ? (streaming ? 'loading' : 'unavailable') : null)
    : localFailure.status;
  const onError = isRemoteSrc ? remoteRetry.onLoadError : localFailure.onError;
  const canRetry = isRemoteSrc ? (!streaming && remoteRetry.errored) : localFailure.canRetry;
  const retry = isRemoteSrc ? remoteRetry.retry : localFailure.retry;
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  const { canCopy, canReveal: canRevealInFolder, copyImage, revealImage } = useImageClipboard(src ?? '');
  const showMenu = canCopy || canRevealInFolder;

  async function openLocalImage(url: string): Promise<void> {
    try {
      await window.electronAPI.openMediaWithDefaultApp({ url });
    } catch (error) {
      toast.error(t(mapIpcErrorToI18nKey(error, { fallback: 'chat.media.openWithAppFailed' })));
    }
  }

  if (imageStatus) {
    const fallbackName = imageFallbackName(src);
    return (
      <ImageMissingPlaceholder
        filename={alt || fallbackName}
        status={imageStatus}
        message={isRemoteSrc && imageStatus !== 'loading' ? t('chat.imageMissing.remote') : undefined}
        onRetry={canRetry ? retry : undefined}
        onOpen={allowLocalFileOpen && src?.startsWith('xdt-file://')
          ? () => void openLocalImage(src)
          : undefined}
      />
    );
  }

  const zoomLabel = alt || t('chat.media.clickToZoom');

  async function handleRevealInFolder(): Promise<void> {
    setMenuPos(null);
    await revealImage();
  }

  async function handleCopyImage(): Promise<void> {
    setMenuPos(null);
    await copyImage();
  }

  const previewSrc = isRemoteSrc && src
    ? toRemoteMediaPreviewUrl(src)
    : src && !documentPreview && !useOriginalSize ? composerImagePreviewUrl(src) : src;
  const inlineSrc =
    isRemoteSrc && previewSrc && remoteRetry.manualRetryToken
      ? toRemoteMediaManualRetryUrl(previewSrc, remoteRetry.manualRetryToken)
      : previewSrc;

  return (
    <>
      <button
        data-chat-image-preview
        type="button"
        aria-label={zoomLabel}
        title={t('chat.media.clickToZoom')}
        disabled={!src}
        style={{ cursor: src ? 'pointer' : undefined, marginTop: insideCarousel ? 0 : 18, marginBottom: insideCarousel ? 0 : 18, padding: 0, border: 0, background: 'transparent', lineHeight: 0 }}
        onClick={() => {
          if (src) onZoom(src);
        }}
        onContextMenu={(e) => {
          if (!showMenu) return;
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
      >
        <ChatLoadingImage
          src={inlineSrc}
          alt={alt ?? ''}
          style={{
            maxWidth: documentPreview ? '100%' : 'min(100%, 50vw, 480px)',
            maxHeight: documentPreview ? '65vh' : 'min(40vh, 420px)',
            height: 'auto',
          }}
          onError={onError}
          {...props}
        />
      </button>
      {showMenu ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) setMenuPos(null);
          }}
        >
          <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
          <DropdownMenuContent align="start" sideOffset={2}>
            {src && <DownloadImageMenuItem src={src} />}
            {src && <MediaSidebarAction menuItem kind="image" src={src} filename={alt} sessionId={sessionId} />}
            {canCopy && (
              <DropdownMenuItem onClick={handleCopyImage}>
                <Copy className="mr-2 h-4 w-4" />
                {t('chat.media.copyImage')}
              </DropdownMenuItem>
            )}
            {canRevealInFolder && (
              <DropdownMenuItem onClick={handleRevealInFolder}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImage')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}

function localKindFromAbsPath(absPath: string, fallback: MarkdownLocalKind): MarkdownLocalKind {
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico)(\?.*)?$/i.test(absPath)) return 'image';
  if (MODEL_EXT_RE.test(absPath)) return 'model';
  return fallback;
}

function FileTargetChip({
  resolvedAbsPath,
  localKind,
  line,
  column,
  onOpen,
  title,
  children,
  sessionId,
}: {
  resolvedAbsPath: string;
  localKind: MarkdownLocalKind;
  line?: number;
  column?: number;
  onOpen: () => void | Promise<void>;
  title?: string;
  children: ReactNode;
  sessionId?: string;
}) {
  const { t } = useTranslation();
  const chipRef = useRef<HTMLElement>(null);
  const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
  const fileCtx = useChatSessionFile();
  const chipRemoteOrigin = isRemoteFileOrigin(fileCtx.origin) ? fileCtx.origin : null;
  const imagePreviewSrc = useMemo(() => {
    if (localKind !== 'image') return null;
    const localUrl = toLocalFileUrl(resolvedAbsPath);
    if (!chipRemoteOrigin) return localUrl;

    const rewritten = rewriteToRemoteMediaOrigin(
      localUrl,
      toRemoteMediaOrigin(fileCtx.origin, fileCtx.workingDir),
    );
    return rewritten === localUrl ? null : rewritten;
  }, [chipRemoteOrigin, fileCtx.origin, fileCtx.workingDir, localKind, resolvedAbsPath]);
  const htmlWithSession =
    !fileCtx.disableFileSidebar && localKind !== 'directory' && isHtmlFilePath(resolvedAbsPath) ? sessionId : undefined;
  const sidebarTargetSessionId = useSidebarTargetSessionId(htmlWithSession);
  const ctxMenu = useFileChipContextMenu({
    fileName: resolvedAbsPath,
    getAbsPath: async () => resolvedAbsPath,
    location: { absPath: resolvedAbsPath, line, column },
    canOpenInBrowser: localKind !== 'directory' && isBrowserOpenablePath(resolvedAbsPath),
    sidebarFileBrowserKind: localKind === 'directory' ? 'directory' : 'file',
    sidebarOpenSessionId: htmlWithSession,
    onViewSource: htmlWithSession ? onOpen : undefined,
  });

  const activate = (event: React.MouseEvent<HTMLElement>) => {
    setImagePreviewOpen(false);
    ctxMenu.onActivate(event, async () => {
      if (htmlWithSession && sidebarTargetSessionId) {
        await openHtmlFileByPreference(sidebarTargetSessionId, resolvedAbsPath, t, fileCtx);
      } else {
        await onOpen();
      }
    });
  };

  return (
    <>
      <code
        data-chat-copy-content
        ref={chipRef}
        role="button"
        tabIndex={0}
        title={title}
        onClick={activate}
        onAuxClick={(event) => { if (event.button === 1) activate(event); }}
        onContextMenu={ctxMenu.onContextMenu}
        onPointerEnter={() => {
          if (imagePreviewSrc) setImagePreviewOpen(true);
        }}
        onPointerLeave={() => setImagePreviewOpen(false)}
        onKeyDown={activateInlineLinkFromKeyboard}
        className={cn(
          'inline rounded-[6px] border-0 px-1 py-0.5',
          'font-mono text-14 align-baseline',
          'bg-[var(--msg-md-inline-code-bg)]',
          'underline underline-offset-2',
          'text-left break-all',
          'transition-colors',
          'cursor-pointer hover:bg-[var(--cmd-palette-item-hover)]',
        )}
      >
        {localKind !== 'directory' && (
          <FileTypeIcon name={resolvedAbsPath} size={14} className="mr-1 inline-block align-[-0.125em]" />
        )}
        {children}
      </code>
      {imagePreviewSrc ? (
        <ImageHoverPreview
          open={imagePreviewOpen}
          anchorRef={chipRef}
          src={imagePreviewSrc}
          alt={basename(resolvedAbsPath)}
        />
      ) : null}
      {ctxMenu.menu}
    </>
  );
}

function ResolvedLocalLink({
  resolvedAbsPath,
  localKind,
  line,
  column,
  href,
  onOpen,
  anchorProps,
  children,
  sessionId,
  showFileIcon = true,
}: {
  resolvedAbsPath: string;
  localKind: MarkdownLocalKind;
  line?: number;
  column?: number;
  href: string;
  onOpen: () => void | Promise<void>;
  anchorProps: Record<string, unknown>;
  children: ReactNode;
  sessionId?: string;
  showFileIcon?: boolean;
}) {
  const { t } = useTranslation();
  const fileCtx = useChatSessionFile();
  const htmlWithSession =
    !fileCtx.disableFileSidebar && localKind !== 'directory' && isHtmlFilePath(resolvedAbsPath) ? sessionId : undefined;
  const sidebarTargetSessionId = useSidebarTargetSessionId(htmlWithSession);
  const ctxMenu = useFileChipContextMenu({
    fileName: resolvedAbsPath,
    getAbsPath: () => resolvedAbsPath,
    location: { absPath: resolvedAbsPath, line, column },
    canOpenInBrowser: localKind !== 'directory' && isBrowserOpenablePath(resolvedAbsPath),
    sidebarFileBrowserKind: localKind === 'directory' ? 'directory' : 'file',
    sidebarOpenSessionId: htmlWithSession,
    onViewSource: htmlWithSession ? onOpen : undefined,
  });

  const activate = (event: React.MouseEvent<HTMLElement>) => ctxMenu.onActivate(event, async () => {
    if (htmlWithSession && sidebarTargetSessionId) {
      await openHtmlFileByPreference(sidebarTargetSessionId, resolvedAbsPath, t, fileCtx);
      return;
    }
    await onOpen();
  });

  return (
    <>
      <a
        href={href}
        className={MARKDOWN_LINK_CLASS}
        onClick={activate}
        onKeyDown={activateInlineLinkFromKeyboard}
        onAuxClick={(event) => { if (event.button === 1) void activate(event); }}
        onContextMenu={ctxMenu.onContextMenu}
        {...anchorProps}
      >
        {showFileIcon && localKind !== 'directory' && nodeToText(children).trim() && (
          <FileTypeIcon name={resolvedAbsPath} size={14} className="mr-1 inline-block align-[-0.125em]" />
        )}
        {children}
      </a>
      {ctxMenu.menu}
    </>
  );
}

function shouldRenderCodeReferenceLabel(target: MarkdownTarget, children: ReactNode): boolean {
  const label = nodeToText(children).trim();
  if (!label || label.includes('\n')) return false;
  if (label === target.href) return true;
  if (target.kind === 'local-candidate' && label === target.originalHref) return true;

  const line = 'line' in target ? target.line : undefined;
  const column = 'column' in target ? target.column : undefined;
  const baseName = basename(target.href);
  if (label === baseName) return true;
  if (line !== undefined) {
    if (label === `${baseName}:${line}`) return true;
    if (column !== undefined && label === `${baseName}:${line}:${column}`) return true;
  }

  const labelPath = splitLocalLineSuffix(label).href;
  if (looksLikeFilePath(labelPath) || looksLikeBareFileReference(labelPath)) return true;

  return false;
}

function isResolvedForTarget(
  resolved: MarkdownTarget | null,
  target: MarkdownTarget,
): resolved is Extract<MarkdownTarget, { kind: 'resolved-local' }> {
  if (target.kind !== 'local-candidate' || resolved?.kind !== 'resolved-local') return false;
  return (
    resolved.href === target.href &&
    resolved.line === target.line &&
    resolved.column === target.column
  );
}

type LocalCandidate = Extract<MarkdownTarget, { kind: 'local-candidate' }>;
type TextPreviewFile = { path: string; name: string; line?: number; fragment?: string };

function* localLinkLookups(
  target: LocalCandidate,
): Generator<string, { result: SmartResolveResult; fragment?: string }, SmartResolveResult> {
  let result = yield target.href;
  if (result.status !== 'none') return { result };
  if (target.documentFallbacks) {
    for (const { href, fragmentStart, knownPath } of markdownDocumentFallbacks(target.href, target.documentFallbacks.files)) {
      if (knownPath) return {
        result: { status: 'unique', absPath: knownPath, kind: 'file' },
        fragment: decodeMarkdownFragment(target.href, fragmentStart),
      };
      result = yield href;
      if (result.status === 'unique' && result.kind !== 'directory') {
        return { result, fragment: decodeMarkdownFragment(target.href, fragmentStart) };
      }
    }
  }
  if (result.status === 'none' && target.attachmentFallback) {
    return { result: { status: 'unique', absPath: target.attachmentFallback, kind: 'file' } };
  }
  return { result };
}

function resolvedLocalFromResult(
  target: LocalCandidate,
  result: SmartResolveResult,
  fragment?: string,
): Extract<MarkdownTarget, { kind: 'resolved-local' }> | null {
  if (result.status !== 'unique') return null;
  return {
    kind: 'resolved-local',
    href: target.href,
    absPath: result.absPath,
    localKind:
      result.kind === 'directory'
        ? 'directory'
        : localKindFromAbsPath(result.absPath, target.localKind),
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.column !== undefined ? { column: target.column } : {}),
    ...(fragment && detectRenderable(result.absPath).kind === 'markdown' ? { fragment } : {}),
  };
}

function cachedLocalLink(target: LocalCandidate, workingDir: string) {
  const lookups = localLinkLookups(target);
  let step = lookups.next();
  while (!step.done) {
    const cached = peekResolveLocalPathSmart(step.value, workingDir);
    if (!cached) return { pendingHref: step.value };
    step = lookups.next(cached);
  }
  return { resolved: resolvedLocalFromResult(target, step.value.result, step.value.fragment) };
}

function useResolvedMarkdownTarget(
  target: MarkdownTarget,
  workingDir: string,
  isStreaming: boolean,
  fromBarePath = false,
): MarkdownTarget {
  const { origin: fileOrigin, disableFileSidebar } = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(fileOrigin) ? fileOrigin : null;
  const remoteHomePath = useRemoteHomePath(
    fileOrigin, workingDir, !isStreaming && target.kind === 'local-candidate' ? target.href : null,
  );

  const remoteAbsPath = useMemo(() => {
    if (isStreaming || target.kind !== 'local-candidate' || !remoteOrigin) return '';
    if (isFileUrlHostHref(target.href, workingDir)) return '';
    if (isHomePath(target.href)) return remoteHomePath?.absPath ?? '';
    return resolveLocalPath(target.href, workingDir) || '';
  }, [isStreaming, target, workingDir, remoteOrigin, remoteHomePath]);

  const [cacheGen, setCacheGen] = useState(0);
  useEffect(() => {
    if (!remoteAbsPath || !remoteOrigin) return;
    const mine = remotePathVerdictKey(remoteOrigin, workingDir, remoteAbsPath);
    return subscribeRemotePathVerdictChange((key) => {
      if (key === mine) setCacheGen((n) => n + 1);
    });
  }, [remoteAbsPath, remoteOrigin, workingDir]);

  const [localResolution, setLocalResolution] = useState<{
    target: MarkdownTarget;
    workingDir: string;
    resolved: ReturnType<typeof resolvedLocalFromResult>;
  } | null>(null);
  const localLink = !isStreaming && !remoteOrigin && target.kind === 'local-candidate'
    ? localResolution?.target === target && localResolution.workingDir === workingDir
      ? localResolution
      : cachedLocalLink(target, workingDir)
    : null;
  const resolveFromCache = (): MarkdownTarget | null => {
    if (isStreaming || target.kind !== 'local-candidate') return null;
    const candidate = target;
    if (remoteOrigin) {
      if (!remoteAbsPath) return null;
      const verdict = peekRemotePathVerdictForRender(remoteOrigin, workingDir, remoteAbsPath);
      const decision = decideRemoteLit(
        verdict, candidate.href, candidate.originalHref, remoteHomePath?.kind,
        fromBarePath && Boolean(candidate.attachmentFallback),
      );
      if (!decision.lit) return null;
      return resolvedLocalFromResult(candidate, {
        status: 'unique',
        absPath: decision.useAttachment ? candidate.attachmentFallback! : remoteAbsPath,
        kind: decision.kind,
      });
    }
    return localLink?.resolved ?? null;
  };

  useEffect(() => {
    if (isStreaming || target.kind !== 'local-candidate') return;
    if (!remoteOrigin) return;
    if (!remoteAbsPath || peekRemotePathVerdict(remoteOrigin, workingDir, remoteAbsPath)) return;
    void verifyRemotePathCached(remoteOrigin, workingDir, remoteAbsPath);
  }, [isStreaming, remoteOrigin, target, workingDir, remoteAbsPath, cacheGen]);

  useEffect(() => {
    if (isStreaming || remoteOrigin || target.kind !== 'local-candidate') return;
    let cancelled = false;
    const resolve = async () => {
      const lookups = localLinkLookups(target);
      let step = lookups.next();
      while (!step.done) {
        const result = peekResolveLocalPathSmart(step.value, workingDir)
          ?? await resolveLocalPathSmartCached(step.value, workingDir);
        if (cancelled) return;
        step = lookups.next(result);
      }
      setLocalResolution({
        target,
        workingDir,
        resolved: resolvedLocalFromResult(target, step.value.result, step.value.fragment),
      });
    };
    void resolve();
    return () => { cancelled = true; };
  }, [isStreaming, remoteOrigin, target, workingDir]);

  const resolved = resolveFromCache();
  if (remoteOrigin && disableFileSidebar && resolved?.kind === 'resolved-local' && resolved.localKind === 'directory') {
    return { kind: 'plain-text', href: resolved.href, reason: 'not-a-target' };
  }
  return isResolvedForTarget(resolved, target) ? resolved : target;
}

async function activateResolvedLocalTarget(
  target: Extract<MarkdownTarget, { kind: 'resolved-local' }>,
  ctx: {
    origin: SessionFileOrigin;
    workingDir: string;
    sidebarTargetSessionId?: string;
    disableFileSidebar?: boolean;
  },
  setLightboxSrc: (src: string) => void,
  setTextLightboxFile: (file: TextPreviewFile | null) => void,
  setModelLightboxPath: (absPath: string | null) => void,
): Promise<void> {
  const remoteOrigin = isRemoteFileOrigin(ctx.origin) ? ctx.origin : null;
  if (target.localKind === 'directory') {
    const rel = toWorkdirRel(ctx.workingDir, target.absPath);
    const { sidebarTargetSessionId } = ctx;
    if (rel && sidebarTargetSessionId) {
      await openDirInSidebarFileBrowser(sidebarTargetSessionId, rel);
      return;
    }
    if (!remoteOrigin) {
      void window.electronAPI.showItemInFolder({ filePath: target.absPath });
      return;
    }
    toast.error(i18n.t(ctx.disableFileSidebar ? 'chat.markdownRenderer.fileUnavailable' : 'chat.remoteFile.dirOutsideWorkdir'));
    return;
  }
  if (target.localKind === 'image') {
    const localUrl = toLocalFileUrl(target.absPath);
    if (!remoteOrigin) {
      setLightboxSrc(localUrl);
      return;
    }
    const rewritten = rewriteToRemoteMediaOrigin(
      localUrl,
      toRemoteMediaOrigin(ctx.origin, ctx.workingDir),
    );
    if (rewritten !== localUrl) {
      setLightboxSrc(rewritten);
      return;
    }
    const cachePath = await fetchChatFileWithToasts(remoteOrigin, ctx.workingDir, target.absPath);
    if (cachePath) setLightboxSrc(toLocalFileUrl(cachePath));
    return;
  }
  if (target.localKind === 'model') {
    if (remoteOrigin) {
      await downloadRemoteChatEntry(remoteOrigin, ctx.workingDir, target.absPath);
      return;
    }
    if (/\.fbx(\?.*)?$/i.test(target.absPath)) {
      void window.electronAPI.showItemInFolder({ filePath: target.absPath });
      return;
    }
    setModelLightboxPath(target.absPath);
    return;
  }
  if (!(await shouldOpenTextLightboxForOrigin(ctx, target.absPath))) return;
  setTextLightboxFile({
    path: target.absPath,
    name: basename(target.absPath),
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.fragment !== undefined ? { fragment: target.fragment } : {}),
  });
}

type PreviewOpenReport = (open: boolean) => void;

function usePreviewOpenCounter(onChange?: PreviewOpenReport): PreviewOpenReport | undefined {
  return useMemo(() => {
    if (!onChange) return undefined;
    let openCount = 0;
    return (open) => {
      openCount += open ? 1 : -1;
      onChange(openCount > 0);
    };
  }, [onChange]);
}

function useReportPreviewOpen(open: boolean, report?: PreviewOpenReport): void {
  useEffect(() => {
    if (!open || !report) return;
    report(true);
    return () => report(false);
  }, [open, report]);
}

function useInlineFilePreviews(sessionId?: string, onPreviewOpenChange?: PreviewOpenReport) {
  const [image, setImage] = useState<string | null>(null);
  const [file, setFile] = useState<TextPreviewFile | null>(null);
  const [model, setModel] = useState<string | null>(null);
  useReportPreviewOpen(Boolean(image || file || model), onPreviewOpenChange);
  const previews = <>
    {image && <ImageLightbox src={image} sessionId={sessionId} onClose={() => setImage(null)} />}
    {file && <TextLightbox filePath={file.path} fileName={file.name} initialLine={file.line} onClose={() => setFile(null)} />}
    {model && <ModelLightbox sessionId={sessionId} source={{ kind: 'local', absPath: model }} onClose={() => setModel(null)} />}
  </>;
  return { previews, setImage, setFile, setModel };
}

export function QuestionReferenceText({ text, onPreviewOpenChange }: { text: string; onPreviewOpenChange?: (open: boolean) => void }) {
  const ctx = useChatSessionFile();
  const { previews, setImage, setFile, setModel } = useInlineFilePreviews(undefined, onPreviewOpenChange);
  return <>
    {splitQuestionReferences(text).map((part, index) => part.href ? (
      <MarkdownTargetLink
        key={index}
        href={part.href}
        workingDir={ctx.workingDir}
        sessionId={ctx.sessionId}
        remoteMediaOrigin={toRemoteMediaOrigin(ctx.origin, ctx.workingDir)}
        isStreaming={false}
        allowPrivilegedLinks
        fromBarePath
        showFileIcon={false}
        anchorProps={{}}
        setLightboxSrc={setImage}
        setTextLightboxFile={setFile}
        setModelLightboxPath={setModel}
      >{part.text}</MarkdownTargetLink>
    ) : part.text)}
    {previews}
  </>;
}

function UnloadedShareMedia({ path, local, sessionId, onPreviewOpenChange }: {
  path: string;
  local: boolean;
  sessionId?: string;
  onPreviewOpenChange?: PreviewOpenReport;
}) {
  const ctx = useChatSessionFile();
  const fileCtx = useMemo(() => local ? { ...ctx, workingDir: '', origin: LOCAL_FILE_ORIGIN } : ctx, [ctx, local]);
  return (
    <ChatSessionFileProvider value={fileCtx}>
      <ShareMediaLink path={path} sessionId={sessionId} onPreviewOpenChange={onPreviewOpenChange} />
    </ChatSessionFileProvider>
  );
}

function ShareMediaLink({ path, sessionId, onPreviewOpenChange }: {
  path: string;
  sessionId?: string;
  onPreviewOpenChange?: PreviewOpenReport;
}) {
  const ctx = useChatSessionFile();
  const { previews, setImage, setFile, setModel } = useInlineFilePreviews(sessionId, onPreviewOpenChange);
  const localKind = localKindFromAbsPath(path, 'text');
  const open = () => activateResolvedLocalTarget(
    { kind: 'resolved-local', href: path, absPath: path, localKind }, ctx, setImage, setFile, setModel,
  );
  return <>
    <ResolvedLocalLink
      resolvedAbsPath={path}
      localKind={localKind}
      href={path}
      onOpen={open}
      anchorProps={{}}
      sessionId={ctx.sessionId}
      showFileIcon={false}
    >{path}</ResolvedLocalLink>
    {previews}
  </>;
}

function readableBareLink(href: string, children: ReactNode): { label: string; github: GithubLinkInfo | null } | null {
  const text = nodeToText(children).trim();
  if (text !== href && `http://${text}` !== href && `https://${text}` !== href) return null;
  const info = describeExternalLink(href);
  if (!info) return null;
  return { label: externalLinkLabel(info), github: info.kind === 'github' ? info : null };
}

type MarkdownClickContext = {
  href: string | undefined;
  workingDir: string;
  sessionId: string | undefined;
  fileSessionId: string | undefined;
  fileWorkingDir: string;
  localConfirmed: boolean | undefined;
  origin: SessionFileOrigin;
  disableFileSidebar: boolean | undefined;
  fileSidebarTargetSessionId: string | undefined;
  allowPrivilegedLinks: boolean;
  fromBarePath: boolean | undefined;
  allowDocumentFragment: boolean;
  localFileRefs: readonly KnownLocalFileRef[] | undefined;
};

type MarkdownClickLifetime = { generation: number; active: number; context?: MarkdownClickContext };

function sameSessionFileOrigin(a: SessionFileOrigin, b: SessionFileOrigin): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'local' || b.kind === 'local') return true;
  if (a.kind === 'ssh' && b.kind === 'ssh') return a.remoteHostId === b.remoteHostId;
  if (a.kind !== 'device' || b.kind !== 'device') return false;
  return a.deviceId === b.deviceId && a.ssh?.sessionId === b.ssh?.sessionId && a.ssh?.remoteHostId === b.ssh?.remoteHostId;
}

function sameKnownLocalFiles(a: readonly KnownLocalFileRef[] | undefined, b: readonly KnownLocalFileRef[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  return (a ?? []).every((file, index) => file.name === b?.[index]?.name && file.path === b?.[index]?.path);
}

function MarkdownTargetLink({
  href,
  children,
  workingDir,
  isStreaming,
  localFileRefs,
  setLightboxSrc,
  setTextLightboxFile,
  setModelLightboxPath,
  anchorProps,
  allowPrivilegedLinks,
  fromBarePath,
  remoteMediaOrigin,
  sessionId,
  showFileIcon,
  githubChip,
  onPreviewOpenChange,
  clickLifetimes,
  clickLifetimeKey,
}: {
  href?: string;
  children: ReactNode;
  workingDir: string;
  isStreaming: boolean;
  localFileRefs?: readonly KnownLocalFileRef[];
  setLightboxSrc: (src: string) => void;
  setTextLightboxFile: (file: TextPreviewFile | null) => void;
  setModelLightboxPath: (absPath: string | null) => void;
  anchorProps: Record<string, unknown>;
  allowPrivilegedLinks: boolean;
  fromBarePath?: boolean;
  showFileIcon?: boolean;
  remoteMediaOrigin?: RemoteMediaOrigin;
  sessionId?: string;
  githubChip?: GithubLinkInfo | null;
  onPreviewOpenChange?: PreviewOpenReport;
  clickLifetimes?: Map<string, MarkdownClickLifetime>;
  clickLifetimeKey?: string;
}) {
  const { t } = useTranslation();
  const openWith = useOpenWithMenu({ sessionId });
  const fileCtx = useChatSessionFile();
  const sidebarTargetSessionId = useSidebarTargetSessionId(sessionId ?? fileCtx.sessionId);
  const fileSidebarTargetSessionId = fileCtx.disableFileSidebar ? undefined : sidebarTargetSessionId;
  const allowDocumentFragment = !fromBarePath && !isRemoteFileOrigin(fileCtx.origin);
  const initialTarget = useMemo(() => {
    const target = classifyMarkdownLinkTarget(href, localFileRefs, allowDocumentFragment);
    return allowPrivilegedLinks ? target : stripPrivilegedMarkdownTarget(target);
  }, [href, localFileRefs, allowPrivilegedLinks, allowDocumentFragment]);
  const target = useResolvedMarkdownTarget(initialTarget, workingDir, isStreaming, fromBarePath);
  const localLifetime = useRef<MarkdownClickLifetime>({ generation: 0, active: 0 });
  const currentLifetime = useRef(localLifetime.current);
  useLayoutEffect(() => {
    let lifetime = clickLifetimes && clickLifetimeKey !== undefined ? clickLifetimes.get(clickLifetimeKey) : undefined;
    if (!lifetime) {
      lifetime = clickLifetimes && clickLifetimeKey !== undefined ? { generation: 0, active: 0 } : localLifetime.current;
      if (clickLifetimes && clickLifetimeKey !== undefined) clickLifetimes.set(clickLifetimeKey, lifetime);
    }
    const previous = lifetime.context;
    if (previous && (previous.href !== href || previous.workingDir !== workingDir || previous.sessionId !== sessionId ||
      previous.fileSessionId !== fileCtx.sessionId || previous.fileWorkingDir !== fileCtx.workingDir ||
      previous.localConfirmed !== fileCtx.localConfirmed || !sameSessionFileOrigin(previous.origin, fileCtx.origin) ||
      previous.disableFileSidebar !== fileCtx.disableFileSidebar || previous.fileSidebarTargetSessionId !== fileSidebarTargetSessionId ||
      previous.allowPrivilegedLinks !== allowPrivilegedLinks || previous.fromBarePath !== fromBarePath ||
      previous.allowDocumentFragment !== allowDocumentFragment || !sameKnownLocalFiles(previous.localFileRefs, localFileRefs))) {
      lifetime.generation += 1;
    }
    lifetime.context = { href, workingDir, sessionId, fileSessionId: fileCtx.sessionId, fileWorkingDir: fileCtx.workingDir, localConfirmed: fileCtx.localConfirmed, origin: fileCtx.origin, disableFileSidebar: fileCtx.disableFileSidebar, fileSidebarTargetSessionId, allowPrivilegedLinks, fromBarePath, allowDocumentFragment, localFileRefs };
    lifetime.active += 1;
    currentLifetime.current = lifetime;
    return () => {
      lifetime.active -= 1;
      if (clickLifetimes && clickLifetimeKey !== undefined) {
        queueMicrotask(() => {
          if (lifetime.active === 0 && clickLifetimes.get(clickLifetimeKey) === lifetime) clickLifetimes.delete(clickLifetimeKey);
        });
      }
    };
  }, [clickLifetimes, clickLifetimeKey, href, workingDir, sessionId, fileCtx.sessionId, fileCtx.workingDir,
    fileCtx.localConfirmed, fileCtx.origin, fileCtx.disableFileSidebar, fileSidebarTargetSessionId,
    allowPrivilegedLinks, fromBarePath, allowDocumentFragment, localFileRefs]);
  const uncheckedBarePath = fromBarePath && (isStreaming || target.kind !== 'local-candidate' ||
    isRemoteFileOrigin(fileCtx.origin) || !isUnrequestedShareHref(target.href, workingDir));
  const openInlineTarget = async (browserTarget?: 'external') => {
    if (target.kind === 'anchor') {
      if (!target.id) return;
      const element = document.getElementById(target.id);
      if (element) element.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else toast.error(t('chat.markdownRenderer.anchorNotFound'));
    } else if (target.kind === 'local-image-url') {
      setLightboxSrc(rewriteToRemoteMediaOrigin(withOpenedShareKey(target.href), remoteMediaOrigin));
    } else if (target.kind === 'local-candidate' && !uncheckedBarePath) {
      const lifetime = currentLifetime.current;
      const generation = ++lifetime.generation;
      const isCurrent = () => lifetime.active > 0 && lifetime.generation === generation;
      try {
        let result: SmartResolveResult;
        let fragment: string | undefined;
        if (isRemoteFileOrigin(fileCtx.origin)) {
          const homeResult = isHomePath(target.href)
            ? await resolveRemoteHomePath(fileCtx.origin, workingDir, target.href)
            : null;
          if (!isCurrent()) return;
          const absPath = isHomePath(target.href)
            ? homeResult?.absPath
            : resolveLocalPath(target.href, workingDir);
          if (!absPath) {
            toast.error(t('chat.markdownRenderer.fileUnavailable'));
            return;
          }
          const { verdict } = await window.electronAPI.fileBrowser.chatStat({
            origin: fileCtx.origin,
            workdir: workingDir,
            absPath,
          });
          if (!isCurrent()) return;
          if (verdict === 'forbidden' || (verdict === 'nonfile' && !target.attachmentFallback)) {
            toast.error(t(verdict === 'forbidden' ? 'chat.remoteFile.forbidden' : 'chat.markdownRenderer.fileUnavailable'));
            return;
          }
          result = verdict === 'nonfile' && target.attachmentFallback
            ? { status: 'unique', absPath: target.attachmentFallback }
            : {
                status: 'unique', absPath,
                kind: verdict === 'unknown' ? homeResult?.kind ?? 'file' : verdict === 'directory' ? 'directory' : 'file',
              };
        } else {
          const lookups = localLinkLookups(target);
          let step = lookups.next();
          while (!step.done) {
            const lookup = await resolveLocalPathSmart(step.value, workingDir, { refresh: true });
            if (!isCurrent()) return;
            step = lookups.next(lookup);
          }
          ({ result, fragment } = step.value);
        }
        if (result.status === 'multiple') {
          toast.error(t('chat.markdownRenderer.duplicateFiles', { count: result.candidates.length }));
          return;
        }
        const resolved = resolvedLocalFromResult(target, result, fragment);
        if (!resolved) {
          toast.error(t('chat.markdownRenderer.fileUnavailable'));
          return;
        }
        if (resolved.localKind !== 'directory' && isHtmlFilePath(resolved.absPath) && fileSidebarTargetSessionId) {
          await openHtmlFileByPreference(
            fileSidebarTargetSessionId, resolved.absPath, t, fileCtx, browserTarget,
          );
        } else {
          await activateResolvedLocalTarget(
            resolved, { ...fileCtx, sidebarTargetSessionId: fileSidebarTargetSessionId },
            src => { if (isCurrent()) setLightboxSrc(src); },
            file => { if (isCurrent()) setTextLightboxFile(file); },
            path => { if (isCurrent()) setModelLightboxPath(path); },
          );
        }
      } catch {
        if (isCurrent()) toast.error(t('chat.markdownRenderer.openLinkFailed'));
      }
    }
  };
  const activate = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (target.kind === 'external') {
      return activateMessageUrl(event, sidebarTargetSessionId, target.href, t, {
        origin: fileCtx.origin,
        sessionId: sessionId ?? fileCtx.sessionId,
      });
    }
    event.preventDefault();
    return openInlineTarget(isSeparateLinkActivation(event) ? 'external' : undefined);
  };
  const inlineMenu = useLinkContextMenu(href ?? '', [{
    label: t('chat.markdownRenderer.openLink'),
    icon: <ArrowUpRight className="mr-2 h-4 w-4" />,
    run: openInlineTarget,
  }]);

  if (target.kind === 'audio') {
    const { normalized, sharePath, shareIsLocal } = markdownImageAddress(target.href, {
      workingDir, allowPrivilegedLinks, remoteMediaOrigin, ownershipPending: Boolean(sessionId) && fileCtx.localConfirmed !== true,
    });
    if (sharePath) return <UnloadedShareMedia path={sharePath} local={shareIsLocal} sessionId={sessionId} onPreviewOpenChange={onPreviewOpenChange} />;
    return normalized ? <InlineXdtAudioPlayer src={rewriteToRemoteMediaOrigin(normalized, remoteMediaOrigin)} sessionId={sessionId} /> : null;
  }

  if (target.kind === 'plain-text') {
    return <span>{children}</span>;
  }

  if (target.kind === 'resolved-local') {
    const openResolvedTarget = () => {
      const lifetime = currentLifetime.current;
      const generation = ++lifetime.generation;
      const isCurrent = () => lifetime.active > 0 && lifetime.generation === generation;
      return activateResolvedLocalTarget(
        target,
        { ...fileCtx, sidebarTargetSessionId: fileSidebarTargetSessionId },
        src => { if (isCurrent()) setLightboxSrc(src); },
        file => { if (isCurrent()) setTextLightboxFile(file); },
        path => { if (isCurrent()) setModelLightboxPath(path); },
      );
    };
    if (fromBarePath || !shouldRenderCodeReferenceLabel(target, children)) {
      return (
        <ResolvedLocalLink
          resolvedAbsPath={target.absPath}
          localKind={target.localKind}
          line={target.line}
          column={target.column}
          href={target.href}
          onOpen={openResolvedTarget}
          anchorProps={anchorProps}
          sessionId={sessionId}
          showFileIcon={showFileIcon}
        >
          {children}
        </ResolvedLocalLink>
      );
    }
    return (
      <FileTargetChip
        resolvedAbsPath={target.absPath}
        localKind={target.localKind}
        line={target.line}
        column={target.column}
        title={target.href}
        onOpen={openResolvedTarget}
        sessionId={sessionId}
      >
        {children}
      </FileTargetChip>
    );
  }

  if (target.kind === 'code-reference' || (target.kind === 'local-candidate' && uncheckedBarePath)) {
    return <span>{children}</span>;
  }

  const prLink =
    allowPrivilegedLinks && target.kind === 'external' ? parsePrLinkUrl(target.href) : null;
  const effectiveSessionId = sessionId ?? fileCtx.sessionId;
  const chip = githubChip && target.kind === 'external' ? githubChip : null;
  const renderAnchor = (prHoverProps?: PrLinkHoverTriggerProps) => (
    <a
      href={target.href}
      className={chip ? GITHUB_LINK_CHIP_CLASS : MARKDOWN_LINK_CLASS}
      onKeyDown={activateInlineLinkFromKeyboard}
      onClick={(event) => {
        prHoverProps?.onDismiss();
        void activate(event);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          prHoverProps?.onDismiss();
          void activate(event);
        }
      }}
      onContextMenu={(e) => {
        prHoverProps?.onDismiss();
        if (target.kind === 'external') openWith.onContextMenu(e, target.href);
        else inlineMenu.onContextMenu(e);
      }}
      {...anchorProps}
      title={prLink ? undefined : (anchorProps.title as string | undefined)}
      onPointerEnter={(event) => {
        (anchorProps.onPointerEnter as ((e: React.PointerEvent<HTMLAnchorElement>) => void) | undefined)?.(event);
        prHoverProps?.onPointerEnter(event);
      }}
      onPointerLeave={(event) => {
        (anchorProps.onPointerLeave as ((e: React.PointerEvent<HTMLAnchorElement>) => void) | undefined)?.(event);
        prHoverProps?.onPointerLeave(event);
      }}
      onPointerDown={(event) => {
        (anchorProps.onPointerDown as ((e: React.PointerEvent<HTMLAnchorElement>) => void) | undefined)?.(event);
        prHoverProps?.onPointerDown(event);
      }}
    >
      {chip ? <GithubLinkChipBody link={chip} sessionId={effectiveSessionId} /> : children}
    </a>
  );

  return (
    <>
    {prLink ? (
      <PrLinkHoverPopover prRef={prLink} sessionId={effectiveSessionId}>
        {(prHoverProps) => renderAnchor(prHoverProps)}
      </PrLinkHoverPopover>
    ) : (
      renderAnchor()
    )}
    {openWith.menu}
    {inlineMenu.menu}
    </>
  );
}

const InsideMarkdownLinkContext = createContext(false);

function InlineCodeWithTarget({
  text,
  children,
  workingDir,
  isStreaming,
  props,
  setLightboxSrc,
  setTextLightboxFile,
  setModelLightboxPath,
  sessionId,
}: {
  text: string;
  children: ReactNode;
  workingDir: string;
  isStreaming: boolean;
  props: Record<string, unknown>;
  setLightboxSrc: (src: string) => void;
  setTextLightboxFile: (file: TextPreviewFile | null) => void;
  setModelLightboxPath: (absPath: string | null) => void;
  sessionId?: string;
}) {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const fileCtx = useChatSessionFile();
  const sidebarTargetSessionId = useSidebarTargetSessionId(fileCtx.disableFileSidebar ? undefined : sessionId ?? fileCtx.sessionId);
  const initialTarget = useMemo(
    () => (insideLink ? null : classifyInlineCodeTarget(text)),
    [insideLink, text],
  );
  const target = useResolvedMarkdownTarget(
    initialTarget ?? { kind: 'plain-text', href: text, reason: 'not-a-target' },
    workingDir,
    isStreaming,
  );

  if (target.kind !== 'resolved-local') {
    const opensOnClick = target.kind === 'local-candidate' && !isStreaming &&
      !isRemoteFileOrigin(fileCtx.origin) && isUnrequestedShareHref(target.href, workingDir);
    return (
      <code className={cn(INLINE_CODE_CLASS, INLINE_CODE_WRAP_CLASS)} {...props}>
        {opensOnClick ? (
          <MarkdownTargetLink
            href={text}
            workingDir={workingDir}
            isStreaming={isStreaming}
            setLightboxSrc={setLightboxSrc}
            setTextLightboxFile={setTextLightboxFile}
            setModelLightboxPath={setModelLightboxPath}
            anchorProps={{}}
            allowPrivilegedLinks
            sessionId={sessionId}
          >
            {children}
          </MarkdownTargetLink>
        ) : children}
      </code>
    );
  }

  return (
    <FileTargetChip
      resolvedAbsPath={target.absPath}
      localKind={target.localKind}
      line={target.line}
      column={target.column}
      title={target.absPath}
      onOpen={() =>
        activateResolvedLocalTarget(
          target,
          { ...fileCtx, sidebarTargetSessionId },
          setLightboxSrc,
          setTextLightboxFile,
          setModelLightboxPath,
        )
      }
      sessionId={sessionId}
    >
      {children}
    </FileTargetChip>
  );
}

const FENCED_CODE_CLASS = 'font-mono text-[length:var(--app-code-font-size)]';

function selectionIntersects(code: HTMLElement | null) {
  const selection = code?.ownerDocument.getSelection();
  if (!code || !selection || selection.isCollapsed) return false;
  for (let index = 0; index < selection.rangeCount; index++) {
    if (selection.getRangeAt(index).intersectsNode(code)) return true;
  }
  return false;
}

function updateFenceText(code: HTMLElement, value: string) {
  const walker = code.ownerDocument.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let text = walker.nextNode() as Text | null;
  while (text) {
    const next = walker.nextNode() as Text | null;
    if (value.startsWith(text.data, offset)) {
      offset += text.length;
      if (!next && offset < value.length) text.appendData(value.slice(offset));
    } else {
      let common = 0;
      while (common < text.length && value[offset + common] === text.data[common]) common++;
      text.replaceData(common, text.length - common, value.slice(offset + common));
      offset = value.length;
    }
    text = next;
  }
  if (!code.firstChild) code.appendChild(code.ownerDocument.createTextNode(value));
}

function FenceCode({ className, children, node: _node, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) {
  const codeRef = useRef<HTMLElement>(null);
  const committed = useRef({ children: null as ReactNode, held: false, key: 0 });
  const [, retry] = useState(0);
  const previous = committed.current;
  const plain = typeof children === 'string';
  const wasPlain = typeof previous.children === 'string';
  const held = (!plain || !wasPlain || previous.held) && selectionIntersects(codeRef.current);
  const key = previous.key + Number(!held && (previous.held || plain !== wasPlain));
  const rendered = held || (plain && wasPlain && key === previous.key) ? previous.children : children;
  const rawProps = props as Record<string, unknown>;
  const viewportHighlightLang =
    typeof rawProps[VIEWPORT_HIGHLIGHT_ATTR] === 'string'
      ? (rawProps[VIEWPORT_HIGHLIGHT_ATTR] as string)
      : typeof _node?.properties?.[VIEWPORT_HIGHLIGHT_PROP] === 'string'
        ? (_node.properties[VIEWPORT_HIGHLIGHT_PROP] as string)
        : undefined;
  useLayoutEffect(() => {
    committed.current = { children: rendered, held, key };
    if ((held || plain) && codeRef.current) updateFenceText(codeRef.current, nodeToText(children));
  }, [children, held, key, plain, rendered]);
  useLayoutEffect(() => {
    const code = codeRef.current;
    if (!held || !code) return;
    const release = () => { if (!selectionIntersects(code)) retry(value => value + 1); };
    code.ownerDocument.addEventListener('selectionchange', release);
    release();
    return () => code.ownerDocument.removeEventListener('selectionchange', release);
  }, [held]);
  useViewportCodeHighlight(
    codeRef,
    plain && !held ? viewportHighlightLang : undefined,
    plain ? children : '',
  );
  return (
    <code key={key} ref={codeRef}
      className={cn(className, FENCED_CODE_CLASS)} {...props}>
      {rendered}
    </code>
  );
}

const MarkdownChunkStart = createContext(0);

function useMessageOffset(offset: number | undefined) {
  const start = useContext(MarkdownChunkStart);
  return offset === undefined ? undefined : start + offset;
}

const fenceComponents: Components = {
  pre: baseComponents.pre,
  code: FenceCode,
};

const FenceMarkdown = memo(ReactMarkdown);
const CLOSED_FENCE: PluggableList = [rehypeFencedCodeMarker, rehypeHighlightShared];
const OPEN_FENCE: PluggableList = [rehypeFencedCodeMarker, rehypeHighlightStreaming];
const REPAIRED_FENCE: PluggableList = [rehypeFencedCodeMarker, [rehypeHighlightStreaming, { syntheticCloser: true }]];

function leadingFence(source: string) {
  const opening = /^(~{3,}|\x60{3,})([\w+-]+)[ \t]*\r?\n/.exec(source);
  if (!opening || !isOrdinaryFenceLanguage(opening[2])) return null;
  const closing = /(?<=\n) {0,3}(~{3,}|\x60{3,})[ \t]*\r?(?=\n|$)/g;
  closing.lastIndex = opening[0].length;
  for (let match; (match = closing.exec(source));) {
    if (match[1][0] === opening[1][0] && match[1].length >= opening[1].length) {
      const suffixStart = /^[ \t\r\n]*$/.test(source.slice(closing.lastIndex)) ? null : closing.lastIndex + 1;
      return { state: 'closed' as const, suffixStart };
    }
  }
  return { state: 'open' as const, suffixStart: null };
}

function splitLeadingFence(chunk: { start: number; content: string }) {
  const fence = leadingFence(chunk.content);
  if (fence?.suffixStart == null) return [{ ...chunk, state: fence?.state }];
  const split = fence.suffixStart;
  return [
    { start: chunk.start, content: chunk.content.slice(0, split), state: fence.state },
    { start: chunk.start + split, content: chunk.content.slice(split), state: undefined },
  ];
}

const PlainTextMarkdownFallback = memo(function PlainTextMarkdownFallback({
  content,
  emitSourceLines,
  sourceLineAnchor,
  startLine,
}: {
  content: string;
  emitSourceLines?: boolean;
  sourceLineAnchor?: number;
  startLine?: number;
}) {
  const chunks = useMemo(
    () =>
      splitPlainTextChunks(
        content,
        undefined,
        emitSourceLines ? sourceLineAnchor : undefined,
        startLine,
      ),
    [content, emitSourceLines, sourceLineAnchor, startLine],
  );
  return (
    <div data-markdown-plain-fallback="true" className="msg-markdown select-text">
      {chunks.map((chunk) => (
        <div
          key={chunk.startLine}
          dir="auto"
          data-source-line={emitSourceLines ? chunk.startLine : undefined}
          className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        >
          {chunk.text}
        </div>
      ))}
    </div>
  );
});

type MarkdownRendererBaseProps = MarkdownRendererProps & { preserveOriginalImage?: boolean };

const MarkdownRendererBase = memo(function MarkdownRendererBase(props: MarkdownRendererBaseProps) {
  const degraded = useMemo(() => shouldDegradeMarkdownToPlainText(props.content), [props.content]);
  if (degraded) {
    return (
      <PlainTextMarkdownFallback
        content={props.content}
        emitSourceLines={props.emitSourceLines}
        sourceLineAnchor={props.sourceLineAnchor}
      />
    );
  }
  return <MarkdownRendererFull {...props} />;
});

const MarkdownRendererFull = memo(function MarkdownRendererFull({
  messageSnapshot,
  messagePart,
  groupMentionSegments,
  preserveGroupMessageLines,
  workingDir,
  content,
  isStreaming = false,
  mediaStreaming,
  streamFadeKey,
  localFileRefs,
  currentSessionId,
  currentSessionTitle,
  allowPrivilegedLinks = true,
  resolveImageSrc,
  resolveInlineAttachment,
  onOpenInlineAttachment,
  readableBareLinks = false,
  emitSourceLines = false,
  remoteMediaOrigin: remoteMediaOriginProp,
  enableDocumentGallery = false,
  preserveOriginalImage = false,
  insideCarousel = false,
  svgPreview = true,
  gallerySection,
  imageCaption,
  galleryMessageKey,
  onPreviewOpenChange,
}: MarkdownRendererBaseProps) {
  const clickLifetimes = useRef(new Map<string, MarkdownClickLifetime>()).current;
  const embeddedMediaStreaming = mediaStreaming ?? isStreaming;
  const throttledContent = content;
  const unclosedSvgBodies = useMemo(
    () => (svgPreview ? unclosedSvgFenceBodies(throttledContent) : []),
    [svgPreview, throttledContent],
  );
  const unclosedSvgBodiesRef = useRef<string[]>([]);
  unclosedSvgBodiesRef.current = unclosedSvgBodies;
  const svgFenceOpen = unclosedSvgBodies.length > 0;
  const messageLayout = useContext(MessageLayoutContext);
  const remarkPlugins = useMemo(() => {
    const plugins = allowPrivilegedLinks ? REMARK_PLUGINS_PRIVILEGED : REMARK_PLUGINS;
    if (preserveGroupMessageLines) return [...plugins, remarkGroupMessageLines];
    const base = messageSnapshot && !isStreaming ? withMessageSnapshot(plugins, messageSnapshot) : plugins;
    return messageLayout && messagePart !== undefined && !isStreaming
      ? [...base, [remarkMessageSlots, messagePart, messageLayout]] as PluggableList : base;
  }, [allowPrivilegedLinks, preserveGroupMessageLines, isStreaming, messageSnapshot, messageLayout, messagePart]);
  const rehypePlugins = useMemo<PluggableList>(() => groupMentionSegments
    ? [...REHYPE_PLUGINS, [rehypeBotGroupMentions, groupMentionSegments]]
    : REHYPE_PLUGINS, [groupMentionSegments]);
  const reducedMotion = useReducedMotion();
  const streamFadeEnabled = useStreamFadeEnabled();
  const streamFade = isStreaming && !reducedMotion && streamFadeEnabled;
  const wordFadeState = useMemo(() => {
    if (!streamFade) return null;
    return getOrCreateWordFadeState(streamFadeKey);
  }, [streamFade, streamFadeKey]);
  useEffect(() => {
    if (!isStreaming) releaseWordFadeState(streamFadeKey);
  }, [isStreaming, streamFadeKey]);
  const repairedContent = useMemo(
    () => (streamFade ? repairStreamingMarkdown(throttledContent) : throttledContent),
    [throttledContent, streamFade],
  );
  const renderedContent = useMemo(
    () => normalizeMarkdownRendererContent(repairedContent, emitSourceLines),
    [repairedContent, emitSourceLines],
  );
  const syntheticCloser = repairedContent.length > throttledContent.length &&
    /^\n?(?:`{3,}|~{3,})$/.test(repairedContent.slice(throttledContent.length));
  const streamingChunks = useMemo(
    () =>
      !emitSourceLines && isStreaming
        ? splitStreamingMarkdownChunks(renderedContent).flatMap(splitLeadingFence)
        : [{ start: 0, content: renderedContent, state: undefined }],
    [emitSourceLines, isStreaming, renderedContent],
  );
  const tail = streamingChunks[streamingChunks.length - 1];
  const messageKey = JSON.stringify([currentSessionId, streamFadeKey, galleryMessageKey, gallerySection]);
  const lastFence = useRef<{ key: string; start: number; source: string; streaming: boolean } | null>(null);
  const previous = lastFence.current;
  const finalFence = !isStreaming && !emitSourceLines && previous?.key === messageKey &&
    (previous.source === content || (previous.streaming && content.startsWith(previous.source))) &&
    !/\[\^|\]:/.test(renderedContent.slice(0, previous.start))
    ? leadingFence(renderedContent.slice(previous.start)) : null;
  const retained = !messageLayout && finalFence?.suffixStart === null ? previous : null;
  useLayoutEffect(() => {
    const live = isStreaming && tail.content.length >= DEFER_STREAMING_CODE_LENGTH && tail.state;
    lastFence.current = live || retained
      ? { key: messageKey, start: live ? tail.start : retained!.start, source: content, streaming: isStreaming } : null;
  }, [isStreaming, emitSourceLines, tail, retained, messageKey, content]);
  const [lightbox, setLightbox] = useState<{
    src: string;
    galleryTarget?: string;
    galleryOccurrence?: GalleryOccurrence;
    caption?: string;
  } | null>(null);
  const setLightboxSrc = useCallback((src: string | null) => setLightbox(src ? { src } : null), []);
  const occurrenceSourceRef = useRef({
    section: gallerySection,
    rendered: repairedContent,
    preserveLineCount: emitSourceLines,
  });
  occurrenceSourceRef.current = {
    section: gallerySection,
    rendered: repairedContent,
    preserveLineCount: emitSourceLines,
  };
  const clickedOccurrence = useCallback((target: string, offset: number | undefined) => {
    const { section, rendered, preserveLineCount } = occurrenceSourceRef.current;
    if (offset === undefined || section === undefined) return undefined;
    const index = markdownImageOccurrence(rendered, target, offset, preserveLineCount);
    return index === undefined ? undefined : { section, index };
  }, []);
  const sessionFileCtx = useChatSessionFile();
  const { t } = useTranslation();
  const remoteDeviceImageText = t('chat.imageMissing.remote');
  const inlineAttachmentLoadingText = resolveInlineAttachment ? t('bots.groupChat.files.loading') : '';
  const inlineAttachmentUnavailableText = resolveInlineAttachment ? t('bots.groupChat.files.unavailable') : '';
  const remoteMediaOrigin = useMemo(
    () =>
      remoteMediaOriginProp !== undefined
        ? remoteMediaOriginProp
        : currentSessionId
          ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir)
          : undefined,
    [remoteMediaOriginProp, currentSessionId, sessionFileCtx],
  );
  const resolveMediaInWorkspace = Boolean(currentSessionId) && allowPrivilegedLinks && sessionFileCtx.localConfirmed === true;
  const [textLightboxFile, setLocalTextLightboxFile] = useState<TextPreviewFile | null>(null);
  const previewHost = useFilePreviewLightbox();
  const sharedPreviewHost = currentSessionId && currentSessionId === sessionFileCtx.sessionId
    && sessionFileCtx.localConfirmed && sessionFileCtx.origin.kind === 'local'
    && workingDir === sessionFileCtx.workingDir && !remoteMediaOrigin && !onPreviewOpenChange
    ? previewHost : null;
  const activeFileOpener = useRef<((file: typeof textLightboxFile) => void) | null>(null);
  const sessionFileCtxRef = useRef(sessionFileCtx);
  sessionFileCtxRef.current = sessionFileCtx;
  const setTextLightboxFile = useCallback((file: typeof textLightboxFile): void => {
    if (activeFileOpener.current !== setTextLightboxFile) return;
    if (file && sharedPreviewHost && toWorkdirRel(workingDir ?? '', file.path)) {
      sharedPreviewHost.open({
        kind: 'document', sessionId: currentSessionId, filePath: file.path,
        fileName: file.name, initialLine: file.line, initialFragment: file.fragment, file: sessionFileCtxRef.current,
      });
    } else {
      setLocalTextLightboxFile(file);
    }
  }, [sharedPreviewHost, currentSessionId, workingDir]);
  useLayoutEffect(() => {
    activeFileOpener.current = setTextLightboxFile;
    return () => { activeFileOpener.current = null; };
  }, [setTextLightboxFile]);
  const [modelLightboxPath, setModelLightboxPath] = useState<string | null>(null);
  const previewOpen = Boolean(lightbox || textLightboxFile || modelLightboxPath);
  useReportPreviewOpen(previewOpen, onPreviewOpenChange);
  const components = useMemo<Components>(
    () => ({
      ...baseComponents,
      ...(messageLayout && messagePart !== undefined ? { span: MessageSpan } : {}),
      ...(emitSourceLines ? makeSourceLineWrappers() : {}),
      pre: function MarkdownPre({ children, node, ...props }) {
        const sourceOffset = useMessageOffset(node?.position?.start.offset);
        const lineAttr = emitSourceLines ? lineAttrFor(node) : {};
        const firstChild = Array.isArray(children) ? children[0] : children;
        if (!insideCarousel && isCarouselCodeChild(firstChild)) {
          const codeChildren = (firstChild as { props: { children?: ReactNode } }).props.children;
          const raw = nodeToText(codeChildren);
          const carouselOffset = sourceOffset ?? 0;
          const fallback = (
            <CodeBlockPre {...props} {...lineAttr}>
              {children}
            </CodeBlockPre>
          );
          return (
            <MarkdownCarouselBlock
              raw={raw}
              sourceLine={lineAttr['data-source-line']}
              fallback={fallback}
              renderSlide={(slideMarkdown, slideIndex) => (
                <MarkdownRendererBase
                  workingDir={workingDir}
                  content={slideMarkdown}
                  isStreaming={false}
                  mediaStreaming={embeddedMediaStreaming}
                  localFileRefs={localFileRefs}
                  currentSessionId={currentSessionId}
                  currentSessionTitle={currentSessionTitle}
                  allowPrivilegedLinks={allowPrivilegedLinks}
                  resolveImageSrc={resolveImageSrc}
                  remoteMediaOrigin={remoteMediaOriginProp}
                  enableDocumentGallery={enableDocumentGallery}
                  gallerySection={
                    gallerySection !== undefined
                      ? `${gallerySection}\u0000carousel:${carouselOffset}:${slideIndex}`
                      : undefined
                  }
                  insideCarousel
                  svgPreview={svgPreview}
                  onPreviewOpenChange={onPreviewOpenChange}
                />
              )}
            />
          );
        }
        if (isMermaidCodeChild(firstChild)) {
          const codeChildren = (firstChild as { props: { children?: ReactNode } }).props.children;
          const raw = nodeToText(codeChildren);
          return <MarkdownMermaidBlock raw={raw} streaming={isStreaming} />;
        }
        if (svgPreview && isSvgCodeChild(firstChild)) {
          const codeChildren = (firstChild as { props: { children?: ReactNode } }).props.children;
          const raw = nodeToText(codeChildren);
          const open = svgFenceOpen && unclosedSvgBodiesRef.current.some((body) => body.trimEnd() === raw.trimEnd());
          return <MarkdownSvgBlock raw={raw} open={open} />;
        }
        const basePre = baseComponents.pre;
        return basePre
          ? (basePre as unknown as (p: Record<string, unknown>) => ReactNode)({
              node,
              children,
              ...props,
              ...lineAttr,
            })
          : (
              <CodeBlockPre {...props} {...lineAttr}>
                {children}
              </CodeBlockPre>
            );
      },
      img: function MarkdownImage({ src, alt, node, ...props }) {
        const rawLocalSrc = node?.properties?.[RAW_LOCAL_IMAGE_SRC_PROP];
        const rawTarget = node?.properties?.[RAW_IMAGE_TARGET_PROP];
        const imageProps = { ...props };
        delete (imageProps as Record<string, unknown>)[RAW_LOCAL_IMAGE_SRC_PROP];
        delete (imageProps as Record<string, unknown>)[RAW_IMAGE_TARGET_PROP];
        const galleryTarget =
          (currentSessionId || enableDocumentGallery) && typeof rawTarget === 'string' && rawTarget
            ? rawTarget
            : undefined;
        const sourceOffset = useMessageOffset(node?.position?.start.offset);
        if (resolveImageSrc) {
          const resolved = typeof src === 'string' && src ? resolveImageSrc(src) : null;
          return resolved ? (
            <LightboxImage
              streaming={false}
              sessionId={currentSessionId}
              src={resolved}
              alt={alt}
              onZoom={setLightboxSrc}
              documentPreview={enableDocumentGallery}
              useOriginalSize={preserveOriginalImage}
              insideCarousel={insideCarousel}
              {...imageProps}
            />
          ) : null;
        }
        const writtenSrc = typeof rawLocalSrc === 'string' ? rawLocalSrc : src;
        return (
          <WorkspaceMediaSrc
            src={writtenSrc}
            workingDir={workingDir}
            enabled={resolveMediaInWorkspace}
            streaming={embeddedMediaStreaming}
          >
            {(localSrc) => {
              const { normalized, mediaOrigin, sharePath, shareIsLocal } = markdownImageAddress(localSrc, {
                workingDir,
                allowPrivilegedLinks,
                remoteMediaOrigin,
                ownershipPending: Boolean(currentSessionId) && sessionFileCtx.localConfirmed !== true,
              });
              if (!allowPrivilegedLinks && !normalized) return alt || null;
              if (sharePath) return <UnloadedShareMedia path={sharePath} local={shareIsLocal} sessionId={currentSessionId} onPreviewOpenChange={onPreviewOpenChange} />;
              if (isManagedMarkdownVideoUrl(normalized)) {
                return (
                  <ChatVideoView
                    src={rewriteToRemoteMediaOrigin(normalized, mediaOrigin)}
                    filename={markdownMediaFilename(normalized, alt)}
                    variant="tool-output"
                    sessionId={currentSessionId}
                  />
                );
              }
              if (mediaOrigin && !normalized) {
                return (
                  <ImageMissingPlaceholder
                    filename={alt || imageFallbackName(localSrc)}
                    status="unavailable"
                    message={remoteDeviceImageText}
                  />
                );
              }
              return (
                <LightboxImage
                  streaming={isStreaming}
                  sessionId={currentSessionId}
                  src={normalized ? rewriteToRemoteMediaOrigin(normalized, mediaOrigin) : normalized}
                  alt={alt}
                  onZoom={(clicked) =>
                    setLightbox({
                      src: clicked,
                      galleryTarget,
                      galleryOccurrence: galleryTarget ? clickedOccurrence(galleryTarget, sourceOffset) : undefined,
                      caption: imageCaption,
                    })}
                  documentPreview={enableDocumentGallery}
                  useOriginalSize={preserveOriginalImage}
                  insideCarousel={insideCarousel}
                  {...imageProps}
                  allowLocalFileOpen={resolveMediaInWorkspace && !mediaOrigin}
                />
              );
            }}
          </WorkspaceMediaSrc>
        );
      },
      code: ({ className, children, node, ...props }) => {
        const isFencedCode = node?.properties?.[FENCED_CODE_PROP] !== undefined;
        const isInline = !isFencedCode && !className;
        if (!isInline) {
          return <FenceCode className={className} {...props}>{children}</FenceCode>;
        }
        const text = nodeToText(children);
        const safeProps = omitMarkdownInternalProps(props as Record<string, unknown>);
        if (!allowPrivilegedLinks) {
          return (
            <code className={cn(INLINE_CODE_CLASS, INLINE_CODE_WRAP_CLASS)} {...safeProps}>
              {children}
            </code>
          );
        }
        return (
          <InlineCodeWithTarget
            text={text}
            workingDir={workingDir}
            isStreaming={isStreaming}
            props={safeProps}
            setLightboxSrc={setLightboxSrc}
            setTextLightboxFile={setTextLightboxFile}
            setModelLightboxPath={setModelLightboxPath}
            sessionId={currentSessionId}
          >
            {children}
          </InlineCodeWithTarget>
        );
      },
      a: ({ children, href, ...props }) => {
        const sourceOffset = useMessageOffset(props.node?.position?.start.offset);
        const rawProps = props as Record<string, unknown>;
        const fromBarePath = BARE_PATH_ATTR in rawProps;
        const rawLocalHref = rawProps[RAW_LOCAL_LINK_HREF_PROP];
        const safeProps = omitMarkdownInternalProps(rawProps);
        delete safeProps[BARE_PATH_ATTR];
        delete safeProps[RAW_LOCAL_LINK_HREF_PROP];
        const inlineAttachmentId = resolveInlineAttachment ? parseBotGroupAttachmentLinkHref(href) : null;
        if (inlineAttachmentId !== null) {
          const info = resolveInlineAttachment?.(inlineAttachmentId);
          if (!info) return <span>{children}</span>;
          const hasLabel = nodeToText(children).trim().length > 0;
          if (info.state === 'loading') {
            return (
              <span
                role="status"
                data-testid="markdown-inline-attachment"
                data-attachment-id={inlineAttachmentId}
                data-state="loading"
                title={`${info.name} · ${inlineAttachmentLoadingText}`}
                className="inline-flex items-baseline gap-1 text-[var(--text-tertiary)]"
              >
                <Spinner size={12} aria-hidden className="inline-block shrink-0 align-[-0.125em]" />
                <span>{children}</span>
              </span>
            );
          }
          const unavailable = info.state === 'unavailable';
          return (
            <button
              type="button"
              data-testid="markdown-inline-attachment"
              data-attachment-id={inlineAttachmentId}
              data-state={unavailable ? 'unavailable' : 'ready'}
              title={unavailable ? `${info.name} · ${inlineAttachmentUnavailableText}` : info.name}
              onClick={(event) => {
                event.stopPropagation();
                onOpenInlineAttachment?.(inlineAttachmentId, event.currentTarget);
              }}
              className={cn(
                'inline appearance-none rounded-sm border-0 bg-transparent p-0 text-left text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                MARKDOWN_LINK_CLASS,
                unavailable && 'decoration-dashed text-[var(--text-secondary)]',
              )}
            >
              {hasLabel && (
                <FileTypeIcon name={info.name} size={14} className="mr-1 inline-block align-[-0.125em]" />
              )}
              {children}
            </button>
          );
        }
        const targetHref =
          allowPrivilegedLinks && typeof rawLocalHref === 'string' ? rawLocalHref : href;
        if (allowPrivilegedLinks && href != null && hasDeepLinkPathPrefix(href, 'session-card/')) {
          const parsed = parseSessionCardHref(href);
          if (parsed) {
            return (
              <SessionHandoffCard
                {...parsed}
                dispatcherSessionId={currentSessionId}
                dispatcherTitle={currentSessionTitle}
              />
            );
          }
        }
        const settingsTarget = allowPrivilegedLinks && href ? parseSettingsNavigationUrl(href) : null;
        if (settingsTarget) return <SettingsLinkChip target={settingsTarget} />;
        if (allowPrivilegedLinks && href != null && (hasDeepLinkPathPrefix(href, 'session/') || hasDeepLinkPathPrefix(href, 'group-thread/'))) {
          const childrenText = nodeToText(children).trim();
          return (
            <SessionLinkChip
              href={href}
              label={childrenText && childrenText !== href ? childrenText : undefined}
            />
          );
        }
        if (allowPrivilegedLinks && href != null && hasDeepLinkPathPrefix(href, 'project/')) {
          const childrenText = nodeToText(children).trim();
          return (
            <ProjectLinkChip
              href={href}
              label={childrenText && childrenText !== href ? childrenText : undefined}
            />
          );
        }
        const bare = readableBareLinks && href ? readableBareLink(href, children) : null;
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <MarkdownTargetLink
              href={targetHref}
              workingDir={workingDir}
              isStreaming={isStreaming}
              clickLifetimes={clickLifetimes}
              clickLifetimeKey={JSON.stringify([messageKey, targetHref, sourceOffset])}
              localFileRefs={localFileRefs}
              setLightboxSrc={setLightboxSrc}
              setTextLightboxFile={setTextLightboxFile}
              setModelLightboxPath={setModelLightboxPath}
              anchorProps={bare ? { ...safeProps, title: href } : safeProps}
              githubChip={bare?.github}
              allowPrivilegedLinks={allowPrivilegedLinks}
              fromBarePath={fromBarePath}
              remoteMediaOrigin={remoteMediaOrigin}
              sessionId={currentSessionId}
              onPreviewOpenChange={onPreviewOpenChange}
            >
              {bare ? bare.label : children}
            </MarkdownTargetLink>
          </InsideMarkdownLinkContext.Provider>
        );
      },
    }),
    [
      workingDir,
      localFileRefs,
      messageKey,
      clickLifetimes,
      isStreaming,
      emitSourceLines,
      currentSessionId,
      currentSessionTitle,
      allowPrivilegedLinks,
      resolveImageSrc,
      resolveInlineAttachment,
      onOpenInlineAttachment,
      inlineAttachmentLoadingText,
      inlineAttachmentUnavailableText,
      readableBareLinks,
      remoteMediaOrigin,
      remoteMediaOriginProp,
      resolveMediaInWorkspace,
      embeddedMediaStreaming,
      imageCaption,
      enableDocumentGallery,
      preserveOriginalImage,
      gallerySection,
      insideCarousel,
      onPreviewOpenChange,
      clickedOccurrence,
      setLightboxSrc,
      setTextLightboxFile,
      sessionFileCtx.localConfirmed,
      remoteDeviceImageText,
      messageLayout,
      messagePart,
      svgFenceOpen,
      svgPreview,
    ],
  );
  const markdownRootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (isStreaming && markdownRootRef.current) assignStreamingHeadingIds(markdownRootRef.current);
  }, [isStreaming, renderedContent]);
  const baseUrlTransform = resolveImageSrc
    ? allowlistedImageUrlTransform
    : allowPrivilegedLinks ? trustedUrlTransform : previewSafeUrlTransform;
  const urlTransform = useMemo<UrlTransform>(() => {
    if (!resolveInlineAttachment) return baseUrlTransform;
    return (url, key, node) => {
      if (key === 'href' && parseBotGroupAttachmentLinkHref(url)) return url.trim();
      return baseUrlTransform(url, key, node);
    };
  }, [baseUrlTransform, resolveInlineAttachment]);

  return (
    <div ref={markdownRootRef} className="msg-markdown select-text">
      {(retained ? [
        { start: -1, content: renderedContent.slice(0, retained.start), state: undefined },
        { start: retained.start, content: renderedContent.slice(retained.start), state: finalFence?.state },
      ] : streamingChunks).map((chunk, index) => {
        const state = chunk.state;
        if (state) return <FenceMarkdown key={messageKey + ':' + chunk.start}
          rehypePlugins={isStreaming && chunk === tail && syntheticCloser ? REPAIRED_FENCE
            : isStreaming && state === 'open' ? OPEN_FENCE : CLOSED_FENCE}
          components={fenceComponents} skipHtml>{state === 'open' ? chunk.content : chunk.content.trimEnd()}</FenceMarkdown>;
        if (isStreaming) return (
          <MarkdownChunkStart.Provider key={chunk.start} value={chunk.start}>
            <StreamingMarkdownChunk
              sourceKey={String(chunk.start)}
              content={chunk.content}
              remarkPlugins={remarkPlugins}
              rehypePlugins={syntheticCloser && index === streamingChunks.length - 1
                ? REPAIRED_FENCE_PLUGINS : STREAMING_REHYPE_PLUGINS}
              components={components}
              urlTransform={urlTransform}
              wordFadeState={wordFadeState}
              emitSourceLines={emitSourceLines}
              wholeDocument={streamingChunks.length === 1}
            />
          </MarkdownChunkStart.Provider>
        );
        return chunk.content ? (
          <MarkdownChunkStart.Provider key="document" value={0}>
            <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins}
              components={components} urlTransform={urlTransform} skipHtml>{chunk.content}</ReactMarkdown>
            {retained && chunk.content.trim() ? '\n' : null}
          </MarkdownChunkStart.Provider>
        ) : null;
      })}
      {lightbox && (
        <ImageLightbox
          src={lightbox.src}
          sessionId={currentSessionId}
          galleryTarget={lightbox.galleryTarget}
          galleryOccurrence={lightbox.galleryOccurrence}
          caption={lightbox.caption}
          enableGallery={lightbox.galleryTarget !== undefined}
          onClose={() => setLightbox(null)}
        />
      )}
      {textLightboxFile && (
        <TextLightbox
          filePath={textLightboxFile.path}
          fileName={textLightboxFile.name}
          initialLine={textLightboxFile.line}
          initialFragment={textLightboxFile.fragment}
          onClose={() => setLocalTextLightboxFile(null)}
        />
      )}
      {modelLightboxPath && (
        <ModelLightbox
          sessionId={currentSessionId}
          source={{ kind: 'local', absPath: modelLightboxPath }}
          onClose={() => setModelLightboxPath(null)}
        />
      )}
    </div>
  );
});

export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  return <MessageMarkdown key={JSON.stringify([props.currentSessionId, props.streamFadeKey, props.galleryMessageKey])} {...props} />;
});

function MessageMarkdown(incoming: MarkdownRendererProps) {
  const { t } = useTranslation();
  const instanceKey = useId();
  const sessionFileCtx = useChatSessionFile();
  const streaming = incoming.isStreaming ?? false;
  const reducedMotion = useReducedMotion();
  const streamFadeEnabled = useStreamFadeEnabled();
  const degradedPlainText = useMemo(
    () => shouldDegradeMarkdownToPlainText(incoming.content),
    [incoming.content],
  );
  const reveal = useStreamingReveal(incoming.content, streaming && !degradedPlainText, !reducedMotion && streamFadeEnabled,
    content => endsWithLongOpenFence(content, DEFER_STREAMING_CODE_LENGTH));
  const source = reveal.text;
  const onPreviewOpenChange = usePreviewOpenCounter(incoming.onPreviewOpenChange);
  const props = useMemo(
    () => ({ ...incoming, onPreviewOpenChange, ...(reveal.draining ? { isStreaming: true } : {}) }),
    [incoming, reveal.draining, onPreviewOpenChange],
  );
  const section = (partKey: number, nodeId?: string) =>
    props.galleryMessageKey === undefined ? undefined : replySectionId(props.galleryMessageKey, partKey, nodeId);
  const resolveMediaFor = (raw: string, kind: 'image' | 'video' | 'audio', render: (src: string, remote: boolean) => ReactNode): ReactNode => {
    const allowPrivilegedLinks = props.allowPrivilegedLinks !== false;
    const resolveInWorkspace = Boolean(props.currentSessionId) && allowPrivilegedLinks && sessionFileCtx.localConfirmed === true;
    return (
      <WorkspaceMediaSrc src={raw} workingDir={props.workingDir} enabled={resolveInWorkspace} streaming={props.isStreaming ?? false}>
        {(localSrc = raw) => {
          const { normalized, mediaOrigin, sharePath, shareIsLocal } = markdownImageAddress(localSrc, {
            workingDir: props.workingDir,
            allowPrivilegedLinks,
            remoteMediaOrigin: props.currentSessionId ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir) : undefined,
            ownershipPending: Boolean(props.currentSessionId) && sessionFileCtx.localConfirmed !== true,
          });
          if (sharePath) return <UnloadedShareMedia path={sharePath} local={shareIsLocal} sessionId={props.currentSessionId} onPreviewOpenChange={props.onPreviewOpenChange} />;
          if (!normalized) return null;
          const playable = kind === 'audio' ? normalized.replace(/^xdt-file:/, 'xdt-audio:') : normalized;
          return render(rewriteToRemoteMediaOrigin(playable, mediaOrigin), Boolean(mediaOrigin));
        }}
      </WorkspaceMediaSrc>
    );
  };
  const renderMediaFor = (partKey: number) => (node: RichNode, options?: RichMediaRenderOptions) => {
    if (node.kind === 'image') return <MarkdownRendererBase {...props} content={richMarkdown(node) ?? ''} isStreaming={false} mediaStreaming={props.isStreaming ?? false} gallerySection={section(partKey, node.id)} imageCaption={richString(node, 'caption').trim()} preserveOriginalImage={options?.preserveOriginal} />;
    const raw = richMediaSource(node);
    if (!raw) return null;
    if (node.kind === 'video' && youtubeVideo(raw)) return <VideoSitePreview src={raw} title={richString(node, 'alt', 'YouTube')} />;
    return resolveMediaFor(raw, node.kind === 'audio' ? 'audio' : 'video', (src, remote) =>
      node.kind === 'audio' ? <InlineXdtAudioPlayer src={src} sessionId={props.currentSessionId} /> : <ChatVideoView src={src} filename={richString(node, 'alt', 'video')} variant="tool-output" sessionId={remote ? props.currentSessionId : undefined} />);
  };
  const parts = useMemo(() => {
    if (degradedPlainText) return degradedAnswerParts(source, props.renderRichAnswers, props.emitSourceLines);
    return props.renderRichAnswers ? splitRichAnswer(source) : [];
  }, [source, props.renderRichAnswers, props.emitSourceLines, degradedPlainText]);
  if (!degradedPlainText && parts.every(part => part.kind === 'markdown')) return <MarkdownRendererBase {...props} content={source}
    messagePart={props.renderRichAnswers ? 0 : undefined} gallerySection={section(0)} />;
  const children = parts.map(part => part.kind === 'plain'
    ? <PlainTextMarkdownFallback key={part.key} content={part.source} startLine={part.startLine}
        emitSourceLines={props.emitSourceLines} sourceLineAnchor={props.sourceLineAnchor} />
    : part.kind === 'rich-overflow'
    ? <div key={part.kind} className="rich-answer-caption" data-chat-copy-exclude>
        <span role="status">{t('richAnswer.incomplete')}</span>{' '}
        <button type="button" className="underline" onClick={async () => {
          try {
            await navigator.clipboard.writeText(source);
            toast.success(t('chat.messageActionBar.copied'));
          } catch {
            toast.error(t('chat.media.copyFailed'));
          }
        }}>{t('chat.messageActionBar.copy')}</button>
      </div>
    : part.kind === 'draft'
    ? <DraftFrameCard key={part.key} title={part.draft?.title} width={part.draft?.width} align={part.draft?.align} rawBody={part.source}>
        <MarkdownRendererBase {...props} content={part.source} isStreaming={!part.complete && props.isStreaming} mediaStreaming={props.isStreaming ?? false} streamFadeKey={`${props.streamFadeKey}:${part.key}`} gallerySection={section(part.key)} />
      </DraftFrameCard>
    : part.kind === 'rich'
    ? <RichAnswer renderMedia={renderMediaFor(part.key)} resolveImage={(raw, render) => resolveMediaFor(raw, 'image', render)} key={part.key} source={part.source} complete={part.complete || !props.isStreaming}
        stateKey={`${props.streamFadeKey ?? instanceKey}:${part.key}`}
        renderMarkdown={(content, id) => <MarkdownRendererBase {...props} svgPreview={false} content={content} streamFadeKey={`${props.streamFadeKey}:${part.key}:${id}`} gallerySection={section(part.key, id)} />} />
    : <MarkdownRendererBase {...props} key={part.key} messagePart={part.key} content={part.source} isStreaming={!part.complete && props.isStreaming} mediaStreaming={props.isStreaming ?? false} streamFadeKey={`${props.streamFadeKey}:${part.key}`} gallerySection={section(part.key)} />);
  if (parts.length === 1 && parts[0].kind === 'plain') return children[0];
  return <div className="rich-answer-body">{children}</div>;
}
