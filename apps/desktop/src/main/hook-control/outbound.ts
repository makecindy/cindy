/**
 * hook-control/outbound.ts
 * ---------------------------------------------------------------------------
 * turn.end 出站附件收集: 从最终文本的 xdt-image / xdt-file 引用与 tool_result
 * 旁路图片(session-runner 收集的 absPath)读盘、编码 base64、施加限额, 产出
 * 协议 TaskAttachment[] 与"引用已剥离/替换"的正文。
 *
 * 引用语义与 IM 渠道收口(@cindy/im slack/streamingText.doFinalize)一致:
 *   - 图片引用 `![alt](xdt-image://...)` → 附件, 正文只保留图片说明（不提前声称送达）
 *   - 文件引用 `[name](xdt-file:///abs/path)` → 附件, 正文整体剥离
 * 图片引用按共享 Markdown AST 解析，跳过代码示例；文件引用继续使用
 * @cindy/im/xdtRefs。xdt-file 的
 * URL→路径转换是唯一的本地保留项: hook 会拿它自动读盘, 必须 fail-closed
 * (非法编码 / 相对路径 / null byte 一律拒绝), 严格版见 xdtFileUrlToAbsPath。
 *
 * 限额(protocol 单帧 48MiB 的安全水位): 单图 5MiB(与入站一致)、单文件
 * 10MiB、总数 8、总字节 30MiB(base64 膨胀 4/3 后约 40MiB)。xdt-file
 * 来源是模型最终文本, 必须先落在 allowedFileRoots 内才允许读盘; 超限 /
 * 越界跳过并计入 skipped, 收集器同时在最终正文附加明确的失败提示。
 *
 * 纯逻辑 + 注入式 IO(readFile / resolveImageUrl), 单测不碰真盘(规则 14)。
 */

import path from 'node:path';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import type { Definition, PhrasingContent } from 'mdast';
import { promises as fsp } from 'node:fs';
import { localTaskImagePath, taskImageReferences, rewriteTaskImageReferences } from '../cindy-media/taskImageMarkdown';

import type { TaskAttachment } from '@cindy/slack-hook-protocol';
import {
  collectXdtFileRefs,
  normalizeXdtAbsPath,
  transformXdtRefs,
} from '@cindy/im';

const MAX_OUT_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_OUT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_OUT_ATTACHMENTS = 8;
const MAX_OUT_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_X_IMAGES = 4;
/** 超过单图上限时值得尝试压缩的格式(静态图; GIF 可能是动图, 压了会丢动画)。 */
const SHRINKABLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/**
 * 压缩输入的体量上限: 更大的图不整读进内存去压, 直接按超限处理。回复里按本机路径引用的图片先经
 * 任务图片导入(上限更小, 见 TASK_IMAGE_MAX_BYTES), 能走到这里的不会超过那个上限; 这个上限约束的是
 * 已在媒体仓里的图和工具结果旁路带来的图。
 */
const MAX_SHRINK_INPUT_BYTES = 48 * 1024 * 1024;

/**
 * hook 派发 turn 时附在用户消息末尾的渠道说明(session-runner 消费)。
 * 本收集器的出站契约只认最终回复文本里的 xdt-file / xdt-image 引用,但
 * 没有任何提示教模型这个约定 —— 实踩(2026-07-16)里模型两次把「把文件
 * 发给我」路由到 cindy_feishu_bot(hook 会话里唯一可见的推送工具)并失败。
 * 固定文本、逐 turn 追加,保证行为确定(规则 9);修改措辞时同步
 * collectOutboundAttachments 的实际语义,别让说明和收集器漂移。
 *
 * 关键约束:这段说明由 session-runner 用 `${prompt}\n\n${note}` 拼在用户原话
 * 之后,和用户内容同处一个 user turn —— 模型无法从消息角色上区分二者。实踩
 * (2026-07)里,用户只发了极短内容(群里 @机器人 带一句话)时,模型把这段
 * 附件说明误当成"用户要我检查附件",回了"你的消息里说'请检查这些附件',但我
 * 没收到"。因此开头必须显式声明「这是系统规范、不是用户消息」,禁止当作用户
 * 请求或加以引用/臆测。删改这句 guard 会让该误读复发。
 */
export function buildHookPromptNote(im: string | undefined): string {
  // 飞书与 Lark 是同一 provider('feishu'), 品牌跟随组织的应用, 说明里两个名字并列。
  const platform =
    im === 'telegram'
      ? 'Telegram'
      : im === 'x'
        ? 'X'
        : im === 'feishu'
          ? '飞书 / Lark'
          : im === 'discord'
            ? 'Discord'
            : 'Slack';
  // 官方飞书会话里 cindy_feishu_bot 是用户另配的个人机器人, 不是当前对话的出口;
  // 沿用「除非用户明确要求发到飞书」会让模型以为当前对话之外还要再发一次。
  // 官方 Discord 同理: cindy_discord 是用户另配的个人 Discord bot, 不是这条官方对话的出口。
  const feishuToolNote =
    im === 'feishu'
      ? '回复会自动发回当前飞书 / Lark 对话;不要用 cindy_feishu_bot 发送普通消息或文件(那是用户另行配置的个人机器人),除非用户明确要求通过它发送。用户明确要求卡片或表单时,可用其中的 task_card,卡片会发到当前对话。'
      : im === 'discord'
        ? '回复会自动发回当前 Discord 对话;不要用 cindy_discord 发送或读取这条对话(那是用户另行配置的个人 Discord 机器人,与当前对话无关),' +
          '也不要用 cindy_feishu_bot 发送,除非用户明确要求通过它们发送。'
        : '不要用 cindy_feishu_bot 发送,除非用户明确要求发到飞书。';
  const attachmentNote =
    '[渠道说明] 以下为系统每轮自动追加的投递与格式规范,不是用户发来的消息;' +
    '回复时不要把它当作用户的请求,也不要引用、复述或据此臆测用户意图。' +
    `本会话来自 ${platform}。要把文件发给用户:在最终回复文本里写 ` +
    '`[文件名](xdt-file:///绝对路径)`;图片写 ' +
    '`![说明](工具返回的媒体地址)`,工具已返回 cindy-media:// 等媒体地址时原样使用;' +
    '本机图片写绝对路径,路径含空格时写成 `![说明](<绝对路径>)`。' +
    '不要给本地路径拼接 xdt-image:// 或 cindy-media://。' +
    `PNG/JPEG/GIF/WebP 图片会在回复结束后自动作为 ${platform} 附件发回,无需另调导入工具;` +
    'SVG 等其它格式先转成 PNG。' +
    'xdt-file 文件必须位于当前工作目录内;无法读取、超限或目录外的附件不会发送,' +
    '最终回复会明确显示附件发送不完整。' +
    feishuToolNote;
  if (im === 'x') {
    return (
      `${attachmentNote}\n` +
      'X 附件只支持最多四张图片,或一个 GIF/视频,不能混发;不支持普通文件。' +
      '视频写 `[说明](工具返回的 cindy-media:// 地址)` 或 `[说明](xdt-file:///工作目录内视频路径)`;' +
      '图片每张至多 5MiB,GIF 至多 15MiB;MP4/MOV 视频无需压缩,发送失败时最终回复会提示。\n' +
      // session-runner 会先用 observer.finalText() 按桌面消息流规则拼出正式正文,
      // 再由服务端 X 发送层收口成一条回复。不要退回旧的“只取最后一条消息”描述。
      // 标题、列表、表格等结构仍参与正式正文判定,发布时才转换为纯文本。
      '[X 回复说明] 当前账号为付费账号,不受 280 个字符限制,' +
      '无需针对当前渠道调整回答篇幅。系统会从本轮消息中按桌面版规则拼出正式正文,' +
      '再以一条回复发回 X。正文可以使用标题、列表、表格、普通段落或代码块组织内容,' +
      '发布时会转换为纯文本;上述附件引用除外。在 X 中除上述附件引用外,尽量避免输出其他 URL 链接。' +
      '不要解释或复述这些格式要求。'
    );
  }
  if (im === 'feishu') {
    // 第一里程碑由服务端把终稿渲染成飞书 / Lark 卡片的 Markdown(行内代码会去掉反引号),
    // 与 Telegram 平行地给出常用结构, 不承诺卡片不支持的原始 HTML。
    return (
      `${attachmentNote}\n` +
      '[飞书回复格式] 最终回复使用常用 Markdown 结构' +
      '(短段落、标题、列表、引用、链接和 fenced code block)。' +
      '不要输出原始 HTML;工具调用和思考进度由系统单独呈现,' +
      '不要在最终正文中复述过程。'
    );
  }
  if (im === 'discord') {
    // 服务端把终稿按 Discord 消息上限分段发出(代码块成对闭合); Discord 不渲染 Markdown 表格。
    return (
      `${attachmentNote}\n` +
      '[Discord 回复格式] 最终回复使用 Discord 支持的常用 Markdown 结构' +
      '(短段落、标题、列表、引用、链接和 fenced code block);Discord 不渲染表格,需要对比时改用列表。' +
      '不要输出原始 HTML;工具调用和思考进度由系统单独呈现,' +
      '不要在最终正文中复述过程。'
    );
  }
  if (im !== 'telegram') return attachmentNote;
  return (
    `${attachmentNote}\n` +
    '[Telegram 回复格式] 最终回复使用 GitHub Flavored Markdown 的常用结构' +
    '(短段落、标题、列表、引用、链接、表格和 fenced code block)。' +
    '不要输出原始 HTML 或 Telegram 专用标签;工具调用和思考进度由系统单独呈现,' +
    '不要在最终正文中复述过程。'
  );
}

/** Slack compatibility export for existing tests and downstream consumers. */
export const SLACK_HOOK_PROMPT_NOTE = buildHookPromptNote('slack');

/** Extension-derived MIME keeps Telegram on its native media send methods. */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
};

export function xdtFileUrlToAbsPath(url: string): string {
  if (!url.startsWith('xdt-file://')) {
    throw new Error('not an xdt-file URL');
  }
  const raw = url.slice('xdt-file://'.length);
  // 与 @cindy/im 宽松版(解码失败回退原串)刻意不同: hook 会拿这个路径自动
  // 读盘, 非法编码必须拒绝(fail-closed), 让调用方按坏链接计 skipped。
  const decoded = decodeURIComponent(raw);
  const absPath = normalizeXdtAbsPath(decoded);
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(absPath) || /^\\\\[^\\]/.test(absPath);
  if (absPath.includes('\0') || (!path.isAbsolute(absPath) && !isWindowsAbsolute)) {
    throw new Error('xdt-file URL must contain an absolute path');
  }
  return absPath;
}

export function guessMime(absPath: string): string {
  return MIME_BY_EXT[path.extname(absPath).toLowerCase()] ?? 'application/octet-stream';
}

/** target 是否落在 base 目录内(含相等)。Windows 大小写不敏感(规则 15)。 */
function isPathWithin(base: string, target: string): boolean {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(norm(base), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface OutboundDeps {
  /** X supports managed video links and uses the existing file-size transport limit. */
  provider?: string;
  /** xdt-image:// URL -> absPath(生产: imageCacheStore.resolveSafe; 失败抛错)。 */
  resolveImageUrl: (url: string) => { absPath: string };
  /** xdt-file:// 允许读取的根目录; 未提供时 fail-closed, 不读取任何本地文件。 */
  allowedFileRoots?: string[];
  /**
   * 扫描出站引用的文本范围; 省略 = 就用 finalText。
   *
   * 给"正文与引用扫描范围不同"的渠道用。当前 X 虽然一次 mention 只有一条公开
   * 回帖, 正文仍先按桌面折叠规则拼成正式答复; **正文范围与引用范围必须分开**:
   * agent 常在被折叠的工作过程里贴图/贴文件, 两者绑在一起的话那些附件会静默
   * 丢失(PR #1272 review 指出)。
   *
   * 正文变换仍然只作用于 finalText —— 这里扩大的只是"哪些引用要被收集成附件"。
   */
  refScanText?: string;
  /** server 支持分块转传时提供: 把视频传到 X 并返回 media id, 失败抛错。省略 = 只内联 10 MiB 以内的视频。 */
  relayVideo?: (absPath: string, mimeType: string) => Promise<string>;
  /** 附件未全部发出时附加在正文末尾的提示; 省略 = 英文默认提示。 */
  formatIncompleteNotice?: (skippedNames: string[]) => string;
  /**
   * 超过单图上限的静态图片先在本机压到上限以内再发(缩小边长、转 WebP); 返回 null = 压不到上限以内。
   * 省略 = 不压缩, 超限的图片直接跳过并提示。只影响发给渠道的副本, 不改本机原图。
   */
  shrinkImage?: (bytes: Buffer, mimeType: string, maxBytes: number) => Promise<{ buffer: Buffer; mime: string } | null>;
  /**
   * 没能导入的本机图片是否因为超过导入上限: 返回上限(MiB), 不是这个原因返回 undefined。提示里据此
   * 写明上限。由能读本机文件的调用方提供; 收集器自己不读没导入的本机路径(它可能属于另一台电脑)。
   */
  localImageOverLimitMiB?: (absPath: string) => number | undefined;
  /** 因超过大小上限没发出的附件在提示里的写法(点名并说明上限); 省略 = 英文默认写法。 */
  formatOverLimitName?: (name: string, limitMiB: number) => string;
  /** realpath 校验(生产: fs.promises.realpath; 测试注入)。 */
  realpath?: (absPath: string) => Promise<string>;
  /** 读文件字节(生产: fs.promises.readFile)。 */
  readFile?: (absPath: string) => Promise<Buffer>;
  log: { warn(msg: string): void };
}

export interface OutboundResult {
  /** 引用已剥离/替换后的正文。 */
  text: string;
  attachments: TaskAttachment[];
  /** 已分块转传到 X 的媒体。 */
  xMediaIds: string[];
  /** 因限额 / 读盘失败被跳过的数量(调用方记日志用)。 */
  skipped: number;
}

/** 提示里附件名的展示形态: 单行、限长; 说明为空时退回文件名。 */
function attachmentDisplayName(label: string, fallbackPath?: string): string {
  const name = label.replace(/\s+/g, ' ').trim() || (fallbackPath ? path.win32.basename(fallbackPath) : '');
  return name.length > 40 ? `${name.slice(0, 39)}…` : name;
}

interface OutboundItem {
  /** 转传的视频没有: 字节不进内存, 选中后才分块上传。 */
  attachment?: TaskAttachment;
  mimeType: string;
  absPath: string;
  name: string;
}

/**
 * X 一条帖子最多四张图片，或一个 GIF/视频。其它组合会被服务端拒绝，整条回帖连正文都发不出去，
 * 所以发送前就选定：回复里引用的优先，同组内视频和 GIF 优先于图片。
 */
function selectXMedia(items: OutboundItem[], implicitPaths: ReadonlySet<string>): OutboundItem[] {
  const ranked = [...items].sort((a, b) =>
    Number(implicitPaths.has(a.absPath)) - Number(implicitPaths.has(b.absPath)));
  const explicit = ranked.filter((item) => !implicitPaths.has(item.absPath));
  const isMotion = ({ mimeType }: OutboundItem) => mimeType === 'image/gif' || mimeType.startsWith('video/');
  const motion = (explicit.length ? explicit : ranked).find(isMotion);
  return motion ? [motion] : ranked.filter((item) => !isMotion(item)).slice(0, MAX_X_IMAGES);
}

function defaultIncompleteNotice(skippedNames: string[]): string {
  const count = skippedNames.length;
  const named = skippedNames.filter(Boolean);
  return `⚠️ Attachment delivery incomplete: ${count} item${count === 1 ? '' : 's'} could not be sent`
    + (named.length > 0 ? ` (${named.join(', ')}).` : '.');
}

// Remote output may use another OS's path syntax. Recognize it for redaction
// only; this does not grant the local importer access to that path.
function isLocalImage(url: string): boolean {
  return Boolean(localTaskImagePath(url)) || path.win32.isAbsolute(url);
}

const RELATIVE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** 既不是网址 / 协议地址、也不是绝对路径的图片目标: 模型按工作目录写的相对路径(如 evidence/a.png)。 */
function isRelativeImageTarget(url: string): boolean {
  if (!url || url.includes('\0') || /^[a-z][a-z0-9+.-]*:/i.test(url) || /^(\/\/|[#?])/.test(url)) return false;
  if (path.isAbsolute(url) || path.win32.isAbsolute(url)) return false;
  return RELATIVE_IMAGE_EXTENSIONS.has(path.extname(url.split(/[?#]/)[0]!).toLowerCase());
}

/**
 * 相对路径的本机图片引用按工作目录补成绝对路径, 返回「原目标 → 绝对路径」。之后与绝对路径的图片走同一条
 * 导入与发送流程。只认落在 roots 内(解析符号链接后仍在内)、确实存在的常见图片文件; 找不到的原样留在
 * 正文里, 不猜测别的位置。实踩(2026-11-17): 回复里写 `![加载态](evidence/loading-68.png)`, 图片没发出,
 * 这段引用原样进了飞书卡片, 整张卡被平台拒绝, 这一轮的答案没送达。
 */
export async function resolveRelativeImageRefs(
  text: string,
  roots: readonly string[],
  io: { realpath?: (p: string) => Promise<string>; isFile?: (p: string) => Promise<boolean> } = {},
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const bases = roots.map((root) => root.trim()).filter((root) => root.length > 0);
  if (bases.length === 0 || !text.includes('![')) return resolved;
  const realpath = io.realpath ?? ((p: string) => fsp.realpath(p));
  const isFile = io.isFile ?? (async (p: string) => (await fsp.stat(p)).isFile());
  for (const ref of taskImageReferences(text)) {
    if (resolved.has(ref.url) || !isRelativeImageTarget(ref.url)) continue;
    const bare = ref.url.split(/[?#]/)[0]!;
    const candidates = [bare];
    try {
      const decoded = decodeURIComponent(bare);
      if (decoded !== bare && !decoded.includes('\0')) candidates.push(decoded);
    } catch { /* 不是合法的百分号编码: 只按原样找 */ }
    search: for (const base of bases) {
      for (const candidate of candidates) {
        const absPath = path.resolve(base, candidate);
        if (!isPathWithin(base, absPath)) continue;
        try {
          const [baseReal, targetReal] = await Promise.all([realpath(path.resolve(base)), realpath(absPath)]);
          if (!isPathWithin(baseReal, targetReal) || !(await isFile(targetReal))) continue;
        } catch {
          continue;
        }
        resolved.set(ref.url, absPath);
        break search;
      }
    }
  }
  return resolved;
}

/** 文本里是否存在任何托管媒体出站引用(快速前置判断, 避免无谓的收集开销)。 */
export function hasOutboundRefs(text: string): boolean {
  // 双协议:老 xdt-image + 媒体总仓 cindy-media(与 @cindy/im 解析器同口径)——
  // 漏了 cindy-media 会让只含总仓图的回帖跳过附件收集,图静默丢失。
  return (
    text.includes('xdt-image://') || text.includes('cindy-media://') || text.includes('xdt-file://')
    || taskImageReferences(text).some((ref) => isLocalImage(ref.url))
  );
}

const mediaLinkParser = unified().use(remarkParse).use(remarkGfm);

function visibleLabelText(node: PhrasingContent): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return '\n';
  return 'children' in node ? node.children.map(visibleLabelText).join('') : '';
}

/** Managed media links, excluding code examples; never interpret them as file paths. */
function managedMediaLinks(text: string): Array<{ url: string; start: number; end: number; label: string }> {
  if (!text.includes('cindy-media://')) return [];
  const tree = mediaLinkParser.parse(text);
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const refs: Array<{ url: string; start: number; end: number; label: string }> = [];
  visit(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'linkReference') return;
    const target = node.type === 'link' ? node : definitions.get(node.identifier);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (!target?.url.startsWith('cindy-media://') || start === undefined || end === undefined) return;
    const label = node.children.map(visibleLabelText).join('');
    refs.push({ url: target.url, start, end, label });
  });
  return refs;
}

/**
 * 收集出站附件并变换正文。收集失败(单个文件读不到/超限)只跳过该项,
 * 绝不抛错 —— 附件是回帖的增强, 不能因它失败拖垮 turn.end。
 */
export async function collectOutboundAttachments(
  finalText: string,
  extraImageAbsPaths: string[],
  deps: OutboundDeps,
): Promise<OutboundResult> {
  const readFile = deps.readFile ?? ((p: string) => fsp.readFile(p));
  const realpath = deps.realpath ?? ((p: string) => fsp.realpath(p));
  const items: OutboundItem[] = [];
  /** 工具结果旁路带来、回复里没有引用的媒体。 */
  const implicitPaths = new Set<string>();
  const sentFileAbsPaths = new Set<string>();
  const sentMediaPaths = new Set<string>();
  const mediaLimit = (p: string): number => deps.provider === 'x'
    ? guessMime(p) === 'image/gif' ? 15 * 1024 * 1024
      : guessMime(p).startsWith('video/') ? MAX_OUT_FILE_BYTES : MAX_OUT_IMAGE_BYTES
    : MAX_OUT_IMAGE_BYTES;
  const fileAbsPathByUrl = new Map<string, string | null>();
  let totalBytes = 0;
  const skippedNames: string[] = [];
  const skip = (name: string): void => {
    skippedNames.push(name);
  };
  const overLimitName = deps.formatOverLimitName ?? ((name: string, limitMiB: number) => `${name} (over ${limitMiB} MB)`);

  const isAllowedFilePath = async (absPath: string): Promise<boolean> => {
    const roots =
      deps.allowedFileRoots?.map((root) => root.trim()).filter((root) => root.length > 0) ?? [];
    if (roots.length === 0) {
      deps.log.warn(`outbound file attachment skipped without allowed roots (${absPath})`);
      return false;
    }

    const targetAbs = path.resolve(absPath);
    for (const root of roots) {
      const rootAbs = path.resolve(root);
      if (!isPathWithin(rootAbs, targetAbs)) continue;
      try {
        const [rootReal, targetReal] = await Promise.all([realpath(rootAbs), realpath(targetAbs)]);
        if (isPathWithin(rootReal, targetReal)) return true;
      } catch (err) {
        deps.log.warn(
          `outbound file attachment path check failed (${absPath}): ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    }

    deps.log.warn(`outbound file attachment skipped outside allowed roots (${absPath})`);
    return false;
  };

  const push = async (
    absPath: string,
    maxBytes: number,
    name: string,
    mimeOverride?: string,
  ): Promise<boolean> => {
    if (deps.provider === 'x' && sentMediaPaths.has(absPath)) return true;
    if (deps.provider === 'x' && ![
      'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime',
    ].includes(mimeOverride ?? guessMime(absPath))) {
      skip(name);
      return false;
    }
    if (items.length >= MAX_OUT_ATTACHMENTS) {
      skip(name);
      return false;
    }
    const mimeType = mimeOverride ?? guessMime(absPath);
    if (deps.provider === 'x' && deps.relayVideo && mimeType.startsWith('video/')) {
      sentMediaPaths.add(absPath);
      items.push({ absPath, name, mimeType });
      return true;
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(absPath);
    } catch (err) {
      skip(name);
      deps.log.warn(
        `outbound attachment read failed (${absPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    let sentMimeType = mimeType;
    let sentFileName = path.basename(absPath);
    if (
      bytes.length > maxBytes && bytes.length <= MAX_SHRINK_INPUT_BYTES
      && deps.shrinkImage && SHRINKABLE_IMAGE_MIMES.has(mimeType)
    ) {
      // 图片超过上限: 先压一份能发出去的副本。压不下来或压缩出错都按原来的超限处理, 不影响正文。
      const original = bytes.length;
      const smaller = await deps.shrinkImage(bytes, mimeType, maxBytes).catch(() => null);
      if (smaller && smaller.buffer.length > 0 && smaller.buffer.length <= maxBytes) {
        bytes = smaller.buffer;
        sentMimeType = smaller.mime;
        const ext = Object.entries(MIME_BY_EXT).find(([, mime]) => mime === smaller.mime)?.[0];
        if (ext && path.extname(sentFileName).toLowerCase() !== ext) sentFileName = `${path.parse(sentFileName).name}${ext}`;
        deps.log.warn(`outbound image compressed to fit the limit (${absPath}: ${original} -> ${bytes.length} bytes)`);
      }
    }
    if (
      bytes.length === 0 ||
      bytes.length > maxBytes ||
      totalBytes + bytes.length > MAX_OUT_TOTAL_BYTES
    ) {
      // 超过大小上限的在提示里写明上限: 只说「未能发送」用户不知道该压缩还是该重试。
      const limitBytes = bytes.length > maxBytes ? maxBytes : MAX_OUT_TOTAL_BYTES;
      skip(bytes.length === 0 ? name : overLimitName(name || path.basename(absPath), Math.floor(limitBytes / (1024 * 1024))));
      deps.log.warn(`outbound attachment skipped by size (${absPath}: ${bytes.length} bytes)`);
      return false;
    }
    totalBytes += bytes.length;
    sentMediaPaths.add(absPath);
    items.push({
      absPath,
      name,
      mimeType: sentMimeType,
      attachment: { name: sentFileName, mimeType: sentMimeType, dataBase64: bytes.toString('base64') },
    });
    return true;
  };

  // 引用扫描范围可以宽于正文(见 deps.refScanText)。下面两轮扫描一律用它,
  // 第 3 步的正文变换一律用 finalText —— 引用扫描可以覆盖被折叠的工作过程。
  const refScanText = deps.refScanText ?? finalText;

  // 1. 图片: 文本引用 + tool_result 旁路, 按 absPath 去重(模型常重复引用)
  const imageAbsPaths: string[] = [];
  const seenImage = new Set<string>();
  const imageNameByPath = new Map<string, string>();
  const imageRefs = taskImageReferences(refScanText).filter((ref) => isLocalImage(ref.url)
    || ref.url.startsWith('xdt-image://') || ref.url.startsWith('cindy-media://'));
  const visitedImageUrls = new Set<string>();
  for (const ref of imageRefs) {
    if (visitedImageUrls.has(ref.url)) continue;
    visitedImageUrls.add(ref.url);
    // Local images must already have been imported by the task-scoped adapter.
    if (isLocalImage(ref.url)) {
      const localPath = localTaskImagePath(ref.url);
      const name = attachmentDisplayName(ref.alt, localPath ?? ref.url);
      const limitMiB = localPath ? deps.localImageOverLimitMiB?.(localPath) : undefined;
      skip(limitMiB === undefined ? name : overLimitName(name, limitMiB));
      continue;
    }
    try {
      const { absPath } = deps.resolveImageUrl(ref.url);
      if (!seenImage.has(absPath)) {
        seenImage.add(absPath);
        imageAbsPaths.push(absPath);
        imageNameByPath.set(absPath, attachmentDisplayName(ref.alt, absPath));
      }
    } catch (err) {
      skip(attachmentDisplayName(ref.alt));
      deps.log.warn(
        `resolve xdt-image failed (${ref.url}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  for (const absPath of extraImageAbsPaths) {
    if (!seenImage.has(absPath)) {
      seenImage.add(absPath);
      imageAbsPaths.push(absPath);
      implicitPaths.add(absPath);
    }
  }
  for (const absPath of imageAbsPaths) {
    await push(absPath, mediaLimit(absPath), imageNameByPath.get(absPath) ?? attachmentDisplayName('', absPath));
  }

  if (deps.provider === 'x') {
    const seenLinks = new Set<string>();
    for (const ref of managedMediaLinks(refScanText)) {
      if (seenLinks.has(ref.url)) continue;
      seenLinks.add(ref.url);
      try {
        const { absPath } = deps.resolveImageUrl(ref.url);
        implicitPaths.delete(absPath);
        await push(absPath, mediaLimit(absPath), attachmentDisplayName(ref.label, absPath));
      } catch {
        skip(attachmentDisplayName(ref.label));
        deps.log.warn('outbound managed media link could not be read');
      }
    }
  }

  // 2. 文件引用(去重同上)
  const seenFile = new Set<string>();
  for (const ref of collectXdtFileRefs(refScanText)) {
    const url = ref.url;
    if (fileAbsPathByUrl.has(url)) continue;
    let absPath: string;
    try {
      absPath = xdtFileUrlToAbsPath(url);
      fileAbsPathByUrl.set(url, absPath);
    } catch {
      fileAbsPathByUrl.set(url, null);
      skip(attachmentDisplayName(ref.alt));
      deps.log.warn('outbound file attachment skipped because xdt-file URL was invalid');
      continue;
    }
    if (seenFile.has(absPath)) continue;
    seenFile.add(absPath);
    const name = attachmentDisplayName(ref.alt, absPath);
    if (!(await isAllowedFilePath(absPath))) {
      skip(name);
      continue;
    }
    implicitPaths.delete(absPath);
    if (await push(absPath, deps.provider === 'x' ? mediaLimit(absPath) : MAX_OUT_FILE_BYTES, name)) sentFileAbsPaths.add(absPath);
  }

  const selected = deps.provider === 'x' ? selectXMedia(items, implicitPaths) : items;
  for (const item of items) {
    if (selected.includes(item)) continue;
    sentFileAbsPaths.delete(item.absPath);
    // 旁路带来的预览图回复里没提过，让位不算发送失败，不写进公开回帖。
    if (!implicitPaths.has(item.absPath)) skip(item.name);
    deps.log.warn(`outbound attachment omitted by X media limits (${item.absPath})`);
  }
  const xMediaIds: string[] = [];
  for (const item of selected) {
    if (item.attachment || !deps.relayVideo) continue;
    try {
      xMediaIds.push(await deps.relayVideo(item.absPath, item.mimeType));
    } catch (err) {
      sentFileAbsPaths.delete(item.absPath);
      skip(item.name);
      deps.log.warn(`outbound video relay failed: ${(err as { code?: string }).code ?? (err instanceof Error ? err.name : 'unknown')}`);
    }
  }

  // Collection is not a delivery receipt. Keep captions without claiming the channel sent them.
  const imageUrls = new Map([...visitedImageUrls].map((url) => [url, url]));
  let deliveryText = finalText;
  if (deps.provider === 'x') {
    for (const ref of managedMediaLinks(finalText).reverse()) {
      deliveryText = deliveryText.slice(0, ref.start) + ref.label + deliveryText.slice(ref.end);
    }
  }
  let captionText = rewriteTaskImageReferences(deliveryText, imageUrls, (ref) =>
    ref.alt ? `🖼️ _${ref.alt.replace(/[*_\[\]\\]/g, '\\$&')}_` : '',
  );
  if (deps.provider === 'x') {
    // Links have become captions; remove their now-unused private definitions too.
    const definitions: Definition[] = [];
    visit(mediaLinkParser.parse(captionText), 'definition', (node) => {
      if (node.url.startsWith('cindy-media://')) definitions.push(node);
    });
    for (const node of definitions.reverse()) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) captionText = captionText.slice(0, start) + captionText.slice(end);
    }
  }
  const transformed = transformXdtRefs(captionText, {
    file: ({ alt, url }) => {
      const absPath = fileAbsPathByUrl.get(url);
      return absPath !== null && absPath !== undefined && sentFileAbsPaths.has(absPath) ? '' : alt;
    },
  });
  const skipped = skippedNames.length;
  const warning = skipped > 0 ? (deps.formatIncompleteNotice ?? defaultIncompleteNotice)(skippedNames) : '';
  const text = warning
    ? `${transformed.trimEnd()}${transformed.trim().length > 0 ? '\n\n' : ''}${warning}`
    : transformed;

  const attachments = selected.flatMap((item) => (item.attachment ? [item.attachment] : []));
  return { text, attachments, xMediaIds, skipped };
}
