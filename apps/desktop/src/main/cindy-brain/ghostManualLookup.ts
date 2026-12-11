import type { CindyGhostManualHit, CindyGhostManualRequest, CindyGhostManualResult } from 'cindy-tools';
import { Lexer, Tokenizer, type Token, type Tokens } from 'marked';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { readInstalledGhostManual, visitInstalledManualUnit } from './ghostManual.js';

export function invalidManualArgument(message: string): CindyGhostManualResult {
  return { ok: false, content: '', manual: [], errorCode: 'MANUAL_INVALID_ARGUMENT', message };
}

function outline(content: string) {
  const headings: Array<{ section: string; line: number; depth: number; start: number }> = [];
  const source = content.replace(/\r\n?/g, '\n');
  const offsets = new WeakMap<Token, number>();
  const locate = (remaining: string, token: Tokens.Heading | undefined) => {
    if (token) offsets.set(token, source.length - remaining.length);
    return token;
  };
  const tokenizer = new class extends Tokenizer {
    override heading(remaining: string) { return locate(remaining, super.heading(remaining)); }
    override lheading(remaining: string) { return locate(remaining, super.lheading(remaining)); }
  }();
  let sourceStart = 0;
  let originalStart = 0;
  let line = 1;
  for (const token of Lexer.lex(source, { gfm: true, tokenizer })) {
    if (token.type !== 'heading') continue;
    const offset = offsets.get(token)!;
    while (sourceStart < offset) {
      if (source[sourceStart] === '\n') {
        line++;
        if (content.startsWith('\r\n', originalStart)) originalStart++;
      }
      sourceStart++;
      originalStart++;
    }
    headings.push({ section: token.text.trim(), depth: token.depth, line, start: originalStart });
  }
  return headings;
}

function normalized(title: string): string {
  return title.normalize('NFKC').trim().replace(/^#+\s*/, '')
    .replace(/^(?:第[一二三四五六七八九十百\d]+[章节]|\(?[一二三四五六七八九十百\d]+(?:\.\d+)*(?:[.)、:]|(?=\s)))\s*/, '')
    .trim().toLowerCase();
}

export async function lookupManual(ghost: InstalledGhost, request: CindyGhostManualRequest): Promise<CindyGhostManualResult> {
  const selected = request.section !== undefined || request.toc || request.offset !== undefined || request.limit !== undefined;
  const items = ghost.manifest.manual?.items ?? [];
  const path = request.path ?? (selected && items.length === 1 ? items[0]!.name : undefined);
  const result = await readInstalledGhostManual(ghost, path);
  if (!selected || !result.ok) return result;
  if (path === undefined) return { ...result, message: '请选择 manual 中的逻辑 name 作为 path。' };
  const headings = outline(result.content);
  const toc = headings.map(({ section, line, depth }) => ({ section, line, depth }));
  if (request.toc) return { ...result, content: '', toc };
  let content = result.content;
  if (request.section !== undefined) {
    const title = request.section.trim();
    let candidates: typeof headings;
    if (/^:\d+$/.test(title)) {
      const line = Number(title.slice(1));
      candidates = headings.filter(entry => entry.line === line);
    } else {
      const key = normalized(title);
      candidates = headings.filter(entry => entry.section === title);
      if (!candidates.length && key) candidates = headings.filter(entry => normalized(entry.section) === key);
      if (!candidates.length && key) candidates = headings.filter(entry => normalized(entry.section).includes(key));
    }
    if (candidates.length !== 1) return { ...result, content: '', toc, message: '章节未命中或不唯一；复制目录标题，或用 section=":行号" 精确选择。' };
    const current = candidates[0]!;
    const next = headings.find(entry => entry.start > current.start && entry.depth <= current.depth);
    content = content.slice(current.start, next?.start);
  }
  const offset = request.offset ?? 0;
  if (offset > content.length) return invalidManualArgument('offset 超出正文长度：' + content.length);
  const end = Math.min(content.length, offset + (request.limit ?? 12000));
  return { ...result, content: content.slice(offset, end), totalChars: content.length, remainingChars: content.length - end,
    truncated: end < content.length, ...(end < content.length ? { nextOffset: end, message: '保留原参数，用 offset=nextOffset 续读。' } : {}) };
}

export async function searchManuals(ghosts: InstalledGhost[], request: CindyGhostManualRequest): Promise<CindyGhostManualResult> {
  const terms = [...new Set(request.query!.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}_]+/gu))];
  if (!terms.length) return invalidManualArgument('query 需要至少一个关键词。');
  const ranked: Array<{ score: number; hit: CindyGhostManualHit }> = [];
  const offset = request.offset ?? 0;
  const pageSize = Math.min(request.limit ?? 5, 20);
  const keep = offset + pageSize;
  let totalHits = 0;
  let incomplete = false;
  let toc: CindyGhostManualResult['toc'];
  for (const ghost of ghosts) {
    const visit = (path: string, content: string) => {
      const headings = outline(content);
      if (request.path !== undefined) toc = headings.map(({ section, line, depth }) => ({ section, line, depth }));
      const sections = [{ start: 0, section: null, line: 1 }, ...headings];
      for (const [index, heading] of sections.entries()) {
        const body = content.slice(heading.start, sections[index + 1]?.start);
        const lines = body.split(/\r\n|[\r\n]/);
        let best = -1;
        let score = 0;
        let matchedExcerpt = '';
        const seen = new Set<string>();
        for (const [line, value] of lines.entries()) {
          const normalizedLine = value.normalize('NFKC');
          const lower = normalizedLine.toLowerCase();
          const matched = terms.filter(term => lower.includes(term));
          for (const term of matched) seen.add(term);
          if (matched.length > score) {
            score = matched.length; best = line;
            const position = lower.indexOf(matched[0]!);
            const excerptLine = normalizedLine.length === lower.length ? normalizedLine : lower;
            matchedExcerpt = excerptLine.slice(Math.max(0, position - 180), position + 600);
          }
        }
        if (best < 0) continue;
        totalHits++;
        const before = lines.slice(Math.max(0, best - 3), best).join('\n').slice(-400);
        const after = lines.slice(best + 1, best + 5).join('\n').slice(0, 600);
        const snippet = [before, matchedExcerpt, after].filter(Boolean).join('\n');
        ranked.push({ score: seen.size * 1000 + score, hit: { ghost_id: ghost.manifest.id,
          ...(ghost.namespaceState === 'pending' ? {} : deliveryNamespaceFields(ghost)), path, section: heading.section,
          line: heading.line + best, snippet } });
        if (ranked.length >= keep + 128) {
          ranked.sort((left, right) => right.score - left.score);
          ranked.length = keep;
        }
      }
    };
    if (request.path !== undefined) {
      const read = await readInstalledGhostManual(ghost, request.path);
      if (!read.ok) return read;
      visit(request.path, read.content);
    } else {
      for (const item of ghost.manifest.manual?.items ?? []) {
        if (!await visitInstalledManualUnit(ghost, item, visit)) incomplete = true;
      }
    }
  }
  ranked.sort((left, right) => right.score - left.score);
  const end = Math.min(totalHits, keep);
  const hits = ranked.slice(offset, end).map(entry => entry.hit);
  const manual = !hits.length && ghosts.length === 1 ? (ghosts[0]!.manifest.manual?.items ?? []).map(({ name, description }) => ({ name, description })) : [];
  return { ok: true, content: '', manual, hits, totalHits, ...(!hits.length && toc ? { toc } : {}), truncated: end < totalHits, ...(end < totalHits ? { nextOffset: end } : {}),
    message: (incomplete ? '部分手册不可读取或达到扫描上限。' : '') + (hits.length
      ? '片段不是全文。以命中的 ghost_id、namespace（如有）、path、section（非空时）调用 ghost_manual 阅读完整条款；更多命中用 offset=nextOffset。'
      : '无匹配。换关键词，或用 ghost_list 查看当前会话可用插件。') };
}
