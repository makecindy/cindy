import { parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
import {
  classifyMarkdownHref,
  looksLikeDirectoryPath,
  looksLikeFilePath,
  normalizeXdtFileUrlForRenderer,
  resolveKnownLocalFileHref,
  type KnownLocalFileRef,
  type LocalHrefKind,
} from './localPathResolver';

const HTTP_URL_RE = /^https?:\/\//i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_ABSOLUTE_PATH_RE = /^[a-z]:[\\/]/i;
/**
 * `sandbox:` 前缀 + 斜杠若干 + 绝对路径(Windows 盘符或 POSIX)。LLM 受
 * ChatGPT 代码沙箱习惯影响,会把本地生成文件写成 `sandbox:/C:/…/报告.xlsx`
 * 或 `sandbox:/mnt/data/a.csv`(Issue #1811 实例)。捕获组 1 = 盘符路径,
 * 捕获组 2 = POSIX 路径(含前导 `/`)。只认这两种绝对路径形态——`sandbox:foo`
 * 之类的相对形态没有可靠语义,维持 unsupported-scheme 纯文本。
 */
const SANDBOX_HREF_RE = /^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i;
const URL_WITH_DOUBLE_SLASH_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BARE_FILE_REF_RE = /^[^\s:<>()[\]{}"'`]+?\.[a-z0-9]{1,10}$/i;
/**
 * 显式绝对路径形态:`file://` scheme / POSIX `/…` / Windows 盘符。**不要求扩展名** ——
 * `/etc/hosts` 与 `C:\Windows\System32` 是路径引用里最明确的形态,不该因为没有后缀
 * 就被当成可疑。仅供 isAmbiguousPathShape 使用(移动端同名常量需同步)。
 */
const ABSOLUTE_PATH_SHAPE_RE = /^(?:file:\/\/|\/|[A-Za-z]:[\\/])/i;
const POSITIVE_LINE_NUMBER_RE = /^[1-9]\d{0,6}$/;
const LINE_RANGE_SUFFIX_RE = /^([1-9]\d{0,6})-([1-9]\d{0,6})$/;
/**
 * GitHub / 编辑器风格行号锚点:`#L12`、`#L12C5`、`#L12:5`、`#L12-L20`、`#L12-20`、
 * `#L12C5-L20C10`(与移动端 splitChatPathLineSuffix 同形)。
 */
const LINE_ANCHOR_SUFFIX_RE =
  /#L([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?(?:-L?([1-9]\d{0,6})(?:[C:]([1-9]\d{0,6}))?)?$/;

export type MarkdownLocalKind = 'image' | 'model' | 'text' | 'directory';

export type MarkdownTarget =
  | { kind: 'external'; href: string }
  | { kind: 'custom-external'; href: string; scheme: string }
  | { kind: 'anchor'; id: string; href: string }
  | { kind: 'audio'; href: string }
  | { kind: 'local-image-url'; href: string }
  | {
      kind: 'resolved-local';
      href: string;
      absPath: string;
      localKind: MarkdownLocalKind;
      line?: number;
      column?: number;
    }
  | {
      kind: 'local-candidate';
      href: string;
      originalHref: string;
      localKind: MarkdownLocalKind;
      line?: number;
      column?: number;
    }
  | {
      kind: 'code-reference';
      href: string;
      reason: 'directory' | 'path-like-unsupported' | 'unsupported-scheme';
    }
  | {
      kind: 'plain-text';
      href: string;
      reason: 'empty' | 'unsupported-scheme' | 'not-a-target';
    };

export interface ParsedLineSuffix {
  href: string;
  line?: number;
  column?: number;
}

/**
 * 拆本地路径的位置后缀:`path:line[:column]`、`path:start-end` 与 `path#Lstart[-Lend]`,
 * 区间取起始行。`allowFragment=false` 用于已解码的 xdt-file 路径——那里的 `#` 是文件名里
 * 经过编码的字面字符,不是锚点。
 */
export function splitLocalLineSuffix(raw: string, allowFragment = true): ParsedLineSuffix {
  const href = raw.trim();
  if (!href) return { href };
  if (URL_WITH_DOUBLE_SLASH_RE.test(href) && !href.toLowerCase().startsWith('file://')) {
    return { href };
  }

  const anchor = allowFragment ? LINE_ANCHOR_SUFFIX_RE.exec(href) : null;
  if (anchor && anchor.index > 0) {
    const line = Number(anchor[1]);
    const column = anchor[2] !== undefined ? Number(anchor[2]) : undefined;
    const endLine = anchor[3] !== undefined ? Number(anchor[3]) : undefined;
    const endColumn = anchor[4] !== undefined ? Number(anchor[4]) : undefined;
    if (
      endLine !== undefined &&
      (endLine < line ||
        (endLine === line && column !== undefined && endColumn !== undefined && endColumn < column))
    ) {
      return { href };
    }
    return {
      href: href.slice(0, anchor.index),
      line,
      ...(column !== undefined ? { column } : {}),
    };
  }

  const lastColon = href.lastIndexOf(':');
  if (lastColon <= 0) return { href };

  const lastPart = href.slice(lastColon + 1);
  const beforeLastPart = href.slice(0, lastColon);

  const rangeMatch = lastPart.match(LINE_RANGE_SUFFIX_RE);
  if (rangeMatch) {
    const line = Number(rangeMatch[1]);
    const endLine = Number(rangeMatch[2]);
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || endLine < line) {
      return { href };
    }
    return { href: beforeLastPart, line };
  }

  if (!POSITIVE_LINE_NUMBER_RE.test(lastPart)) return { href };

  const previousColon = beforeLastPart.lastIndexOf(':');
  const previousPart = previousColon >= 0 ? beforeLastPart.slice(previousColon + 1) : '';
  const hasColumn = POSITIVE_LINE_NUMBER_RE.test(previousPart);
  const base = hasColumn ? beforeLastPart.slice(0, previousColon) : beforeLastPart;
  if (!base) return { href };

  const line = Number(hasColumn ? previousPart : lastPart);
  const column = hasColumn ? Number(lastPart) : undefined;
  if (!Number.isSafeInteger(line) || line <= 0) return { href };
  if (column !== undefined && (!Number.isSafeInteger(column) || column <= 0)) return { href };

  return {
    href: base,
    line,
    ...(column !== undefined ? { column } : {}),
  };
}

export function looksLikeBareFileReference(value: string): boolean {
  if (!value || value.includes('\n')) return false;
  if (hasUnsupportedScheme(value)) return false;
  if (looksLikeDirectoryPath(value)) return false;
  return BARE_FILE_REF_RE.test(value);
}

function hasUnsupportedScheme(value: string): boolean {
  if (WINDOWS_ABSOLUTE_PATH_RE.test(value)) return false;
  if (value.toLowerCase().startsWith('file://')) return false;
  return SCHEME_RE.test(value);
}

/**
 * 把 `sandbox:/C:/…` / `sandbox:///mnt/…` 形态的链接剥成裸绝对路径,其余输入
 * 原样返回。剥完后走与直写路径完全相同的 candidate → 存在性/workdir 解析链路,
 * 所以这里**只做词法转换,不做任何信任判断**——不存在或越界的路径仍会在解析层
 * 落回纯文本(Issue #1811;非特权 Markdown 面由 stripPrivilegedMarkdownTarget
 * 继续兜底降级,不受影响)。
 */
export function normalizeSandboxHref(raw: string): string {
  const m = raw.match(SANDBOX_HREF_RE);
  if (!m) return raw;
  return m[1] ?? m[2] ?? raw;
}

function decodeAnchorId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toMarkdownLocalKind(kind: LocalHrefKind): MarkdownLocalKind | null {
  if (kind === 'image-local') return 'image';
  if (kind === 'model-local') return 'model';
  if (kind === 'text-local') return 'text';
  return null;
}

function classifyLocalCandidate(
  originalHref: string,
  href: string,
  localKind: MarkdownLocalKind,
  files?: readonly KnownLocalFileRef[],
  allowFragment = true,
): MarkdownTarget {
  const knownPath = resolveKnownLocalFileHref(href, files);
  const lineInfo = splitLocalLineSuffix(originalHref, allowFragment);
  if (knownPath) {
    return {
      kind: 'resolved-local',
      href,
      absPath: knownPath,
      localKind,
      ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
      ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
    };
  }
  return {
    kind: 'local-candidate',
    href,
    originalHref,
    localKind,
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}

/**
 * 「形状上无法与普通代码 / 散文区分」的歧义路径引用(与移动端
 * chatPathCandidate 的 `ambiguousShape` 同一判据,两端需同步):
 *   - 无分隔符裸名:`package.json` 与 `array.map` / `Date.now` 结构完全同形
 *     (`.map` / `.log` / `.now` 既是真实扩展名也是方法名);
 *   - 有分隔符但无扩展名:`src/components` 与 `and/or` / `n/a` 结构完全同形。
 *
 * 用途:**远程会话**里 `fs:stat` 回 `unknown`(链路断 / 超时)时是否允许乐观点亮。
 * 形状明确是路径的(绝对路径 / 分隔符 + 扩展名,即 looksLikeFilePath)照旧乐观点亮,
 * 不因断链把整条消息的 chip 全灭;歧义形状必须等远端明确回 file / directory,否则
 * 链路一抖,`array.map`、`and/or` 这类普通行内 code 就会被展示成可点文件、点了必失败
 * (DESIGN.md §14.5 规则 5;PR #1144 review 实捉桌面侧漏了这道门槛)。
 *
 * 本机会话不需要这道门槛:那边走 resolveLocalPathSmart 的真实存在性检查,
 * 解析不到一律纯文本,没有「无法判定」这个中间态。
 */
export function isAmbiguousPathShape(href: string, originalHref?: string): boolean {
  const raw = originalHref ?? href;
  // 尾斜杠是作者显式给出的目录信号,形状明确 → **不歧义**(DESIGN.md §14.5 的表里
  // 「尾斜杠目录」与绝对路径同列)。但 classifyInlineCodeTarget /
  // classifyMarkdownLinkTarget 在产出 candidate 前就把尾斜杠剥掉了(href 全链路
  // 统一无尾杠形态),所以这里必须回看 originalHref,否则 `src/components/` 会被
  // 误判成歧义、在断链时退化成纯文本 —— 与移动端 candidate.directoryShape 等价
  // (PR #1144 review 实捉)。
  if (looksLikeDirectoryPath(raw)) return false;
  // **绝对路径正面识别,不要求扩展名。** 必须自己判,不能靠 looksLikeFilePath 顺带:
  // 那个谓词的两条排除项是为别的用途写的(URL_SCHEME_RE 为「别把 https:// 当本地路径」、
  // POSIX 分支要求扩展名是为「别让无扩展名引用触发 TextLightbox」),照抄它就会连带
  // 继承一串与歧义判定无关的排除,把**最明确的形态判成最可疑的**:
  //   - `file:///Users/me/a.md` → URL_SCHEME_RE 挡掉 → 曾被判歧义;
  //   - `/etc/hosts`、`/usr/bin/node` → POSIX 分支要扩展名 → 曾被判歧义。
  // 前者是检查点自查发现,后者是 PR #1144 review 实捉 —— 同一个根因的两个分支。
  if (ABSOLUTE_PATH_SHAPE_RE.test(raw)) return false;
  return !looksLikeFilePath(href);
}

/** 远端 verdict → 该不该点亮。`lit: false` 表示纯文本(含「还没结论」)。 */
export type RemoteLitDecision = { lit: false } | { lit: true; kind: 'file' | 'directory' };

/**
 * 远端 stat 结论 + 路径形状 → 点亮决定。**每个输入都有返回值,没有「什么都不做」这个
 * 分支** —— 调用方拿它的结果**无条件覆盖**旧结论,于是「远端明确回 nonfile 却忘了撤销
 * 之前按 unknown 做的乐观点亮」在结构上不可表达。
 *
 * 这个形状是被 review 逼出来的:原来两条远程分支各自写 `if (…) return;` 早返回,加了
 * TTL 到期重验(见 remoteFileOpen 的不变量 A)之后凭空多出一条状态迁移 ——「先乐观点亮 →
 * 链路恢复后确认不存在」—— 而早返回分支没有处理它,不存在的路径会一直带着下划线可点
 * (PR #1144 review 实捉)。移动端 ChatPathChipSpan 天生没这个问题:它存的是 verdict 本身,
 * 新结论直接覆盖;桌面存的是**派生出的 resolved target**,派生值必须显式撤销。同一条
 * 不变量在两种模型下需要的代码量不同,不能因为「移动端是对的」就以为桌面也对。
 *
 * `undefined` = 还没验过(sync 分支 peek 未命中),同样归入不点亮。
 */
export function decideRemoteLit(
  verdict: 'file' | 'directory' | 'nonfile' | 'unknown' | undefined,
  href: string,
  originalHref?: string,
  resolvedKind?: 'file' | 'directory',
): RemoteLitDecision {
  if (verdict === 'file') return { lit: true, kind: 'file' };
  if (verdict === 'directory') return { lit: true, kind: 'directory' };
  // The owner resolver can know the kind where chatStat cannot inspect a path
  // outside the workdir. Definitive stat results still take precedence.
  if (verdict === 'unknown' && resolvedKind) return { lit: true, kind: resolvedKind };
  // unknown(链路断 / stat 异常)只对**形状明确是路径**的引用乐观点亮;歧义形状
  // (裸名 `array.map`、分隔符无扩展 `and/or`)必须等远端明确回 file / directory,否则
  // 链路一抖,普通行内 code 就会被展示成带下划线的可点文件、点了必失败
  // (DESIGN.md §14.5 规则 5;移动端同款门槛在 ChatPathChipSpan)。
  if (verdict === 'unknown' && !isAmbiguousPathShape(href, originalHref)) {
    // 尾斜杠是作者显式给出的**目录**信号,断链时也要保住这个类型:回 'file' 的话
    // resolvedLocalFromResult 会把 `src/components/` 当文件,点击进文本预览 / 取件链路,
    // 而不是 activateResolvedLocalTarget 的目录导航分支(PR #1144 review 实捉 ——
    // 上一轮修好了「尾斜杠被误判成歧义」,却在这里把同一个尾斜杠携带的类型丢了)。
    // 移动端 ChatPathChipSpan 早有同款判断(verdict === 'unknown' && directoryShape)。
    const dirShape = looksLikeDirectoryPath(originalHref ?? href);
    return { lit: true, kind: dirShape ? 'directory' : 'file' };
  }
  // nonfile(远端明确不存在)/ 歧义形状未确认 / 尚未验证 → 纯文本。
  return { lit: false };
}

export function classifyMarkdownLinkTarget(
  href: string | undefined,
  files?: readonly KnownLocalFileRef[],
): MarkdownTarget {
  // sandbox: 前缀在进任何 scheme 判定前先剥掉——它只是 LLM 对本地路径的一种
  // 拼写习惯,剥完后与作者直写 `[x](C:/…)` 走同一条链路(含存在性校验)。
  let raw = normalizeSandboxHref(href?.trim() ?? '');
  // A decoded xdt-file path can contain a literal percent-encoded '#'.
  let managedFile = false;
  // File links use the same existence/type/opening path as ordinary absolute references.
  if (raw.startsWith('xdt-file://')) {
    try {
      // Electron registers this as a standard scheme: Chromium's URL parser
      // turns xdt-file:///Users/... into a URL whose host is "Users". Preserve
      // the explicit absolute-path spelling before invoking that parser.
      let filePath = raw.startsWith('xdt-file:///')
        ? decodeURIComponent(raw.slice('xdt-file://'.length).split(/[?#]/, 1)[0])
        : null;
      if (!filePath) {
        const url = new URL(raw);
        filePath = url.searchParams.get('path');
        if (!filePath && !url.hostname) filePath = decodeURIComponent(url.pathname);
      }
      if (filePath && /^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1);
      if (
        filePath &&
        !/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(filePath) &&
        (filePath.startsWith('/') || WINDOWS_ABSOLUTE_PATH_RE.test(filePath))
      ) {
        raw = filePath;
        managedFile = true;
      }
    } catch {
      /* Preserve legacy unparseable URLs. */
    }
  }
  if (!raw) return { kind: 'plain-text', href: raw, reason: 'empty' };

  if (raw.startsWith('#')) return { kind: 'anchor', id: decodeAnchorId(raw.slice(1)), href: raw };
  if (raw.startsWith('xdt-audio://')) return { kind: 'audio', href: raw };
  if (raw.startsWith('xdt-image://') || raw.startsWith('xdt-file://')) {
    return {
      kind: 'local-image-url',
      href: raw.startsWith('xdt-file://') ? normalizeXdtFileUrlForRenderer(raw) : raw,
    };
  }
  if (HTTP_URL_RE.test(raw)) return { kind: 'external', href: raw };

  const customExternal = parseCustomExternalUrl(raw);
  if (customExternal) {
    return { kind: 'custom-external', href: customExternal.href, scheme: customExternal.scheme };
  }

  if (hasUnsupportedScheme(raw)) {
    return { kind: 'plain-text', href: raw, reason: 'unsupported-scheme' };
  }

  const lineInfo = splitLocalLineSuffix(raw, !managedFile);
  const localHref = lineInfo.href;
  const localKind = toMarkdownLocalKind(classifyMarkdownHref(localHref));
  if (localKind) {
    return classifyLocalCandidate(raw, localHref, localKind, files, !managedFile);
  }

  if (classifyMarkdownHref(localHref) === 'directory' || looksLikeDirectoryPath(localHref)) {
    // 目录形态(尾斜杠):按 candidate 走解析——真实存在的目录点击定位进
    // 侧边栏文件浏览器;不存在则保持纯文本(与文件同一套存在性判定)。
    // href 去尾斜杠,解析/join 全链路统一无尾杠形态。
    const stripped = localHref.replace(/[\\/]+$/, '');
    if (stripped) return classifyLocalCandidate(raw, stripped, 'text', files, !managedFile);
    return { kind: 'code-reference', href: localHref, reason: 'directory' };
  }

  if (looksLikeBareFileReference(localHref) || looksLikeFilePath(localHref)) {
    return { kind: 'code-reference', href: localHref, reason: 'path-like-unsupported' };
  }

  return { kind: 'plain-text', href: raw, reason: 'not-a-target' };
}

export function classifyInlineCodeTarget(text: string): MarkdownTarget | null {
  const raw = text.trim();
  if (!raw || raw !== text || raw.includes('\n')) return null;
  if (hasUnsupportedScheme(raw)) return null;

  const lineInfo = splitLocalLineSuffix(raw);
  const href = lineInfo.href;
  // 目录形态(尾斜杠)同 classifyMarkdownLinkTarget:candidate 化,存在才点亮。
  if (looksLikeDirectoryPath(href)) {
    const stripped = href.replace(/[\\/]+$/, '');
    if (!stripped) return null;
    return {
      kind: 'local-candidate',
      href: stripped,
      originalHref: raw,
      localKind: 'text',
    };
  }
  const localKind = toMarkdownLocalKind(classifyMarkdownHref(href));
  if (!looksLikeFilePath(href) && !looksLikeBareFileReference(href) && !localKind) return null;

  if (!localKind) return { kind: 'code-reference', href, reason: 'path-like-unsupported' };
  return {
    kind: 'local-candidate',
    href,
    originalHref: raw,
    localKind,
    ...(lineInfo.line !== undefined ? { line: lineInfo.line } : {}),
    ...(lineInfo.column !== undefined ? { column: lineInfo.column } : {}),
  };
}
