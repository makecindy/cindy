import { cardPrSlotKey, prStatusKey, sessionPrUrl, isPrHost, type PrIdentity } from '@cindy/maker-shared';

export interface PrRef extends PrIdentity {
  owner: string;
  repo: string;
  prNumber: number;
  url: string;
}

const PR_URL_RE = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\b/g;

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

const CARD_STYLE_BLOCK_RE = /<style>[\s\S]*?<\/style>/g;
const CARD_START_TAG_RE = /<[a-zA-Z][^>]*>/g;
const CARD_PR_ATTR_RE = /\sdata-ghost-(?:pr-status|pr-open-only|pr-merge-ready|task-archive)="([^"]+)"/g;
export const CARD_PR_ATTR_LIKE = ['%data-ghost-pr-%', '%data-ghost-task-archive=%'] as const;

export function cardHtmlMayDeclarePr(html: string): boolean {
  return / data-ghost-(?:pr-status|pr-open-only|pr-merge-ready|task-archive)="/.test(html);
}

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

export function messageContentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return '';
  }
}
