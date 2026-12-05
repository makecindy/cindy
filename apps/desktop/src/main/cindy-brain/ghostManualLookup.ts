import type { CindyGhostManualHit, CindyGhostManualRequest, CindyGhostManualResult } from 'cindy-tools';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import { readInstalledGhostManual, visitInstalledManualUnit } from './ghostManual.js';

export function invalidManualArgument(message: string): CindyGhostManualResult {
  return { ok: false, content: '', manual: [], errorCode: 'MANUAL_INVALID_ARGUMENT', message };
}

function outline(content: string) {
  const headings: Array<{ section: string; line: number; depth: number; start: number }> = [];
  let fence = '';
  let line = 0;
  let previous: { section: string; line: number; start: number } | undefined;
  for (const match of content.matchAll(/[^\n]*(?:\n|$)/g)) {
    line++;
    const value = match[0].trimEnd();
    const preceding = previous;
    previous = undefined;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(value);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
    } else if (marker) {
      fence = marker[1]!;
    } else {
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(value);
      if (heading) {
        headings.push({ section: heading[2]!.replace(/\s+#+$/, '').trim(), depth: heading[1]!.length, line, start: match.index });
      } else if (preceding && /^ {0,3}(?:=+|-+)$/.test(value)) {
        headings.push({ ...preceding, depth: value.trimStart().startsWith('=') ? 1 : 2 });
      } else if (/^ {0,3}(?![*+-](?:\s|$))[^\s#>]/.test(value) &&
          !/^([*_-])(?:[ \t]*\1){2,}$/.test(value.trimStart())) {
        previous = { section: value.trim(), line, start: match.index };
      }
    }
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
    const key = normalized(title);
    let candidates = headings.filter(entry => entry.section === title);
    if (!candidates.length && key) candidates = headings.filter(entry => normalized(entry.section) === key);
    if (!candidates.length && key) candidates = headings.filter(entry => normalized(entry.section).includes(key));
    if (!candidates.length && /^:\d+$/.test(title)) candidates = headings.filter(entry => entry.line === Number(title.slice(1)));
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
        const lines = body.split('\n');
        let best = -1;
        let score = 0;
        let position = 0;
        const seen = new Set<string>();
        for (const [line, value] of lines.entries()) {
          const lower = value.normalize('NFKC').toLowerCase();
          const matched = terms.filter(term => lower.includes(term));
          for (const term of matched) seen.add(term);
          if (matched.length > score) {
            score = matched.length; best = line; position = lower.indexOf(matched[0]!);
          }
        }
        if (best < 0) continue;
        totalHits++;
        const before = lines.slice(Math.max(0, best - 3), best).join('\n').slice(-400);
        const after = lines.slice(best + 1, best + 5).join('\n').slice(0, 600);
        const snippet = [before, lines[best]!.slice(Math.max(0, position - 180), position + 600), after].filter(Boolean).join('\n');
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
