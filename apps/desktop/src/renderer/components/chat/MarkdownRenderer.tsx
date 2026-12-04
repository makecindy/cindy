import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import { parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { describeExternalLink, externalLinkLabel } from '@cindy/maker-shared/external-link';
import { GITHUB_LINK_CHIP_CLASS, GithubLinkChipBody, type GithubLinkInfo } from './GithubLinkChip';
import { SettingsLinkChip } from './SettingsLinkChip';
import '@/styles/chatContentDirection.css';
import { VideoSitePreview } from './VideoSitePreview';
import { youtubeVideo } from '@cindy/maker-shared/rich-answer';
import { splitRichAnswer, richMediaSource, richMarkdown, richString, type RichNode } from '@cindy/maker-shared/rich-answer';
import { RichAnswer } from './RichAnswer';
import { WorkspaceMediaSrc } from './useWorkspaceMediaPath';
/**
 * MarkdownRenderer
 * ---------------------------------------------------------------------------
 * Wraps react-markdown with remark-gfm and rehype-highlight.
 *
 * F-MSG-2: Markdown rendering with code highlighting
 * - Code blocks: JetBrains Mono, Card bg + Board border + 12px radius
 * - Inline code: Stone bg + 4px padding + 6px radius
 * - GFM tables, lists, bold, italic, links
 * - HTML tags filtered (no <script>); safe single <img> tags are normalized
 *   into Markdown image nodes before HTML filtering.
 */

import { Tip } from '@/components/ui/tooltip';
import { useImageLoadFailure } from './useImageLoadFailure';
import { ChatLoadingImage } from './ChatLoadingImage';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { CHAT_CODE_CLASS, CHAT_CODE_SURFACE_CLASS, CHAT_ICON_BUTTON_CLASS } from './chatChrome';
import { createElement, memo, useId, useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo, isValidElement, type HTMLAttributes, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkGroupMessageLines } from './remarkGroupMessageLines';
import { remarkUnicodeListMarkers } from './remarkUnicodeListMarkers';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkMath from 'remark-math';
import { rehypeHighlightShared } from './rehypeHighlightShared';
import rehypeKatex from 'rehype-katex';
import rehypeSlug from 'rehype-slug';
import 'katex/dist/katex.min.css';
import remarkTruncateCjkUrls from './remarkTruncateCjkUrls';
import remarkStrictInlineMath from './remarkStrictInlineMath';
import { normalizeDisplayMathFences } from './normalizeDisplayMath';
import { normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
import remarkLocalPathLinks, { BARE_PATH_ATTR } from './remarkLocalPathLinks';
import remarkHtmlImages from './remarkHtmlImages';
import remarkBareSpaceLocalImages from './remarkBareSpaceLocalImages';
import remarkPreserveRawLocalDestinations, {
  RAW_IMAGE_TARGET_PROP,
  RAW_LOCAL_IMAGE_SRC_PROP,
  RAW_LOCAL_LINK_HREF_PROP,
} from './remarkPreserveRawLocalDestinations';
import { replySectionId, type GalleryOccurrence } from './ImageGalleryContext';
import { markdownImageOccurrence } from './markdownImageTargets';
import remarkSessionLinks from './remarkSessionLinks';
import { rehypeMathBlockMarker } from './rehypeMathBlockMarker';
import { FENCED_CODE_PROP, rehypeFencedCodeMarker } from './rehypeFencedCodeMarker';
import {
  getOrCreateWordFadeState,
  releaseWordFadeState,
} from './rehypeStreamWordFade';
import { repairStreamingMarkdown } from './repairStreamingMarkdown';
import { StreamingMarkdownChunk } from './StreamingMarkdownChunk';
import { splitStreamingMarkdownChunks } from './streamingMarkdownChunks';
import { assignStreamingHeadingIds, rehypeMarkHeadingSlugText } from './streamingHeadingIds';
import { useStreamingReveal } from './streamingReveal';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { isHomePath, resolveRemoteHomePath, useRemoteHomePath } from '@/hooks/useRemoteHomePath';
import { useStreamFadeEnabled } from '@/hooks/useStreamFadePreference';
import { CopyAsImageBlock, mathBlockToLatex, tableToTsv } from './CopyAsImageBlock';
import type { Components, UrlTransform } from 'react-markdown';
import type { PluggableList } from 'unified';
import { Check, Copy, FolderOpen, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import {
  isFileUrlHostHref,
  looksLikeFilePath,
  MODEL_EXT_RE,
  normalizeMarkdownImageSrc,
  resolveLocalPath,
  resolveLocalPathSmart,
  resolveLocalPathSmartCached,
  peekResolveLocalPathSmart,
  toLocalFileUrl,
  type KnownLocalFileRef,
  type SmartResolveResult,
} from '@/lib/localPathResolver';
import {
  classifyInlineCodeTarget,
  classifyMarkdownLinkTarget,
  decideRemoteLit,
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
import { rewriteToRemoteMediaOrigin, REMOTE_MEDIA_SCHEME, type RemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { useChatSessionFile } from './ChatSessionFileContext';
import { toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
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
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SessionHandoffCard } from './SessionHandoffCard';
import { SessionLinkChip } from './SessionLinkChip';
import { ProjectLinkChip } from './ProjectLinkChip';
import { ImageLightbox, imageSourceSnapshotFields } from './ImageLightbox';
import { splitQuestionReferences } from '@cindy/maker-shared/interaction';
import { useImageClipboard } from './useImageClipboard';
import { ImageHoverPreview } from './ImageHoverPreview';
import { ImageMissingPlaceholder } from './ImageMissingPlaceholder';
import { ChatVideoView } from './ChatVideoView';
import { isManagedMarkdownVideoUrl, markdownMediaFilename } from './markdownMedia';
import { MarkdownDiffBlock } from './MarkdownDiffBlock';
import { MarkdownMermaidBlock } from './MarkdownMermaidBlock';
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

/**
 * Recursively flatten an arbitrary react-markdown children tree into a
 * plain string. react-markdown v10 hands us the highlighted AST inside
 * `<code>` (a tree of <span class="hljs-...">...</span>), so we can't rely
 * on `children` being a flat string. We walk it and concatenate leaf text.
 */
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

/**
 * Detect whether a `pre` child element is a `<code className="language-diff">`.
 * Matches the canonical `language-diff` / `language-patch` tokens and a bare
 * `diff` / `patch` class for defensive parity — a ```patch fence is the same
 * unified diff and renders identically (DESIGN.md §2 diff colours).
 */
function isDiffCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  return /\b(language-)?(diff|patch)\b/.test(className);
}

/**
 * Same shape as isDiffCodeChild but for ```mermaid fenced blocks. Routed
 * through MarkdownMermaidBlock for SVG render with light/dark theme awareness.
 */
function isMermaidCodeChild(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  const className = (child.props as { className?: string })?.className ?? '';
  return /\b(language-)?mermaid\b/.test(className);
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

// Module-level constants — defined once, never recreated across renders.
// Passing inline arrays ([remarkGfm], [rehypeHighlight]) would create a new
// array reference on every render, causing react-markdown to re-parse the
// entire markdown AST every time even when content hasn't changed.
// remarkTruncateCjkUrls 必须排在 remarkGfm 之后:gfm 的 autolink literal 会把
// 「https://x.com/foo（中文」整体当成 url(spec 故意如此, 不修), 我们在 ast 层
// 后处理一刀, 把误吞的 CJK / 全角字符切回 link 后面的 text 节点。
// remarkHtmlImages 必须在 skipHtml 生效前把安全的单 <img> HTML 节点转成 mdast
// image,否则模型在表格里输出的 `<img src="...">` 会被整段过滤掉。
// remarkLocalPathLinks 排在 remarkGfm 之后:gfm 已把裸 URL autolink 成 link 节点,
// 路径 tokenizer 只扫剩下的纯 text 节点,天然不会去碰已成链接的 URL。
// remarkSessionLinks 只进受信任内容(privileged)的插件链:把正文裸写的
// cindy://session/(+ 历史 xdt-maker://)深链切成 link 节点 → `a` 渲染器升级成 SessionLinkChip。
// 顺序:在 remarkTruncateCjkUrls 之后(它只回收 gfm autolink 的 CJK 误吞,不碰
// 之后生成的 link)、remarkLocalPathLinks 之前(session URL 先成 link,路径插件
// 跳过 link 内 text,不会把 `session/<uuid>` 误当相对路径)。两个数组都是模块级
// 常量,引用稳定,不破坏 react-markdown 的 re-parse 优化。
// remarkMath: `$...$` / `$$...$$` → inlineMath / math 节点(micromark 语法扩展,
// parse 阶段生效)。`\(...\)` / `\[...\]` 定界符在 parse 前由 normalizeMathDelimiters
// 归一化成 dollar 形式(desktop / mobile 共用实现,见 @cindy/maker-shared 的
// mathMarkdown.ts)。remarkStrictInlineMath 紧随 remarkMath 注册,在 micromark
// 词法层替换松散的 inline `mathText` tokenizer(规则与 mobile parser 对齐),
// 让货币文本/跨反引号/跨行的 `$` 在分词阶段直接回退成普通字符,不吞掉两个 `$`
// 之间的行内代码、链接或加粗。
// remarkGfm singleTilde:false — 删除线只认标准 GFM 的 `~~text~~`,单个 `~` 保持
// 字面量。默认 singleTilde:true 会把「4~6……4~6」这类区间写法中间整段划成删除线,
// mobile 自研 parser(messageMarkdown.ts)本就只匹配 `~~`,此处对齐。
// remarkCjkFriendly 紧随 remarkGfm 注册(官方示例顺序):放宽 CommonMark 加粗
// 定界的侧翼(flanking)规则——CJK 全角标点(。：，“”（）等)不再被当作
// 「标点」参与判定。原生规则下 `**` 内侧挨全角标点时开/闭侧翼不成立,整对
// 星号退化成字面量(AI 高频写法「**小标题：**正文」「**“术语”**」「**（注）**」
// 全中招);mobile 自研 parser 用正则配对本就能渲染这些写法,此处对齐。只放宽
// emphasis/strong 的定界判定,不碰 `~~` 删除线(gfm strikethrough 有独立定界
// 逻辑,行为不变),也不影响带空格的 `2 ** 3 ** 4` 这类本应保持字面量的写法。
// remarkPreserveRawLocalDestinations 必须排在**链尾**:它给 image / link 节点存原始
// 本地目的地(见该文件头部说明),必须在所有会新建这两类节点的插件之后运行——
// remarkHtmlImages(<img> HTML → mdast image)、remarkBareSpaceLocalImages(带裸空格的
// 本地图片 → image,须在 remarkLocalPathLinks 之前,否则路径会先被切成链接碎片)与
// remarkLocalPathLinks(正文裸路径 → link)。remarkSessionLinks 产出的 cindy:// 深链带 scheme,被它的判据跳过,
// 顺序无关。
export const REMARK_PLUGINS: PluggableList = [
  remarkUnicodeListMarkers,
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  remarkMath,
  remarkStrictInlineMath,
  remarkTruncateCjkUrls,
  remarkHtmlImages,
  remarkBareSpaceLocalImages,
  remarkLocalPathLinks,
  remarkPreserveRawLocalDestinations,
];
export const REMARK_PLUGINS_PRIVILEGED: PluggableList = [
  remarkUnicodeListMarkers,
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  remarkMath,
  remarkStrictInlineMath,
  remarkTruncateCjkUrls,
  remarkHtmlImages,
  remarkBareSpaceLocalImages,
  remarkSessionLinks,
  remarkLocalPathLinks,
  remarkPreserveRawLocalDestinations,
];
// rehypeSlug: assigns a slug-style `id` to every heading. Without it
// in-document anchor links (`[Section](#section-name)`) hit dead targets.
// Click-to-scroll behaviour is wired up at the document level below.
// rehypeKatex 必须排在 rehypeHighlight 之前:remark-math 产出的 hast 是
// `<code class="language-math ...">`,先让 katex 消费掉,否则 highlight 会往
// 里面塞 hljs span 破坏纯文本结构。strict:'ignore' 静默非致命 LaTeX 告警;
// 解析失败的公式回落为正文色原文,避免模型格式错误把普通聊天染成错误红。
// rehypeMathBlockMarker 紧随 rehypeKatex:把裸 `<span class="katex-display">`
// 包进 `<div data-math-block>`,让下方 div 渲染器能挂「复制为图片」工具栏
// (components 映射只认 tagName,认不了 class)。
// rehypeFencedCodeMarker 必须排在最后:katex 已消费掉 `$$…$$` 的 `<pre><code>`、
// highlight 已注入 hljs span,此时剩下的 `pre > code` 就是真正的代码块,给它们
// 打 data-fenced-code 供下方 code 渲染器按结构(而非语言标注)分派。
const REHYPE_PLUGINS: PluggableList = [
  rehypeSlug,
  [rehypeKatex, { strict: 'ignore', errorColor: 'inherit' }],
  rehypeMathBlockMarker,
  rehypeHighlightShared,
  rehypeFencedCodeMarker,
];
// 流式分片各自解析，rehype-slug 的去重计数跨不了分片：同一位置改为只记录标题文本，
// 提交后由 assignStreamingHeadingIds 按文档顺序统一分配 id（见 streamingHeadingIds.ts）。

const STREAMING_REHYPE_PLUGINS: PluggableList = REHYPE_PLUGINS.map((plugin) =>
  plugin === rehypeSlug ? rehypeMarkHeadingSlugText : plugin,
);

/** MarkdownRenderer 与所有“实际是否渲染”判定共用的输入归一化。 */
export function normalizeMarkdownRendererContent(
  content: string,
  preserveLineCount = false,
): string {
  const normalized = normalizeMathDelimiters(content, { preserveLineCount });
  return preserveLineCount ? normalized : normalizeDisplayMathFences(normalized);
}
/**
 * 聊天正文里一切「可点」的行内元素共用这一套外观:**正文色 + 常显下划线**。
 *
 * 两条拍板规则(2026-07-30,权威正文见 docs/design-rules/DESIGN.md「聊天正文的
 * 可点性信号」):
 *   ① **下划线常显 = 可点**,且是唯一的交互信号。markdown 里粗体占了字重、斜体占了
 *      倾斜、行内 code 占了等宽+底色,下划线是唯一没被排版语义占用的通道 —— 所以把
 *      它专门留给交互语义。反过来:**没有下划线的一律不可点**,行内 code 的等宽+底色
 *      从此只表示「这是代码/路径」这一层排版含义,不再兼职表达可点。
 *      (改前:可点的 FileTargetChip 用实色底 1.26:1,不可点的行内 code 用半透明底
 *      dark 1.26~1.28:1 —— 静止状态下数值几乎相同,只能靠 hover 与指针形状区分,
 *      等于「必须拿鼠标扫一遍才知道哪个能点」。)
 *   ② **外链与本地文件不做外观区分**,只表达「可点」;去哪由文本自身可读性承担
 *      (斜杠路径 vs `https://` 前缀)。
 *
 * 因此这里**刻意不用** `--msg-link`:它是主题契约(10 个内置主题各自定义,solarized
 * 绿 / monokai 黄 / eclipse 青,用户导入 VS Code 主题时 linkColor 也映射到它),而手机端
 * 根本没有链接色概念。要「两端统一 + 外链本地同形」,聊天正文就得退出这个 token。
 * token 本身保留(其它界面仍在用),只是不再进 markdown 正文。
 */
const MARKDOWN_LINK_CLASS = 'underline underline-offset-2 cursor-pointer [overflow-wrap:anywhere]';
/**
 * markdown 行内 code —— 几何与底色对齐 GitHub(6px 圆角 + 左右内距 + 半透明淡底,
 * 见 --msg-md-inline-code-bg 的说明)。
 *
 * 底色刻意用 --msg-md-inline-code-bg 而不是 --msg-code-inline-bg:后者是实色的
 * chip / hover 底,同时被可点的 FileTargetChip 与十余处 hover:bg- 复用;行内 code
 * 若用同一个值,就和「有底色 = 可点路径 chip」这个信号撞车了。
 *
 * 移动端**刻意不同形态**(零底色 + 文字压暗):那边聊天流是 RN 嵌套 Text,不认
 * borderRadius,淡底只能是直角方块。这里是 CSS,按 GitHub 原样实现。
 *
 * 折行(#11312):行内 code 默认 `white-space: normal`,有空格时本来就会断行;但**无空格
 * 的超长 token**(长路径、长类名、base64 片段)没有任何断点,会把气泡顶宽、溢出气泡
 * 边界(见 issue 截图里的 `JudgeAttributeField.tsx` 一行)。折行 class 单独放在
 * `INLINE_CODE_WRAP_CLASS`,在两条生产 `<code>` 路径上与几何常量一并套用,允许在
 * 任意字符间断行,与 MARKDOWN_LINK_CLASS 的既有做法一致;`overflow-wrap` 可继承,
 * 但链接、行内 code 各自声明一份,不依赖外层容器。几何字面量保持原样,避免改动
 * 既有 `rounded-[6px]` 行被设计门禁当成新增 off-scale radius,也避免拆行破坏
 * markdownFencedCodeInline 对 `INLINE_CODE_CLASS` 的常量提取。
 *
 * 不用 `text-ellipsis`/`truncate` 而是让它折行:行内 code 是路径、标识符这类
 * **逐字符都有意义**的内容,中段省略会截掉用户真正要看的部分(哪个文件、哪个字段),
 * 而折行后全文仍在,复制也不受影响。气泡自身的 `max-w` 已经限住上限,无需再写
 * `max-w-full`——它用在 inline 元素上本就不生效。
 */
const INLINE_CODE_CLASS = 'font-mono text-14 rounded-[6px] px-[0.4em] py-[0.2em] bg-[var(--msg-md-inline-code-bg)]';
const INLINE_CODE_WRAP_CLASS = '[overflow-wrap:anywhere]';

const WINDOWS_ABSOLUTE_HREF_RE = /^[A-Za-z]:[\\/]/;

// react-markdown's defaultUrlTransform whitelists only http(s)/ircs/mailto/xmpp
// and strips everything else to "" (broken <img>). We render local-cache media
// via the privileged xdt-image:// / xdt-video:// and xdt-file:// schemes
// registered in main.
// cindy:// (+ 历史 xdt-maker://) is our internal deep-link protocol (session /
// project navigation), handled in-renderer by the <a> onClick below — must pass
// through unsanitized so href reaches the click handler intact.
const trustedUrlTransform: UrlTransform = (url, key) => {
  if (
    url.startsWith('xdt-image://') ||
    url.startsWith('xdt-video://') ||
    url.startsWith('cindy-media://') ||
    url.startsWith('xdt-file://') ||
    url.startsWith('xdt-audio://') ||
    // device-link 入方向远程媒体:远程会话里的媒体 URL 被改写成此 scheme,经 OSS 中转取字节。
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

// 外部内容里的图片只认宿主给出的白名单：带协议（含 data:）或协议相对地址直接清空，
// 相对地址原样交给 img renderer 查表；链接仍走默认白名单。
const allowlistedImageUrlTransform: UrlTransform = (url, key) => {
  if (key === 'src') return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') ? '' : url;
  return defaultUrlTransform(url);
};

interface MarkdownRendererProps {
  preserveGroupMessageLines?: boolean;
  renderRichAnswers?: boolean;
  /**
   * The reply's client id. With it, an image shown more than once in the reply
   * opens the task image gallery at the copy that was clicked (replySectionId).
   */
  galleryMessageKey?: string;
  /** Internal: replySectionId of the part / component node this renderer shows. */
  gallerySection?: string;
  /** F1: session cwd used to resolve relative paths in markdown links.
   *  Stable per-session — only changes on session switch (parent remount). */
  workingDir: string;
  content: string;
  /** When true, react-markdown re-parse + rehype-highlight is rate-limited
   *  (10fps for short content, slower for long documents). The final value is always flushed
   *  synchronously when this flag flips back to false, so the completed
   *  message never misses its last token. Default false (static content
   *  paths like TextLightbox bypass the throttle entirely). */
  isStreaming?: boolean;
  /**
   * Whether the message holding embedded media is still streaming, when it differs
   * from `isStreaming`: a cindy-ui image renders its Markdown statically inside a
   * streaming answer. Missing media are re-checked when this turns false.
   * Defaults to `isStreaming`.
   */
  mediaStreaming?: boolean;
  /**
   * Stable identity of the streaming message. Keeps the word-fade timeline
   * across task-view remounts so already-rendered text cannot replay.
   */
  streamFadeKey?: string;
  /** Files uploaded in the session. Used to resolve model-authored links like
   *  `[doc.docx](doc.docx)` back to the original attachment path. */
  localFileRefs?: readonly KnownLocalFileRef[];
  /** Current chat session, used by session-handoff cards to build a return link. */
  currentSessionId?: string;
  currentSessionTitle?: string | null;
  /** 受信任内容可解析本地路径和 xdt-* 内部协议；外部 Market 内容必须关闭。 */
  allowPrivilegedLinks?: boolean;
  /**
   * 外部内容的图片白名单（如插件详细介绍）：提供时图片只显示它返回的地址，返回 null
   * 的不显示，也不会加载任何外部图片。只与 `allowPrivilegedLinks={false}` 一起使用。
   */
  resolveImageSrc?: (src: string) => string | null;
  /**
   * 群聊正文：裸写的 http(s) 链接（链接文字就是地址本身）改显示短标签——GitHub 用
   * `owner/repo#12` 等官方短写法，其它站点显示站点加缩短后的路径；悬停 title 给完整地址。
   * 作者手写的 `[文字](地址)` 不受影响。只从地址推导，不发任何请求。
   */
  readableBareLinks?: boolean;
  /**
   * doc 模式专用 opt-in: 在每个 block 元素根上写入 `data-source-line="<N>"`,
   * N = 该节点在源码里的 1-based 起始行号 (取自 mdast `node.position.start.line`)。
   * 用于 doc 模式下 preview ↔ edit 切换时锚定 viewport 位置 —— FileBodyView 在切
   * mode 前从 preview viewport 顶找一个带此属性的元素拿 line, 切到对面后让
   * CodeMirror scrollToLine 对齐 (反向同理)。
   *
   * chat 端调用方 **不传** 此 prop → 默认 false → wrap 分支不进入 → components
   * 对象与改造前 byte-for-byte 一致, chat DOM 输出 / 行为完全不变 (这是 doc 锚点
   * 方案 A 的安全前提)。
   */
  emitSourceLines?: boolean;
  /**
   * Explicit remote-media origin for document previews (e.g. TextLightbox) that
   * render files from a remote device/SSH session without acting as a chat reply.
   */
  remoteMediaOrigin?: RemoteMediaOrigin;
  /**
   * Enable gallery navigation (`←`/`→`) when clicking embedded images inside a
   * standalone Markdown document preview wrapped with ImageGalleryContext.
   */
  enableDocumentGallery?: boolean;
  /** Internal recursion guard: carousel slides render nested carousels as plain code. */
  insideCarousel?: boolean;
  /** Notifies host cards when an in-app image, text or 3D preview lightbox opens or closes. */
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
    // 双 scheme:cindy: 主 + 历史 xdt-maker: 都认(存量消息里的老卡片链接不死)。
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

/**
 * CodeBlockPre — fenced code block with a persistent copy button at the
 * top-right corner. The button reads `innerText` from the live <pre>, so it
 * always copies the latest text even mid-stream.
 */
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
          // Keep the persistent copy button above the code, including wrapped first lines.
          'p-4 pt-10',
          // 取消横向滚动:长行/长 token 自动折行,避免出现横滚条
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
  // NOTE: the `code` renderer is NOT defined here at module level anymore.
  // Inline-code path detection (text-lightbox-trigger-extension v2) needs
  // workingDir + setLightboxSrc + setTextLightboxFile to make detected
  // paths clickable, so it lives inside the instance-level `useMemo` below
  // alongside `a` and `img`. Fenced code blocks still pass through to the
  // simpler renderer there. See line ~310 for the implementation.

  pre({ children, ...props }) {
    // Intercept ```diff / ```patch fenced blocks before they fall through to highlight.js
    // — we render them with our own row/gutter/symbol layout (MarkdownDiffBlock)
    // so the visual matches the Edit-tool DiffView card and the GitHub red/green
    // tokens (`--diff-add-fg` / `--diff-del-fg`) get applied predictably.
    // Other languages (js/ts/python/...) still go through the default pre+code
    // path with rehype-highlight.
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

  // Tables (GFM)。外层 CopyAsImageBlock 承载「复制为图片 / 标注」hover 工具栏,
  // overflow 容器下沉为内层(工具栏挂 overflow 容器内会被裁剪并随横滚漂移)。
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

  // 块级 KaTeX 公式(rehypeMathBlockMarker 包装出的 div[data-math-block])。
  // 其余 div 原样透传——markdown 输出里 div 极少见,不影响其它内容。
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
          // 长 token (文件路径、逗号分隔列表等) 没有词边界,
          // 不强制断行会撑爆 td 宽度 → 表格超过消息流容器 → 触发
          // overflow-x-auto 横滚 + .is-scrolling 自动隐藏滚动条,
          // 视觉上像被右边截断。anywhere 让浏览器在任意位置可断行。
          'break-words [overflow-wrap:anywhere]',
          // In narrow task panes, keep column labels readable and let the
          // existing table scrollport contain columns that no longer fit.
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

  // Lists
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

  // Paragraphs
  p({ children, ...props }) {
    return (
      <p className="my-2 first:mt-0 last:mb-0" {...props}>
        {children}
      </p>
    );
  },

  // NOTE: the `a` renderer is NOT defined here at module level anymore.
  // It needs to capture `workingDir` + setLightboxSrc + setTextLightboxFile
  // (text-lightbox-trigger-extension F1), so it lives inside the instance-
  // level `useMemo` below. The other 13 renderers stay module-level for the
  // existing performance protection (no inline arrays / no per-render
  // components object).

  // Headings
  //
  // 颜色走 --md-hN-fg token(默认值 `inherit`,见 themes/colors.ts):默认主题下与
  // 引入 token 前逐像素一致,外部导入的主题(Obsidian --hN-color / VSCode
  // markup.heading)才会把它染成分级色。字号字重不受 token 影响。
  h1({ children, ...props }) {
    return <h1 className="my-3 text-20 leading-[1.4] font-medium text-[var(--md-h1-fg)]" {...props}>{children}</h1>;
  },
  h2({ children, ...props }) {
    return <h2 className="my-3 text-18 leading-[1.556] font-medium text-[var(--md-h2-fg)]" {...props}>{children}</h2>;
  },
  h3({ children, ...props }) {
    return <h3 className="my-2 text-16 leading-[1.5] font-medium text-[var(--md-h3-fg)]" {...props}>{children}</h3>;
  },
  // h4-h6 此前没有 renderer(走 react-markdown 默认的裸 tag,字号字重由 Tailwind
  // preflight 归一成继承)。这里只补颜色 class,刻意不加字号/字重/间距 —— 保持
  // 原有观感不变。
  h4({ children, ...props }) {
    return <h4 className="text-[var(--md-h4-fg)]" {...props}>{children}</h4>;
  },
  h5({ children, ...props }) {
    return <h5 className="text-[var(--md-h5-fg)]" {...props}>{children}</h5>;
  },
  h6({ children, ...props }) {
    return <h6 className="text-[var(--md-h6-fg)]" {...props}>{children}</h6>;
  },

  // Content strong is absolute 700: nested emphasis must not accumulate to 900.
  strong({ children, ...props }) {
    return <strong className="font-bold text-[var(--md-strong-fg)]" {...props}>{children}</strong>;
  },

  // Blockquote
  blockquote({ children, ...props }) {
    return (
      <blockquote
        className={cn(
          // border-l-2 + --msg-blockquote-border(= --agent-actions-rail):与
          // WorkGroupBlock / ThinkingCard / AgentActionsBlock 的 left rail 完全
          // 统一,宽度和颜色都不在引用块这里另搞一套。
          // 不用斜体:中文没有真斜体,机械倾斜反而降低可读性;引用语义由 rail +
          // 内缩表达已经足够。
          'my-2 border-l-2 border-[var(--msg-blockquote-border)] pl-4',
          'text-[var(--msg-blockquote-text)]',
        )}
        {...props}
      >
        {children}
      </blockquote>
    );
  },

  // Horizontal rule
  hr(props) {
    return <hr className="my-4 border-[var(--msg-hr-border)]" {...props} />;
  },
};

/**
 * doc-mode anchor: 给 baseComponents 里的 block renderer 套一层, 把 mdast
 * `node.position.start.line` 注入成根元素上的 `data-source-line="<N>"` 属性。
 * 仅在 emitSourceLines=true 时才会被合并进 components 对象 (见下面的 useMemo);
 * chat 调用方不传 prop, 这里整个函数永远不会运行 → chat 路径零开销零行为变化。
 *
 * 实现:
 *   - 已有 base renderer (h1-h6 / p / pre / table / ul / ol / blockquote / hr):
 *     把 lineAttr merge 进 props 后透传给 base 函数。base 内部 spread props 时
 *     data-source-line 自然落到对应 DOM 节点上。
 *   - base 没有的: 直接 createElement 渲染原生 tag。
 */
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
  // 类型上 react-markdown 的每个 tag 接收的 props 形态略有差异, 这里走 unknown
  // 通用桥接: 拿到 node 注入 lineAttr, 再透传给 base 或原生 tag。
  const wrapped = (props: Record<string, unknown>) => {
    const { node, children, ...rest } = props as { node?: unknown; children?: ReactNode } & Record<string, unknown>;
    const lineAttr = lineAttrFor(node);
    if (base) {
      // 把 lineAttr 加进 props 一起传给 base — base 内部 ...props spread 时
      // data-source-line 会落到根元素上, 不会污染 base 自己的 className/handler。
      return (base as unknown as (p: Record<string, unknown>) => ReactNode)({
        node,
        children,
        ...rest,
        ...lineAttr,
      });
    }
    // base 缺省时直接生成原生 tag。children 单独取出避免被 spread 进 attrs。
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

/**
 * InlineXdtAudioPlayer — markdown 里 `xdt-audio://` 链接的内联播放器。
 * 抽成组件是为了能持 ref 并接入 `mediaPlaybackBus`,保证一次只播一个媒体
 * (新播放会自动 pause 其它 audio/video,切 session 时也会被显式停掉)。
 */
function InlineXdtAudioPlayer({ src }: { src: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    return registerMedia(el);
  }, []);
  return (
    // biome-ignore lint/a11y/useMediaCaption: Markdown 链接里的任意音频没有可用字幕源，不能伪造空 track。
    <audio
      ref={audioRef}
      controls
      preload="metadata"
      controlsList="nodownload"
      src={src}
    />
  );
}

/**
 * 远程会话里嵌入媒体的取件来源。file://host 指向另一台机器的共享:改写成远程媒体会在渲染时把
 * 该路径交给被控端取件,因此不改写,留在本机 xdt-file / xdt-audio 协议(不接受这类路径,不触盘)。
 */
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
  /** A task message whose local ownership is not confirmed yet. */
  ownershipPending: boolean;
}

/**
 * Loadable address of an embedded image once its workspace path is settled.
 * The reply renderer and the task image gallery share this derivation so a
 * clicked reply image is found among the gallery entries.
 */
export function markdownImageAddress(
  localSrc: string | undefined,
  options: MarkdownImageAddressOptions,
): { normalized: string | undefined; mediaOrigin: RemoteMediaOrigin | undefined } {
  const mediaOrigin = markdownMediaOrigin(localSrc, options.remoteMediaOrigin, options.workingDir);
  const normalized = normalizeMarkdownImageSrc(
    localSrc,
    options.workingDir,
    options.allowPrivilegedLinks,
    mediaOrigin ?? (options.ownershipPending ? null : undefined),
  );
  return { normalized, mediaOrigin };
}

/**
 * 图片引用的兜底文件名(取路径末段;percent 编码解不开时按原样显示)。
 * 占位卡与「远程取不到」占位共用同一口径。
 */
function imageFallbackName(src: string | undefined): string {
  const name = src?.split(/[\\/]/).pop() ?? 'image';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * LightboxImage — module-level component for react-markdown img renderer.
 * Tracks per-image load errors; broken images get no zoom-in cursor or click.
 */
function LightboxImage({
  src,
  alt,
  onZoom,
  streaming = false,
  allowLocalFileOpen = false,
  documentPreview = false,
  insideCarousel = false,
  ...props
}: {
  src?: string;
  alt?: string;
  onZoom: (src: string) => void;
  streaming?: boolean;
  allowLocalFileOpen?: boolean;
  documentPreview?: boolean;
  insideCarousel?: boolean;
  [key: string]: unknown;
}) {
  const { t } = useTranslation();
  const { status: imageStatus, onError, canRetry, retry } = useImageLoadFailure(src, streaming);
  // 远程来源的图片:字节在另一台机器上(经 cindy-remote-media 中转取回)。取回失败时
  // 说明「图片在远程设备上」,而不是笼统的「图片暂时无法显示」——否则用户只看到一
  // 张坏图,既不知道为什么,也会以为文件损坏或链接写错。
  // 仍在自动重试(loading)时不用这句:那时结论还没定,说了等于提前判失败。
  const isRemoteSrc = typeof src === 'string' && src.startsWith(`${REMOTE_MEDIA_SCHEME}:`);
  // Right-click → custom popover menu. We track cursor pos so a 0×0 virtual
  // trigger can anchor the Radix DropdownMenu wherever the user clicked.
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

  // image-local-cache F4: when the underlying file is missing (cache cleared,
  // xdt-image:// 404, etc.), swap to the friendly placeholder card. The
  // filename is best-effort: derive it from the URL's last segment.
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
          src={src}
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
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              data-fixed-menu-anchor
              style={{
                position: 'fixed',
                left: menuPos?.x ?? 0,
                top: menuPos?.y ?? 0,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={2}>
            {src && <DownloadImageMenuItem src={src} />}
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

/**
 * FileTargetChip — clickable chip for a uniquely-resolved local file target.
 *
 * Only rendered when classification produced `resolved-local` (path resolved
 * to exactly one existing file/directory in workingDir). Everything else —
 * unresolved / ambiguous / unsupported scheme — renders as plain text by the
 * call sites, not as a chip. So this component is always interactive: click
 * to open, hover to highlight, right-click for the file menu.
 *
 * 标签是 `<code role="button">` 而不是 `<button>`,这条不能回退:这个 chip 是
 * 行内代码升级来的,复制消息时 Chromium 会把选区原样序列化进 `text/html`,而
 * `<button>` 不在外部富文本编辑器(Slack / 飞书 / Notion / Word)的粘贴白名单
 * 里——整个节点连同路径文字会被丢弃,只在原位留下一个断行。`<code>` 既是语义
 * 正解,粘出去还会落成对方的行内代码。详见 InlineReferenceChip 的同款说明。
 */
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
  /** 当前会话 id;就位时 html 文件左键弹"打开方式"菜单(侧边栏浏览器项需要它)。 */
  sessionId?: string;
}) {
  const { t } = useTranslation();
  const chipRef = useRef<HTMLElement>(null);
  const [imagePreviewOpen, setImagePreviewOpen] = useState(false);
  // html + 有会话上下文:左键按用户偏好直开(内置侧边栏 / 系统浏览器,见设置 →
  // 个性化 → 链接打开方式);右键菜单额外提供「在侧边栏浏览器中打开」和
  // 「查看源文件」(TextLightbox 的入口从左键挪到这里)。
  // 其余文件保持原有单击直开 TextLightbox、右键四项菜单。
  // remote 会话:file:// / 系统浏览器都读本机 fs,先取回缓存副本再按偏好打开。
  const fileCtx = useChatSessionFile();
  const chipRemoteOrigin = isRemoteFileOrigin(fileCtx.origin) ? fileCtx.origin : null;
  const imagePreviewSrc = useMemo(() => {
    if (localKind !== 'image') return null;
    const localUrl = toLocalFileUrl(resolvedAbsPath);
    if (!chipRemoteOrigin) return localUrl;

    // 远程图片只有在现有媒体协议能直接取件时才挂 hover 预览。SSH workdir 外
    // 的路径需要点击后先下载缓存，不能让 xdt-file:// 误读本机同名路径。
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
    // 与输入附件一致：点击打开 lightbox 前先撤掉 hover 层，避免关闭大图后残留。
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
          // 底色改用 markdown 行内 code 的同一个 token:按新规则底色只表示「这是
          // 代码/路径」这层排版含义,可点性由下划线单独承担 —— 可点的路径与不可点的
          // 行内 code 本来就是同一种排版物,底色理应相同。顺带解掉旧的撞色问题:
          // 原先实色 --msg-code-inline-bg(1.26:1)与行内 code 半透明底(dark
          // 1.26~1.28:1)数值几乎一样,却被指望承担「可点」信号。
          'bg-[var(--msg-md-inline-code-bg)]',
          // 刻意**不**钉 text-,与 INLINE_CODE_CLASS 一样让文字色继承上下文
          // (对齐 GitHub:`.markdown-body code` 不定义 color)。这样可点 chip 与
          // 不可点行内 code 在任何上下文里都同色;文件类型由装饰图标表达。原先钉
          // --msg-assistant-text 在助手气泡里与继承值相同,但在引用块等压暗/变色
          // 上下文里会分叉。
          // 常显下划线 = 唯一的可点信号(不是 hover 才出现)。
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

/**
 * ResolvedLocalLink — underlined `<a>` for a uniquely-resolved local file whose
 * label is freeform prose (e.g. `[查看实现](src/App.tsx)`), so it renders as a
 * link rather than a FileTargetChip. Same left-click (open) behavior as before;
 * adds the right-click file menu (复制 / 复制路径 / 打开文件所在目录) so prose-label
 * links match the chip's discoverability. Mirrors FileTargetChip's hook pattern —
 * the menu hook must live in a component (not inside MarkdownTargetLink's
 * conditional branches) to satisfy rules-of-hooks.
 */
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
  /** 当前会话 id;就位时 html 文件左键弹"打开方式"菜单(同 FileTargetChip)。 */
  sessionId?: string;
  showFileIcon?: boolean;
}) {
  const { t } = useTranslation();
  // 同 FileTargetChip:html + 有会话上下文时左键按偏好直开,「查看源文件」
  // 与「在侧边栏浏览器中打开」并入右键菜单;其余文件左键直开预览。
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

/**
 * Decide whether a clickable local-file target should render as a file chip
 * (rounded monospace box) vs. an underlined hyperlink.
 *
 * Chip = the visible label reads as a file reference. Two ways to qualify:
 *   1. Exact match against the target's own forms — full href / originalHref,
 *      basename, or basename + line[:column] suffix. (Cheap, exact.)
 *   2. The label is *shaped* like a file path on its own — a partial path
 *      (`claude-code/index.ts`), a bare filename (`events.ts`), with an
 *      optional `:line[:column]` suffix. This catches labels that name the
 *      file but don't equal the basename or the full href, which would
 *      otherwise fall through to the hyperlink style and look inconsistent
 *      next to a sibling chip.
 * Otherwise (freeform prose label like `查看实现`, which has spaces / no
 * extension) → underlined hyperlink, so a sentence isn't crammed into a
 * monospace box.
 *
 * Works for both local-candidate (pre-resolution) and resolved-local targets:
 * line/column live on whichever kind we're handed, so we read them off the
 * target directly instead of gating on kind.
 */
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

  // Shape-based fallback: the label itself looks like a file path / reference.
  // Strip an optional :line[:column] suffix first so `claude-code/index.ts:42`
  // is judged on its path part. Reuses the same heuristics the classifier uses
  // so "what counts as a file" stays consistent across the codebase.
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

/**
 * Build a `resolved-local` target from a smart-resolve result. Returns null
 * unless the path resolved to a unique file — every other status keeps the
 * caller on the original (plain-text-rendering) candidate. Line/column are
 * carried from the live target so the chip jumps to the right line regardless
 * of which cached resolution it reuses.
 */
function resolvedLocalFromResult(
  target: Extract<MarkdownTarget, { kind: 'local-candidate' }>,
  result: SmartResolveResult,
): Extract<MarkdownTarget, { kind: 'resolved-local' }> | null {
  if (result.status !== 'unique') return null;
  return {
    kind: 'resolved-local',
    href: target.href,
    absPath: result.absPath,
    // 解析端明确说是目录(本机 stat / 远端 chat-file:stat)→ directory chip
    //(点击定位进侧边栏文件浏览器);否则按扩展名分派(原行为)。
    localKind:
      result.kind === 'directory'
        ? 'directory'
        : localKindFromAbsPath(result.absPath, target.localKind),
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.column !== undefined ? { column: target.column } : {}),
  };
}

function useResolvedMarkdownTarget(
  target: MarkdownTarget,
  workingDir: string,
  isStreaming: boolean,
): MarkdownTarget {
  // Remote ~ paths resolve on their owning device through its existing
  // fs:resolve-path handler. Other paths retain exact joining (no remote BFS).
  // 按 workdir 分隔符风格 join 出远端绝对路径,再经
  // chat-file:stat **远端精确 stat 验证后**才点亮——目录 / 不存在 / SSH workdir
  // 外保持纯文本(与本机"存在且唯一才点亮"的语义对齐);链路断等无法判定时
  // 乐观点亮,点击链路自带 NOT_FOUND / stale 兜底。不做远程 BFS(monorepo 裸
  // 文件名自动搜子包是本机专属能力,远程按 join 结果判定)。
  const { origin: fileOrigin, disableFileSidebar } = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(fileOrigin) ? fileOrigin : null;
  const remoteHomePath = useRemoteHomePath(
    fileOrigin, workingDir, !isStreaming && target.kind === 'local-candidate' ? target.href : null,
  );

  // 远程点亮态**只有一个真值来源:模块缓存**;本组件不自己存任何结论,只存「缓存的
  // 哪一版」。原来是 syncResolved(useMemo)?? asyncResolved(useState)两处并存 —— memo
  // 不吃缓存变化、state 靠早返回跳过重算,于是每出现一条新的状态迁移就漏一条边:
  //   第 8 轮 = TTL 到期没有通道通知;
  //   第 9 轮 = 派生值没跟着新结论被覆盖(nonfile 降级);
  //   第 10 轮 = 另一个挂载点写入的确定态传不过来。
  // 三条都是「组件自己存了一份、而真值在可变缓存里」的同一个病。合并成纯派生后,
  // 任何一条边都只有 resolveFromCache 一个地方需要改对(PR #1144 第 10 轮止损重构)。
  const remoteAbsPath = useMemo(() => {
    if (isStreaming || target.kind !== 'local-candidate' || !remoteOrigin) return '';
    // file://host 指向另一台机器的共享:与本机渲染期解析一样不预检、不点亮,只在点击时 stat。
    if (isFileUrlHostHref(target.href, workingDir)) return '';
    if (isHomePath(target.href)) return remoteHomePath?.absPath ?? '';
    return resolveLocalPath(target.href, workingDir) || '';
  }, [isStreaming, target, workingDir, remoteOrigin, remoteHomePath]);

  // 缓存里**本 key** 的状态变了(确定态落库 / unknown 负缓存到期)→ 递增 → 重新派生。
  // 按 key 过滤:一屏几十个引用,全量通知会让首屏 N 次 stat 引发 N×N 次重渲染。
  const [cacheGen, setCacheGen] = useState(0);
  useEffect(() => {
    if (!remoteAbsPath || !remoteOrigin) return;
    const mine = remotePathVerdictKey(remoteOrigin, workingDir, remoteAbsPath);
    return subscribeRemotePathVerdictChange((key) => {
      if (key === mine) setCacheGen((n) => n + 1);
    });
  }, [remoteAbsPath, remoteOrigin, workingDir]);

  /** 当前缓存状态 → 该渲染成什么。纯函数式派生,所有触发点都走它。 */
  const resolveFromCache = useCallback((): MarkdownTarget | null => {
    if (isStreaming || target.kind !== 'local-candidate') return null;
    const candidate = target;
    if (remoteOrigin) {
      if (!remoteAbsPath) return null;
      // ForRender 版会把 TTL 未过期的负缓存回成 'unknown',于是「断链期间的乐观点亮」
      // 也是缓存的派生,不需要组件自己记住(见 remoteFileOpen 里两个 peek 的分工)。
      const verdict = peekRemotePathVerdictForRender(remoteOrigin, workingDir, remoteAbsPath);
      const decision = decideRemoteLit(
        verdict, candidate.href, candidate.originalHref, remoteHomePath?.kind,
      );
      if (!decision.lit) return null;
      return resolvedLocalFromResult(candidate, {
        status: 'unique',
        absPath: remoteAbsPath,
        kind: decision.kind,
      });
    }
    const cached = peekResolveLocalPathSmart(candidate.href, workingDir);
    return cached ? resolvedLocalFromResult(candidate, cached) : null;
  }, [isStreaming, target, workingDir, remoteOrigin, remoteAbsPath, remoteHomePath]);

  useEffect(() => {
    if (isStreaming || target.kind !== 'local-candidate') return;
    const candidate = target;
    let cancelled = false;
    if (remoteOrigin) {
      // 有确定结论就不必重验;unknown 的限流由 verifyRemotePathCached 内部的负缓存承担。
      if (!remoteAbsPath || peekRemotePathVerdict(remoteOrigin, workingDir, remoteAbsPath)) return;
      // Cache notifications drive rendering; a cached unknown must not trigger
      // a promise -> state -> effect loop while its retry TTL is active.
      void verifyRemotePathCached(remoteOrigin, workingDir, remoteAbsPath);
      return;
    }
    if (peekResolveLocalPathSmart(candidate.href, workingDir)) return;
    void resolveLocalPathSmartCached(candidate.href, workingDir).then(() => {
      if (!cancelled) setCacheGen((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
    // cacheGen:本 key 的缓存状态变化(TTL 到期 / 别处写入确定态)→ 重新派生。
  }, [isStreaming, remoteOrigin, target, workingDir, remoteAbsPath, resolveFromCache, cacheGen]);

  // A reused component can switch device/workdir with the same authored href.
  // Never expose the previous owner's resolved path while its effect catches up.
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
  setTextLightboxFile: (file: { path: string; name: string; line?: number } | null) => void,
  setModelLightboxPath: (absPath: string | null) => void,
): Promise<void> {
  const remoteOrigin = isRemoteFileOrigin(ctx.origin) ? ctx.origin : null;
  // 目录 chip:定位进侧边栏文件浏览器(远程零特判——file-browser plugin 自身
  // 已按会话路由远端)。workdir 外目录进不了树:本地退回 Finder 定位,远程给
  // 明确提示;无会话上下文(理论不可达,防御)同样走本地定位兜底。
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
    toast.error(i18n.t(ctx.disableFileSidebar ? 'chat.markdownRenderer.fileUnavailable' : 'chat.remoteFile.outsideWorkdir'));
    return;
  }
  if (target.localKind === 'image') {
    const localUrl = toLocalFileUrl(target.absPath);
    if (!remoteOrigin) {
      setLightboxSrc(localUrl);
      return;
    }
    // 远程:xdt-file://?path= 经 origin 改写(device 全量 / ssh 限 workdir 内)
    // 后由 cindy-remote-media 管线取字节;改写不了(ssh workdir 外)→ 取回缓存
    // 副本后按本机文件预览。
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
  // 3D 模型:.glb/.gltf → 应用内 ModelLightbox;.fbx → Finder 定位。
  // FBX 不做应用内预览(model-viewer 只认 glTF;three.js 自渲的 Phong 观感
  // 与 GLB 差异大反而误导),也不能丢给 openPath——macOS「预览」不认 FBX
  // 会弹"文件已损坏"的误导弹窗,定位到文件让用户拖进 DCC 才是本意。
  if (target.localKind === 'model') {
    if (remoteOrigin) {
      // 3D 远程本期不做(xdt-model:// 无远程管线):下载到本地并在文件管理器
      // 定位,不误开本机同路径文件。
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
  });
}

/** Evidence in a question uses the same verified targets and previews as messages. */
export function QuestionReferenceText({ text, onPreviewOpenChange }: { text: string; onPreviewOpenChange?: (open: boolean) => void }) {
  const ctx = useChatSessionFile();
  const [image, setImage] = useState<string | null>(null);
  const [file, setFile] = useState<{ path: string; name: string; line?: number } | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const previewOpen = !!(image || file || model);
  useEffect(() => {
    onPreviewOpenChange?.(previewOpen);
    return () => onPreviewOpenChange?.(false);
  }, [previewOpen, onPreviewOpenChange]);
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
    {image && (
      <ImageLightbox
        src={image}
        onClose={() => setImage(null)}
        onSourceChangeCancelled={(displayed) => setImage(displayed.src)}
      />
    )}
    {file && <TextLightbox filePath={file.path} fileName={file.name} initialLine={file.line} onClose={() => setFile(null)} />}
    {model && <ModelLightbox source={{ kind: 'local', absPath: model }} onClose={() => setModel(null)} />}
  </>;
}

/**
 * An autolinked URL whose text is the address itself: GitHub objects become an inline chip,
 * other sites a short label. null keeps the author's own text.
 */
function readableBareLink(href: string, children: ReactNode): { label: string; github: GithubLinkInfo | null } | null {
  const text = nodeToText(children).trim();
  if (text !== href && `http://${text}` !== href && `https://${text}` !== href) return null;
  const info = describeExternalLink(href);
  if (!info) return null;
  return { label: externalLinkLabel(info), github: info.kind === 'github' ? info : null };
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
}: {
  href?: string;
  children: ReactNode;
  workingDir: string;
  isStreaming: boolean;
  localFileRefs?: readonly KnownLocalFileRef[];
  setLightboxSrc: (src: string) => void;
  setTextLightboxFile: (file: { path: string; name: string; line?: number } | null) => void;
  setModelLightboxPath: (absPath: string | null) => void;
  anchorProps: Record<string, unknown>;
  allowPrivilegedLinks: boolean;
  /**
   * 这条 link 由 remarkLocalPathLinks 从正文纯文本切出(不是作者手写的
   * `[label](path)`)。为 true 时点亮**只加下划线、不套等宽 chip**——见下方
   * shouldRenderCodeReferenceLabel 的调用点与 DESIGN.md §14.5。
   */
  fromBarePath?: boolean;
  /** Plain question text preserves its layout when a file becomes clickable. */
  showFileIcon?: boolean;
  /** 远程会话媒体来源:把 xdt-audio:// 等链接改写到 cindy-remote-media://;本地 undefined。 */
  remoteMediaOrigin?: RemoteMediaOrigin;
  /** 当前会话 id;就位时外链 / html 文件左键弹"打开方式"菜单。 */
  sessionId?: string;
  /** Bare GitHub URL rendered as an inline chip (readableBareLinks); the anchor keeps every action. */
  githubChip?: GithubLinkInfo | null;
}) {
  const { t } = useTranslation();
  const openWith = useOpenWithMenu({ sessionId });
  // 文件点击激活的来源上下文:remote 时激活动作(lightbox / 文本预览 / 打开)
  // 走远程分流(取回缓存副本 / URL 改写),与 remoteMediaOrigin 的媒体改写同源。
  const fileCtx = useChatSessionFile();
  const sidebarTargetSessionId = useSidebarTargetSessionId(sessionId ?? fileCtx.sessionId);
  const fileSidebarTargetSessionId = fileCtx.disableFileSidebar ? undefined : sidebarTargetSessionId;
  const initialTarget = useMemo(() => {
    const target = classifyMarkdownLinkTarget(href, localFileRefs);
    return allowPrivilegedLinks ? target : stripPrivilegedMarkdownTarget(target);
  }, [href, localFileRefs, allowPrivilegedLinks]);
  const target = useResolvedMarkdownTarget(initialTarget, workingDir, isStreaming);
  const openInlineTarget = async (browserTarget?: 'external') => {
    if (target.kind === 'anchor') {
      if (!target.id) return;
      const element = document.getElementById(target.id);
      if (element) element.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else toast.error(t('chat.markdownRenderer.anchorNotFound'));
    } else if (target.kind === 'local-image-url') {
      setLightboxSrc(rewriteToRemoteMediaOrigin(target.href, remoteMediaOrigin));
    } else if (target.kind === 'local-candidate' && !fromBarePath) {
      // An authored link keeps its destination even after the file moves. Retry
      // resolution on click instead of trusting a cached "not found" result.
      try {
        let result: SmartResolveResult;
        if (isRemoteFileOrigin(fileCtx.origin)) {
          const homeResult = isHomePath(target.href) && fileCtx.origin.kind === 'device'
            ? await resolveRemoteHomePath(fileCtx.origin.deviceId, workingDir, target.href)
            : null;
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
          if (verdict === 'nonfile') {
            // 远端工作目录之外的引用:SSH 的文件服务只覆盖任务工作目录,这类路径既取不到
            // 也验不了,verdict 与「文件不存在」同样回 nonfile。给出「在工作目录之外」
            // 的真实原因,而不是笼统的「文件不可用」——否则用户只知道自己打不开,
            // 不知道文件在远端、更不知道该怎么拿到它。
            const outsideWorkdir =
              fileCtx.origin.kind === 'ssh' && !toWorkdirRel(workingDir, absPath);
            toast.error(
              outsideWorkdir
                ? t('chat.remoteFile.outsideWorkdir')
                : t('chat.markdownRenderer.fileUnavailable'),
            );
            return;
          }
          // Unknown may mean offline: the existing preview can still serve a
          // cached copy or explain the connection failure. Never open locally.
          result = {
            status: 'unique', absPath,
            kind: verdict === 'unknown' ? homeResult?.kind ?? 'file' : verdict === 'directory' ? 'directory' : 'file',
          };
        } else {
          result = await resolveLocalPathSmart(target.href, workingDir, { refresh: true });
        }
        if (result.status === 'multiple') {
          toast.error(t('chat.markdownRenderer.duplicateFiles', { count: result.candidates.length }));
          return;
        }
        const resolved = resolvedLocalFromResult(target, result);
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
            setLightboxSrc, setTextLightboxFile, setModelLightboxPath,
          );
        }
      } catch {
        toast.error(t('chat.markdownRenderer.openLinkFailed'));
      }
    }
  };
  const activate = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (target.kind === 'external') {
      return activateMessageUrl(event, sidebarTargetSessionId, target.href, t);
    }
    event.preventDefault();
    // Preserve the browser choice while an authored file link retries path resolution.
    return openInlineTarget(isSeparateLinkActivation(event) ? 'external' : undefined);
  };
  const inlineMenu = useLinkContextMenu(href ?? '', [{
    label: t('chat.markdownRenderer.openLink'),
    icon: <ArrowUpRight className="mr-2 h-4 w-4" />,
    run: openInlineTarget,
  }]);

  if (target.kind === 'audio') {
    const normalized = normalizeMarkdownImageSrc(target.href, workingDir, allowPrivilegedLinks,
      remoteMediaOrigin ?? (sessionId && fileCtx.localConfirmed !== true ? null : undefined));
    return normalized ? <InlineXdtAudioPlayer src={rewriteToRemoteMediaOrigin(normalized, remoteMediaOrigin)} /> : null;
  }

  if (target.kind === 'plain-text') {
    return <span>{children}</span>;
  }

  // Local-file targets:
  //   - resolved-local (path uniquely resolves to an existing file) → chip if
  //     the label reads as a file reference, underlined link if the label is
  //     freeform prose.
  //   - unresolved authored links remain underlined and resolve again on click.
  //   - automatically detected paths still require a verified target.
  if (target.kind === 'resolved-local') {
    const openResolvedTarget = () =>
      activateResolvedLocalTarget(
        target,
        { ...fileCtx, sidebarTargetSessionId: fileSidebarTargetSessionId },
        setLightboxSrc,
        setTextLightboxFile,
        setModelLightboxPath,
      );
    // 正文裸写的路径:一律走下划线链接形态,不进等宽 chip 分支。它的未点亮态是普通
    // 正文,套上等宽会让同一句里点亮/未点亮的两条路径在字体、底色、下划线三处齐变
    // (DESIGN.md §14.5「可点态只多一条下划线」)。作者手写的 `[README.md](path)`
    // 不受影响 —— 那是作者的排版意图,继续按 label 形态决定 chip。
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

  if (target.kind === 'code-reference' || (target.kind === 'local-candidate' && fromBarePath)) {
    return <span>{children}</span>;
  }

  // 注意：此处位于多个条件早返回之后，禁止放 Hook；parsePrLinkUrl 为轻纯函数。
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
      // The PR hover popover already shows the details; a native tooltip would stack on it.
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

  // Explicit local candidates retain the same open/copy-link menu as links.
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
  setTextLightboxFile: (file: { path: string; name: string; line?: number } | null) => void;
  setModelLightboxPath: (absPath: string | null) => void;
  /** 当前会话 id;透传给 FileTargetChip 的"打开方式"菜单。 */
  sessionId?: string;
}) {
  // remote 时激活动作走远程分流(同 MarkdownTargetLink)。
  const fileCtx = useChatSessionFile();
  const sidebarTargetSessionId = useSidebarTargetSessionId(fileCtx.disableFileSidebar ? undefined : sessionId ?? fileCtx.sessionId);
  const initialTarget = useMemo(() => classifyInlineCodeTarget(text), [text]);
  const target = useResolvedMarkdownTarget(
    initialTarget ?? { kind: 'plain-text', href: text, reason: 'not-a-target' },
    workingDir,
    isStreaming,
  );

  // Only uniquely-resolved local files/directories get the chip upgrade.
  // Everything else (regular inline code, unresolved file-looking text,
  // ambiguous / not-found paths, unsupported schemes) renders as a vanilla
  // inline <code> — same as before the markdown-target system existed.
  if (target.kind !== 'resolved-local') {
    return (
      <code className={cn(INLINE_CODE_CLASS, INLINE_CODE_WRAP_CLASS)} {...props}>
        {children}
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

const MarkdownRendererBase = memo(function MarkdownRendererBase({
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
  readableBareLinks = false,
  emitSourceLines = false,
  remoteMediaOrigin: remoteMediaOriginProp,
  enableDocumentGallery = false,
  insideCarousel = false,
  gallerySection,
  onPreviewOpenChange,
}: MarkdownRendererProps) {
  const embeddedMediaStreaming = mediaStreaming ?? isStreaming;
  // 流式节奏由外层 MarkdownRenderer 的 useStreamingReveal 统一负责（匀速放出 +
  // 按渲染耗时退避，docs/design-rules/chat-surfaces.md「Stream pacing」）。这里不再叠加固定节流：
  // 叠加会把逐帧放出重新压回 ~10Hz 的成块跳变。
  const throttledContent = content;
  const remarkPlugins = useMemo(() => {
    const plugins = allowPrivilegedLinks ? REMARK_PLUGINS_PRIVILEGED : REMARK_PLUGINS;
    return preserveGroupMessageLines ? [...plugins, remarkGroupMessageLines] : plugins;
  }, [allowPrivilegedLinks, preserveGroupMessageLines]);
  // 流式逐词淡入（DESIGN.md §14.4）：消息级 state 跨 parse / remount 保留，
  // 各稳定 Markdown 分片只维护自己的内容匹配状态，但共享同一条连续时间线。
  // isStreaming 翻 false 时整段回落到普通 Markdown，终版没有流式 span 包装。
  // 用户开关(Settings → 外观 → 回复动效,默认开)与 reduced-motion 取 AND:
  // 系统级减弱动效永远优先,开关只在 motion 允许的前提下再做个人选择。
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
  // LaTeX 定界符归一化(`\(...\)` / `\[...\]` → `$...$` / `$$...$$`)。
  // emitSourceLines(TextLightbox 行锚点 doc 模式,依赖 data-source-line 与
  // 源文件行号一致)时走保行数模式:单行 inline 照常转换(同行替换不改行
  // 号),会插行的 display 保持源码展示。无定界符时函数原样返回原引用,
  // useMemo + react-markdown 缓存不失效。
  // 流式 markdown 临时修复(未闭合围栏 / 强调符补齐、半截图片/链接降级文本):
  // 减少半个语法符号引起的结构翻转与样式跳变。跟随 streamFade 总开关(而不是
  // 只看 isStreaming):它是淡入动效的配套层(消除触发重淡的结构翻转源头),
  // 用户关闭流式动效后应回到与改动前完全一致的原始渲染路径;终版渲染恒用原文。
  const repairedContent = useMemo(
    () => (streamFade ? repairStreamingMarkdown(throttledContent) : throttledContent),
    [throttledContent, streamFade],
  );
  const renderedContent = useMemo(
    () => normalizeMarkdownRendererContent(repairedContent, emitSourceLines),
    [repairedContent, emitSourceLines],
  );
  const streamingChunks = useMemo(
    () =>
      isStreaming && !emitSourceLines
        ? splitStreamingMarkdownChunks(renderedContent)
        : [{ start: 0, content: renderedContent }],
    [emitSourceLines, isStreaming, renderedContent],
  );
  const [lightbox, setLightbox] = useState<{
    src: string;
    galleryTarget?: string;
    galleryOccurrence?: GalleryOccurrence;
  } | null>(null);
  // Links and chips open a single image; only embedded reply images carry a gallery target.
  const setLightboxSrc = useCallback((src: string | null) => setLightbox(src ? { src } : null), []);
  // Which repeat of an image was clicked, in the reply section the gallery lists it
  // under. Read at click time: positions refer to the rendered text.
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
  // 远程入方向:远程会话里 markdown 的图片/音频 URL 指向远端机器,按来源改写到
  // cindy-remote-media://(device 经 OSS 中转、ssh 经 file-service 落盘缓存)。本地
  // 会话 → undefined,改写为 no-op。origin 从 ChatSessionFileContext 取(provider
  // 在 MessageStream 顶层统一订阅 remoteProjectsStore,origin-injection race 在那里
  // 处理;context 更新穿透 MessageItem/AssistantMessage 的 memo,deviceId 一就位本
  // 气泡即重渲)。门控 currentSessionId:TextLightbox 等渲染"文件内容"的调用方不传
  // currentSessionId(避免触发聊天专属的 workspace BFS 与深链),如需远程媒体改写则显式
  // 传入 remoteMediaOrigin prop。ssh 的 workdir 取 context 的 workingDir(与 props 的
  // workingDir 同源,聊天调用方都由 session 传入)。
  const sessionFileCtx = useChatSessionFile();
  // 占位文案(远程取不到时说明原因)要在 components 闭包里取。
  // 先在顶层算成字符串再进闭包:useTranslation 的 t 在每次渲染都可能是新引用
  // (测试里就是这么替的),把 t 放进 components 的依赖会让 memo 每帧重建,
  // 流式词淡入动画被重置、同名标题的节点被重建。字符串按值比较,依赖稳定。
  const { t } = useTranslation();
  const remoteOutsideWorkdirText = t('chat.remoteFile.outsideWorkdir');
  const remoteDeviceImageText = t('chat.imageMissing.remote');
  const remoteMediaOrigin = useMemo(
    () =>
      remoteMediaOriginProp !== undefined
        ? remoteMediaOriginProp
        : currentSessionId
          ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir)
          : undefined,
    [remoteMediaOriginProp, currentSessionId, sessionFileCtx],
  );
  // 本机会话消息里的相对媒体路径，直接拼接找不到时按任务目录搜索（见 useWorkspaceMediaPath）。
  // 不传 currentSessionId 的调用方渲染的是文件内容而非会话消息，保持原拼接行为。
  // 远程归属注入前 origin 会暂时是 local，所以以「已确认本机」为准，不看 origin。
  const resolveMediaInWorkspace = Boolean(currentSessionId) && allowPrivilegedLinks && sessionFileCtx.localConfirmed === true;
  // F1: text-local <a> click → open TextLightbox with the resolved abs path.
  const [textLightboxFile, setTextLightboxFile] = useState<{
    path: string;
    name: string;
    line?: number;
  } | null>(null);
  // model-local chip/link click → in-app 3D preview (ModelLightbox, local mode).
  const [modelLightboxPath, setModelLightboxPath] = useState<string | null>(null);
  const previewOpen = Boolean(lightbox || textLightboxFile || modelLightboxPath);
  useEffect(() => {
    if (!onPreviewOpenChange) return;
    onPreviewOpenChange(previewOpen);
    return () => onPreviewOpenChange(false);
  }, [previewOpen, onPreviewOpenChange]);
  // workingDir and localFileRefs are stable within a session lifecycle — they
  // only change on session switch or when the message list gains a new user
  // attachment. So in steady-state streaming, the components object is still
  // recreated rarely.
  const components = useMemo<Components>(
    () => ({
      ...baseComponents,
      // doc-mode anchor: emitSourceLines=true 时把 baseComponents 里的 block
      // renderer 整体替换成带 data-source-line 注入的版本。chat 调用方不传 prop
      // → 默认 false → 整段是 falsy 短路, components 对象与之前完全一致。
      ...(emitSourceLines ? makeSourceLineWrappers() : {}),
      pre: ({ children, node, ...props }) => {
        const lineAttr = emitSourceLines ? lineAttrFor(node) : {};
        const firstChild = Array.isArray(children) ? children[0] : children;
        if (!insideCarousel && isCarouselCodeChild(firstChild)) {
          const codeChildren = (firstChild as { props: { children?: ReactNode } }).props.children;
          const raw = nodeToText(codeChildren);
          const carouselOffset = node?.position?.start.offset ?? 0;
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
      img: ({ src, alt, node, ...props }) => {
        const rawLocalSrc = node?.properties?.[RAW_LOCAL_IMAGE_SRC_PROP];
        const rawTarget = node?.properties?.[RAW_IMAGE_TARGET_PROP];
        const imageProps = { ...props };
        delete (imageProps as Record<string, unknown>)[RAW_LOCAL_IMAGE_SRC_PROP];
        delete (imageProps as Record<string, unknown>)[RAW_IMAGE_TARGET_PROP];
        // Task reply images and document previews (enableDocumentGallery) browse
        // their surface's image gallery, identified by the destination as written
        // (`src` arrives re-encoded for URLs). Other callers keep single-image zoom.
        const galleryTarget =
          (currentSessionId || enableDocumentGallery) && typeof rawTarget === 'string' && rawTarget
            ? rawTarget
            : undefined;
        const sourceOffset = node?.position?.start.offset;
        if (resolveImageSrc) {
          const resolved = typeof src === 'string' && src ? resolveImageSrc(src) : null;
          return resolved ? (
            <LightboxImage
              streaming={false}
              src={resolved}
              alt={alt}
              onZoom={setLightboxSrc}
              documentPreview={enableDocumentGallery}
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
              const { normalized, mediaOrigin } = markdownImageAddress(localSrc, {
                workingDir,
                allowPrivilegedLinks,
                remoteMediaOrigin,
                ownershipPending: Boolean(currentSessionId) && sessionFileCtx.localConfirmed !== true,
              });
              if (!allowPrivilegedLinks && !normalized) return alt || null;
              if (isManagedMarkdownVideoUrl(normalized)) {
                // 远程会话里视频 URL 同样指向远端机器，先按来源改写到 cindy-remote-media://
                // 再交给 ChatVideoView(与下面的图片分支同一条改写路径)。
                return (
                  <ChatVideoView
                    src={rewriteToRemoteMediaOrigin(normalized, mediaOrigin)}
                    filename={markdownMediaFilename(normalized, alt)}
                    variant="tool-output"
                    sessionId={currentSessionId}
                  />
                );
              }
              // 远程来源、但本机取不到字节的图片(如 SSH 远端工作目录之外的图:字节在
              // 远端 daemon 的数据目录里,file-service 取不到)。这类引用渲染期就没有
              // 可用地址,继续往下走只会留下一个永远转圈的加载占位——用户既看不到图,
              // 也拿不到任何原因说明。改成显式占位并说清「字节在远程设备上」。
              if (mediaOrigin && !normalized) {
                return (
                  <ImageMissingPlaceholder
                    filename={alt || imageFallbackName(localSrc)}
                    status="unavailable"
                    message={
                      mediaOrigin.kind === 'ssh'
                        ? remoteOutsideWorkdirText
                        : remoteDeviceImageText
                    }
                  />
                );
              }
              return (
                <LightboxImage
                  streaming={isStreaming}
                  src={normalized ? rewriteToRemoteMediaOrigin(normalized, mediaOrigin) : normalized}
                  alt={alt}
                  onZoom={(clicked) =>
                    setLightbox({
                      src: clicked,
                      galleryTarget,
                      galleryOccurrence: galleryTarget ? clickedOccurrence(galleryTarget, sourceOffset) : undefined,
                    })}
                  documentPreview={enableDocumentGallery}
                  insideCarousel={insideCarousel}
                  {...imageProps}
                  allowLocalFileOpen={resolveMediaInWorkspace && !mediaOrigin}
                />
              );
            }}
          </WorkspaceMediaSrc>
        );
      },
      // text-lightbox-trigger-extension v2: inline `<code>` whose content
      // looks like a file path becomes a clickable preview entry. 代码块
      // (`pre > code`)一律绕开路径检测与行内底色。
      //
      // 判据是 rehypeFencedCodeMarker 打的结构标记,不是「有没有 className」:
      // className 由 rehype-highlight 按语言标注下发,```(无语言)围栏和 4 空格
      // 缩进代码块都没有,曾因此被整块套上行内底色 + 内距(inline 元素逐行画底,
      // 一行一个灰条),内容还被拿去做路径检测。这与 GitHub 用 `pre code` 祖先
      // 选择器复位底色是同一条判据。
      code: ({ className, children, node, ...props }) => {
        const isFencedCode = node?.properties?.[FENCED_CODE_PROP] !== undefined;
        const isInline = !isFencedCode && !className;
        if (!isInline) {
          return (
            <code className={cn(className, 'font-mono text-[length:var(--app-code-font-size)]')} {...props}>
              {children}
            </code>
          );
        }
        // Inline code — flatten children to text to test the path predicate.
        // react-markdown gives us a node tree; nodeToText collapses it safely.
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
      // F1: route the link by classification.
      //   external    → window.electronAPI.openExternal (existing behavior)
      //   image-local → ImageLightbox via file:// URL
      //   text-local  → TextLightbox with the absolute filesystem path
      a: ({ children, href, ...props }) => {
        // Strip className/node before spreading: react-markdown v10 doesn't
        // currently inject className on <a>, but relying on that is fragile.
        // Explicit drop guarantees our link styling is never overridden by an
        // upstream change. `node` is the mdast node — not a valid DOM prop.
        const rawProps = props as Record<string, unknown>;
        // remarkLocalPathLinks 打的标记:这条 link 来自正文裸写的路径,不是作者手写的
        // `[label](path)`。读完即从 DOM props 里剥掉(它只是内部信道,不该落到 <a> 上)。
        const fromBarePath = BARE_PATH_ATTR in rawProps;
        // remarkPreserveRawLocalDestinations 存的原始本地 href。mdast→hast 序列化会把
        // 反斜杠 percent-encode 成 %5C,`C:\Users\...` 变成 `C:%5CUsers...` 后既过不了
        // trustedUrlTransform 的 Windows 绝对路径白名单(href 被清成 "" → 链接退化
        // 纯文本,#1629),字面 `%20` 与真实空格也不可区分。与 img 渲染器同构:
        // 分类/解析优先用原始值;仅受信任内容启用(untrusted 保持既有降级)。
        const rawLocalHref = rawProps[RAW_LOCAL_LINK_HREF_PROP];
        const safeProps = omitMarkdownInternalProps(rawProps);
        delete safeProps[BARE_PATH_ATTR];
        delete safeProps[RAW_LOCAL_LINK_HREF_PROP];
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
        if (allowPrivilegedLinks && href != null && hasDeepLinkPathPrefix(href, 'session/')) {
          // 深链 → 会话 chip:显示会话标题(查不到降级短 ID),点击跳转;
          // 带 ?message= 锚点时进一步定位并高亮目标消息。作者显式写的
          // `[label](…)` 文案(≠ href 本身)作为 chip 文本,不查标题。
          const childrenText = nodeToText(children).trim();
          return (
            <SessionLinkChip
              href={href}
              label={childrenText && childrenText !== href ? childrenText : undefined}
            />
          );
        }
        if (allowPrivilegedLinks && href != null && hasDeepLinkPathPrefix(href, 'project/')) {
          // 项目深链 → 项目 chip(目录名 / 显式 label),点击聚焦侧边栏节点。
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
          <MarkdownTargetLink
            href={targetHref}
            workingDir={workingDir}
            isStreaming={isStreaming}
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
          >
            {bare ? bare.label : children}
          </MarkdownTargetLink>
        );
      },
    }),
    [
      workingDir,
      localFileRefs,
      isStreaming,
      emitSourceLines,
      currentSessionId,
      currentSessionTitle,
      allowPrivilegedLinks,
      resolveImageSrc,
      readableBareLinks,
      remoteMediaOrigin,
      remoteMediaOriginProp,
      resolveMediaInWorkspace,
      embeddedMediaStreaming,
      enableDocumentGallery,
      gallerySection,
      insideCarousel,
      onPreviewOpenChange,
      clickedOccurrence,
      setLightboxSrc,
      sessionFileCtx.localConfirmed,
      remoteOutsideWorkdirText,
      remoteDeviceImageText,
    ],
  );
  const markdownRootRef = useRef<HTMLDivElement>(null);
  // 没有依赖数组：任何一次提交都可能新增或替换标题元素（尾块重解析），每次按文档
  // 顺序重排 id。只查询带 data-slug-text 的标题，开销与标题数成正比。
  useLayoutEffect(() => {
    if (isStreaming && markdownRootRef.current) assignStreamingHeadingIds(markdownRootRef.current);
  }, [isStreaming, renderedContent]);
  const urlTransform = resolveImageSrc
    ? allowlistedImageUrlTransform
    : allowPrivilegedLinks ? trustedUrlTransform : previewSafeUrlTransform;

  return (
    <div ref={markdownRootRef} className="msg-markdown select-text">
      {isStreaming ? (
        streamingChunks.map((chunk) => (
          <StreamingMarkdownChunk
            key={chunk.start}
            sourceKey={String(chunk.start)}
            content={chunk.content}
            remarkPlugins={remarkPlugins}
            rehypePlugins={STREAMING_REHYPE_PLUGINS}
            components={components}
            urlTransform={urlTransform}
            wordFadeState={wordFadeState}
            emitSourceLines={emitSourceLines}
            wholeDocument={streamingChunks.length === 1}
          />
        ))
      ) : (
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={REHYPE_PLUGINS}
          components={components}
          urlTransform={urlTransform}
          skipHtml
        >
          {renderedContent}
        </ReactMarkdown>
      )}
      {lightbox && (
        <ImageLightbox
          src={lightbox.src}
          galleryTarget={lightbox.galleryTarget}
          galleryOccurrence={lightbox.galleryOccurrence}
          enableGallery={lightbox.galleryTarget !== undefined}
          onClose={() => setLightbox(null)}
          onSourceChangeCancelled={(displayed) =>
            setLightbox(imageSourceSnapshotFields(displayed))
          }
        />
      )}
      {/* ADR-4: triggerRef intentionally omitted — markdown links rendered by
          react-markdown have no stable button ref; TextLightbox falls back
          to document.body focus on close, which matches F1 spec (focus
          return is only required by F2, not F1). */}
      {textLightboxFile && (
        <TextLightbox
          filePath={textLightboxFile.path}
          fileName={textLightboxFile.name}
          initialLine={textLightboxFile.line}
          onClose={() => setTextLightboxFile(null)}
        />
      )}
      {modelLightboxPath && (
        <ModelLightbox
          source={{ kind: 'local', absPath: modelLightboxPath }}
          onClose={() => setModelLightboxPath(null)}
        />
      )}
    </div>
  );
});

/** Assistant-only envelope decoding, before Markdown chunking or repairs. */
export const MarkdownRenderer = memo(function MarkdownRenderer(incoming: MarkdownRendererProps) {
  const instanceKey = useId();
  const sessionFileCtx = useChatSessionFile();
  const streaming = incoming.isStreaming ?? false;
  // 匀速放出与淡入共用同一开关：关闭回复动效或系统减弱动态效果时只保留
  // 按渲染耗时退避的发布节奏，不缓冲、不延迟。
  const reducedMotion = useReducedMotion();
  const streamFadeEnabled = useStreamFadeEnabled();
  const reveal = useStreamingReveal(incoming.content, streaming, !reducedMotion && streamFadeEnabled);
  const source = reveal.text;
  // 流式结束后的 ≤150ms 收尾期间继续按流式渲染（淡入、分片），放完再切终版，
  // 剩余积压不会在最后一帧整段跳出。
  const props = useMemo(
    () => (reveal.draining ? { ...incoming, isStreaming: true } : incoming),
    [incoming, reveal.draining],
  );
  const section = (partKey: number, nodeId?: string) =>
    props.galleryMessageKey === undefined ? undefined : replySectionId(props.galleryMessageKey, partKey, nodeId);
  // One path for every answer media source: workspace-relative files, remote source devices
  // and managed media resolve exactly as Markdown images do.
  const resolveMediaFor = (raw: string, kind: 'image' | 'video' | 'audio', render: (src: string, remote: boolean) => ReactNode): ReactNode => {
    const allowPrivilegedLinks = props.allowPrivilegedLinks !== false;
    // 与 Markdown 图片同一条判定：只在本机会话消息里按任务目录搜索相对路径。
    const resolveInWorkspace = Boolean(props.currentSessionId) && allowPrivilegedLinks && sessionFileCtx.localConfirmed === true;
    return (
      <WorkspaceMediaSrc src={raw} workingDir={props.workingDir} enabled={resolveInWorkspace} streaming={props.isStreaming ?? false}>
        {(localSrc = raw) => {
          const mediaOrigin = markdownMediaOrigin(localSrc, props.currentSessionId ? toRemoteMediaOrigin(sessionFileCtx.origin, sessionFileCtx.workingDir) : undefined, props.workingDir);
          const normalized = normalizeMarkdownImageSrc(localSrc, props.workingDir, allowPrivilegedLinks,
            mediaOrigin ?? (props.currentSessionId && sessionFileCtx.localConfirmed !== true ? null : undefined));
          if (!normalized) return null;
          // Local audio has its own extension-checked protocol; xdt-file serves
          // images/documents/video and rejects MP3. Preserve the encoded path and
          // select the handler before wrapping the URL for a remote source device.
          const playable = kind === 'audio' ? normalized.replace(/^xdt-file:/, 'xdt-audio:') : normalized;
          return render(rewriteToRemoteMediaOrigin(playable, mediaOrigin), Boolean(mediaOrigin));
        }}
      </WorkspaceMediaSrc>
    );
  };
  const renderMediaFor = (partKey: number) => (node: RichNode) => {
    if (node.kind === 'image') return <MarkdownRendererBase {...props} content={richMarkdown(node) ?? ''} isStreaming={false} mediaStreaming={props.isStreaming ?? false} gallerySection={section(partKey, node.id)} />;
    const raw = richMediaSource(node);
    if (!raw) return null;
    if (node.kind === 'video' && youtubeVideo(raw)) return <VideoSitePreview src={raw} title={richString(node, 'alt', 'YouTube')} />;
    return resolveMediaFor(raw, node.kind === 'audio' ? 'audio' : 'video', (src, remote) =>
      // ChatVideoView 会按 sessionId 再改写一次;不改写的来源(file://host)不能让它补上。
      node.kind === 'audio' ? <InlineXdtAudioPlayer src={src} /> : <ChatVideoView src={src} filename={richString(node, 'alt', 'video')} variant="tool-output" sessionId={remote ? props.currentSessionId : undefined} />);
  };
  const parts = useMemo(() => props.renderRichAnswers ? splitRichAnswer(source) : [], [source, props.renderRichAnswers]);
  // A reply without component blocks is one plain part starting at offset 0.
  if (!parts.some(part => part.kind === 'rich')) return <MarkdownRendererBase {...props} content={source} gallerySection={section(0)} />;
  return <div className="rich-answer-body">{parts.map(part => part.kind === 'rich'
    ? <RichAnswer renderMedia={renderMediaFor(part.key)} resolveImage={(raw, render) => resolveMediaFor(raw, 'image', render)} key={part.key} source={part.source} complete={part.complete || !props.isStreaming}
        stateKey={`${props.streamFadeKey ?? instanceKey}:${part.key}`}
        renderMarkdown={(content, id) => <MarkdownRendererBase {...props} content={content} streamFadeKey={`${props.streamFadeKey}:${part.key}:${id}`} gallerySection={section(part.key, id)} />} />
    : <MarkdownRendererBase {...props} key={part.key} content={part.source} isStreaming={!part.complete && props.isStreaming} mediaStreaming={props.isStreaming ?? false} streamFadeKey={`${props.streamFadeKey}:${part.key}`} gallerySection={section(part.key)} />)}</div>;
});
