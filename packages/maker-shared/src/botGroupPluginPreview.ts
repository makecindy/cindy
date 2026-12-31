import { Lexer, walkTokens } from 'marked';
import { groupPluginCaption, groupPluginLink, groupPluginSharePath, type BotGroupPluginCard, type GroupPluginLinkPreview, type GroupPluginPresentation } from './botGroupPluginShare.js';

function groupPluginProseLines(text: string) {
  const inCode = new Set<number>();
  if (text.includes('`') || text.includes('~~~')) {
    const indexed = text.replaceAll('/s/', (_, offset) => '/s/' + offset + '/');
    walkTokens(Lexer.lex(indexed), token => {
      if (token.type !== 'code' && token.type !== 'codespan') return;
      for (const match of token.raw.matchAll(/\/s\/(\d+)\//g)) inCode.add(Number(match[1]));
    });
  }
  const prose = inCode.size ? text.replaceAll('/s/', (path, offset) => inCode.has(offset) ? ' ' : path) : text;
  return prose.split('\n').map(line => /^(?: {4}|\t|\s*>)/.test(line) ? '' : line);
}

export function groupPluginUrls(text: string, base: string): string[] {
  if (!base || !text.includes('/s/')) return [];
  const urls = new Set<string>();
  for (const plain of groupPluginProseLines(text)) {
    for (const match of plain.matchAll(/(?:^|[\s(<[:;［【「“"'（：，、\u3400-\u9fff])(https:\/\/[a-z0-9.-]+(?::\d+)?\/s\/[a-zA-Z0-9_-]{32})(?=$|[\s)>\]］】」”"'），。、！；：\u3400-\u9fff]|[.,!;:](?=\s|$))/g)) {
      if (groupPluginSharePath(match[1]!, base)) urls.add(match[1]!);
    }
  }
  return [...urls];
}

export function groupPluginPresentation(body: string, card: BotGroupPluginCard | undefined, previews: GroupPluginLinkPreview[]): GroupPluginPresentation | null {
  const links = previews.filter(link => !link.failed);
  const legacy = !card && body.includes('[[cindy:org-plugin:') ? groupPluginLink(body) : null;
  const market = card?.data ?? (legacy?.organizationPluginId ? { scope: 'organization' as const, pluginId: legacy.organizationPluginId } : undefined);
  if (!market && !links.length) return null;
  let caption = legacy?.organizationPluginId ? legacy.caption : groupPluginCaption(body, card);
  if (links.length) {
    const cardUrls = new Set(links.map(link => link.url));
    const prose = groupPluginProseLines(caption);
    caption = caption.split('\n').filter((line, index) => line !== prose[index] || !cardUrls.has(line.trim())).join('\n').trimEnd();
  }
  return { caption, market, links };
}
