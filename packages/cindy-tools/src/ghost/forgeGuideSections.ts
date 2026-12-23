export interface ForgeGuideSectionHit {
  ok: true;
  text: string;
}

export interface ForgeGuideSectionMiss {
  ok: false;
  candidates: string[];
  ambiguous: boolean;
}

export type ForgeGuideSectionResult = ForgeGuideSectionHit | ForgeGuideSectionMiss;

interface GuideHeading {
  line: number;
  level: number;
  title: string;
  number?: string;
  addressable: boolean;
}

function readHeadings(lines: string[]): GuideHeading[] {
  const headings: GuideHeading[] = [];
  let chapterNumber: string | undefined;
  lines.forEach((line, index) => {
    const match = line.match(/^(#{2,6}) (.+)$/);
    if (!match) return;
    const [, hashes, title] = match;
    const level = hashes.length;
    const number = title.match(/^(\d+(?:\.\d+)*[a-z]?)\.?(?:\s|$)/i)?.[1]?.toLowerCase();
    if (level === 2) chapterNumber = number;
    const addressable = level === 2
      || (chapterNumber !== undefined && number?.startsWith(`${chapterNumber}.`) === true);
    headings.push({ line: index, level, title, number, addressable });
  });
  return headings;
}

export function buildForgeGuideToc(guide: string): string {
  const lines = guide.split("\n");
  const sections = readHeadings(lines).filter((heading) => heading.addressable);
  if (sections.length === 0) return guide;
  const preamble = lines.slice(0, sections[0].line).join("\n").trimEnd();
  return [
    ...(preamble ? [preamble, ""] : []),
    "## 目录",
    "",
    ...sections.map(({ level, title }) => `${"  ".repeat(level - 2)}- ${title}`),
    "",
    '整本手册超出单次工具结果上限,按需取章:再次调用并传 section,章号(如 {"section":"4.7"})或标题关键词(如 {"section":"network"})均可。',
  ].join("\n");
}

export function extractForgeGuideSection(
  guide: string,
  query: string,
): ForgeGuideSectionResult {
  const lines = guide.split("\n");
  const headings = readHeadings(lines);
  const sections = headings.filter((heading) => heading.addressable);
  if (sections.length === 0) return { ok: true, text: guide };
  const allTitles = sections.map(({ title }) => title);

  const q = query.trim().replace(/\.$/, "").toLowerCase();
  if (!q) {
    return { ok: false, candidates: allTitles, ambiguous: false };
  }

  const readSection = (section: GuideHeading): ForgeGuideSectionHit => {
    const next = headings.find((heading) => heading.line > section.line && heading.level <= section.level);
    return { ok: true, text: lines.slice(section.line, next?.line).join("\n").trimEnd() };
  };

  if (/^\d+(?:\.\d+)*[a-z]?$/.test(q)) {
    const section = sections.find(({ number }) => number === q);
    return section ? readSection(section) : { ok: false, candidates: allTitles, ambiguous: false };
  }

  if (/^mcp\s+apps?(?:\s*标准)?$/.test(q)) {
    const interactiveViews = sections.find(({ number, title }) => number === '4.23' && title.includes('mcpApps.ui'));
    if (interactiveViews) return readSection(interactiveViews);
  }

  const matches = sections.filter(({ title }) => title.toLowerCase().includes(q));
  const chapters = matches.filter(({ level }) => level === 2);
  const byKeyword = chapters.length > 0 ? chapters : matches;
  if (byKeyword.length === 1) return readSection(byKeyword[0]);
  if (byKeyword.length > 1) {
    return { ok: false, candidates: byKeyword.map(({ title }) => title), ambiguous: true };
  }
  return { ok: false, candidates: allTitles, ambiguous: false };
}
