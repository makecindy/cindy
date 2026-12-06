/**
 * ghost_forge_guide 的分章投递。
 *
 * 手册整本 ~120KB,必超单次 MCP 工具结果上限(见 #890),因此:
 * 无参调用返回目录，传 section(章号或标题关键词)读取正文。
 * 目录包含 `## ` 章节和正式编号的小节，父章仍可一次读取。
 *
 * 纯函数,不依赖 deps;对"没有任何 ## 标题"的退化输入按整本原样返回,
 * 保持旧行为(短手册无需分章)。
 */

export interface ForgeGuideSectionHit {
  ok: true;
  text: string;
}

export interface ForgeGuideSectionMiss {
  ok: false;
  /** ambiguous=true 时是歧义候选,否则是全部可用章节标题 */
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
    // Only child numbers of the current chapter are global references. Examples
    // such as "1. 先选界面" are local steps and only set the subsection boundary.
    const addressable = level === 2
      || (chapterNumber !== undefined && number?.startsWith(`${chapterNumber}.`) === true);
    headings.push({ line: index, level, title, number, addressable });
  });
  return headings;
}

/** 目录:开场白 + 可查标题 + 取章提示。没有 ## 标题时整本原样返回。 */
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

/**
 * 取命中标题到下一个同级或更高层级标题之前的正文。
 * 章号只按完整编号匹配(允许末尾多一个点)。关键词优先沿用原有的章标题匹配，
 * 章标题未命中时再查小节，避免开放小节后让旧查询产生歧义。
 * 关键词命中多章返回歧义候选;零命中返回全部章节标题。
 * 没有任何 `## ` 标题的退化手册无章可取,任何 query 都整本原样返回。
 */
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

  const matches = sections.filter(({ title }) => title.toLowerCase().includes(q));
  const chapters = matches.filter(({ level }) => level === 2);
  const byKeyword = chapters.length > 0 ? chapters : matches;
  if (byKeyword.length === 1) return readSection(byKeyword[0]);
  if (byKeyword.length > 1) {
    return { ok: false, candidates: byKeyword.map(({ title }) => title), ambiguous: true };
  }
  return { ok: false, candidates: allTitles, ambiguous: false };
}
