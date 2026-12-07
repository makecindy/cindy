import { cardPrSlotKey, prStatusKey, sessionPrUrl, isPrHost, type PrIdentity } from '@cindy/maker-shared';
/**
 * prRefExtractor — 从消息文本中确定性提取 GitHub PR 与 GitLab MR 链接(纯函数,零依赖)。
 *
 * 设计取舍(规则 9:确定性逻辑用代码不用 prompt):
 *   - 只认完整的 github.com PR URL 或 HTTPS GitLab MR URL,不做 "#123" 裸编号推断(裸编号无法确定仓库,
 *     且 issue / PR 无法区分,误报率高)。
 *   - 调用方限定只扫 user / assistant 两种角色的消息:tool_result 里出现的 PR 列表
 *     (如 `gh pr list` 输出 20 条)是噪音,会污染"本对话在处理哪条 PR"的语义。
 */

/** 一条被识别出的 PR 引用(尚未带状态)。 */
export interface PrRef extends PrIdentity {
  owner: string;
  repo: string;
  prNumber: number;
  /** 规范化后的 PR 首页 URL(去掉 /files 等子路径与 query/hash)。 */
  url: string;
}

const PR_URL_RE = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\b/g;

/**
 * 提取文本中所有 PR/MR 引用,按 (provider, host, owner, repo, number) 去重,保持首次出现顺序。
 */
export function extractPrRefs(text: string): PrRef[] {
  const seen = new Set<string>();
  const refs: PrRef[] = [];
  const mrPattern =
    /https:\/\/([^/\s<>"'`]+)\/((?:[A-Za-z0-9_.-]+\/)+)([A-Za-z0-9_.-]+)\/-\/merge_requests\/([1-9]\d*)\b/g;
  const candidates: Array<{ index: number; ref: PrRef }> = [];
  for (const m of text.matchAll(PR_URL_RE)) {
    const owner = m[1].toLowerCase();
    const repo = m[2].replace(/\.git$/, '').toLowerCase();
    const prNumber = Number(m[3]);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) continue;
    candidates.push({
      index: m.index!,
      ref: { owner, repo, prNumber, url: `https://github.com/${owner}/${repo}/pull/${prNumber}` },
    });
  }
  for (const m of text.matchAll(mrPattern)) {
    const host = m[1].toLowerCase();
    const owner = m[2].slice(0, -1).toLowerCase();
    const repo = m[3].toLowerCase();
    const prNumber = Number(m[4]);
    if (
      !isPrHost(host) ||
      !Number.isSafeInteger(prNumber) ||
      `${owner}/${repo}`.split('/').some((p) => p === '.' || p === '..')
    )
      continue;
    const ref = { provider: 'gitlab' as const, host, owner, repo, prNumber };
    candidates.push({ index: m.index!, ref: { ...ref, url: sessionPrUrl(ref) } });
  }
  for (const { ref } of candidates.sort((a, b) => a.index - b.index)) {
    const key = prStatusKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

/**
 * 卡片指向某条 PR 的标记,与 renderer 订阅卡片 PR 状态的同一组(ghostCardPrStatus SLOT_ATTR_RE):
 * 状态位 pr-status 只在跟进中出现,未跟进的卡片靠 pr-open-only / pr-merge-ready,已合并或关闭的
 * 卡片还有 task-archive。库里存的是净化后的 html,净化器对四者用同一套校验,只保留合格值。
 * 净化后正文和属性值里的尖括号都已转义(属性值里的引号也是),所以只在 `<…>` 起始标签内读标记,
 * 正文里写着同样字样的文字不算。<style> 是净化器唯一原样保留内容的标签(且已剥掉其中的闭合序列),先整块去掉。
 */
const CARD_STYLE_BLOCK_RE = /<style>[\s\S]*?<\/style>/g;
const CARD_START_TAG_RE = /<[a-zA-Z][^>]*>/g;
const CARD_PR_ATTR_RE = /\sdata-ghost-(?:pr-status|pr-open-only|pr-merge-ready|task-archive)="([^"]+)"/g;
/** SQL 预筛用的子串(LIKE 模式);命中后仍以 CARD_PR_ATTR_RE + 校验为准。 */
export const CARD_PR_ATTR_LIKE = ['%data-ghost-pr-%', '%data-ghost-task-archive=%'] as const;

/** 卡片 html 是否带有指向 PR 的标记(未校验值,供落库后是否触发登记的快速判断)。 */
export function cardHtmlMayDeclarePr(html: string): boolean {
  return / data-ghost-(?:pr-status|pr-open-only|pr-merge-ready|task-archive)="/.test(html);
}

/**
 * 从净化后的插件卡片 html 里取这张卡对应的 PR。
 * GitHub 写 `owner/repo#123`,GitLab 写规范化的完整 MR 链接,和卡片状态位同一套校验。
 * 只认这些标记,不扫卡片正文:正文里可能列着别的 PR,不代表这张卡讲的是它们。
 */
export function extractCardPrRefs(html: string): PrRef[] {
  const urls: string[] = [];
  for (const tag of html.replace(CARD_STYLE_BLOCK_RE, '').matchAll(CARD_START_TAG_RE)) {
    for (const m of tag[0].matchAll(CARD_PR_ATTR_RE)) {
      const value = m[1].trim();
      if (!cardPrSlotKey(value)) continue;
      const short = /^([^/#]+)\/([^/#]+)#(\d+)$/.exec(value);
      urls.push(short ? `https://github.com/${short[1]}/${short[2]}/pull/${short[3]}` : value);
    }
  }
  return urls.length > 0 ? extractPrRefs(urls.join('\n')) : [];
}

/**
 * 把一条消息的 content(string 或结构化对象)转成可扫描的文本。
 * 结构化 content 用 JSON.stringify 兜底——URL 出现在嵌套字段里也能命中。
 */
export function messageContentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return '';
  }
}
