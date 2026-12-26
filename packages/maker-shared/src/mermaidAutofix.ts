const MAX_REPAIR_LINE_LENGTH = 2_000;

const MAX_REPAIR_SOURCE_LENGTH = 100_000;

const UNICODE_ARROW_RE = /[→⟶➔➜⇒⟹]/g;

const NODE_LABEL_DANGER_RE = /[:;=&#<>(){}[\]\\/→⟶➔➜⇒⟹]/;

const SHAPE_MODIFIER_HEAD = new Set(['(', '{', '[', '/', '\\']);

function mapOutsideQuotes(line: string, fn: (segment: string) => string): string {
  const parts = line.split('"');
  return parts.map((p, i) => (i % 2 === 0 ? fn(p) : p)).join('"');
}

const SHAPE_ENDS = new Map([
  ['([', '])'],
  ['[(', ')]'],
  ['[[', ']]'],
  ['{{', '}}'],
  ['((', '))'],
  ['(((', ')))'],
  ['[/', '/]'],
  ['[\\', '/]'],
  ['>', ']'],
]);
const LABEL_BRACKET_ENDS = new Map([['(', ')'], ['[', ']'], ['{', '}']]);

function indexLabelEnds(line: string) {
  const Offsets = line.length > 0xffff ? Uint32Array : Uint16Array;
  const bracketEnds = new Map([...LABEL_BRACKET_ENDS.values()].map(
    (end) => [end, new Offsets(line.length + 1)],
  ));
  const shapeEnds = new Map([...new Set(SHAPE_ENDS.values())].map(
    (end) => [end, new Offsets(line.length + 1)],
  ));
  const allEnds = [...bracketEnds, ...shapeEnds];
  let nextQuote = -1;

  for (let i = line.length - 1; i >= 0; i--) {
    const char = line[i];
    let next = i + 1;
    const bracketEnd = LABEL_BRACKET_ENDS.get(char);
    if (bracketEnd) {
      next = bracketEnds.get(bracketEnd)![next] || line.length;
    } else if (char === '"') {
      if (nextQuote !== -1) next = nextQuote + 1;
      nextQuote = i;
    }

    for (const [end, offsets] of allEnds) {
      const matches = line.startsWith(end, i) || (end === '/]' && line.startsWith('\\]', i));
      offsets[i] = matches ? i + end.length : offsets[next];
    }
  }
  return { bracketEnds, shapeEnds };
}

function replaceArrowsOutsideLabels(line: string): string {
  if (line.search(UNICODE_ARROW_RE) === -1) return line;
  const protectedStarts = /"[^"]*(?:"|$)|(?<!-)--+>|(?<!=)==+>|(?<!\.)-?\.+->|(?<=[\p{L}\p{N}\p{M}_.!,?#$%*+/:&'`\\-])(?:\({2,3}|\(\[|\[[[(/\\]|\{\{|>)/gu;
  let result = '';
  let start = 0;
  let labelEnds: ReturnType<typeof indexLabelEnds> | undefined;
  for (let match = protectedStarts.exec(line); match; match = protectedStarts.exec(line)) {
    const token = match[0];
    const shapeEnd = SHAPE_ENDS.get(token);
    if (!shapeEnd && token[0] !== '"') continue;
    if (shapeEnd) {
      labelEnds ??= indexLabelEnds(line);
      const end = labelEnds.shapeEnds.get(shapeEnd)![protectedStarts.lastIndex];
      if (!end) continue;
      protectedStarts.lastIndex = end;
    }
    result += line.slice(start, match.index).replace(UNICODE_ARROW_RE, '-->');
    result += line.slice(match.index, protectedStarts.lastIndex);
    start = protectedStarts.lastIndex;
  }
  return result + line.slice(start).replace(UNICODE_ARROW_RE, '-->');
}

function flowchartStartOffset(lines: string[]): { offset: number; directiveHeader: boolean } {
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (close > 0) start = close + 1;
  }
  const declaration = /^(flowchart|graph)\b/;
  const offsetAt = (line: number) => lines.slice(0, line).reduce((offset, value) => offset + value.length + 1, 0);
  let directiveHeader = false;
  for (let i = start; i < lines.length; i++) {
    let t = lines[i].trimStart();
    let commented = false;
    while (commented || t.startsWith('%%') || t.startsWith('//')) {
      const begin = t.indexOf('%%{');
      if (begin < 0) break;
      commented ||= begin > 0;
      let end = t.indexOf('}%%', begin + 3);
      while (end < 0 && i + 1 < lines.length) {
        t = lines[++i];
        end = t.indexOf('}%%');
        directiveHeader = true;
      }
      if (end < 0) return { offset: -1, directiveHeader: false };
      t = t.slice(end + 3).trimStart();
    }
    if (commented || !t || t.startsWith('%%') || t.startsWith('//')) continue;
    if (!declaration.test(t)) return { offset: -1, directiveHeader: false };
    const inlineDirective = lines[i].trimStart().startsWith('%%');
    return {
      offset: offsetAt(i) + lines[i].length - t.length,
      directiveHeader: directiveHeader || inlineDirective,
    };
  }
  return { offset: -1, directiveHeader: false };
}

function quoteEdgeLabels(segment: string): string {
  return segment.replace(/\|([^|"]+)\|/g, (full, label: string) => {
    const trimmed = label.trim();
    if (!trimmed) return full;
    return `|"${trimmed}"|`;
  });
}

function makeNodeLabelQuoter(re: RegExp, open: string, close: string) {
  return (segment: string): string =>
    segment.replace(re, (full, id: string, label: string) => {
      if (SHAPE_MODIFIER_HEAD.has(label[0])) return full;
      if (!NODE_LABEL_DANGER_RE.test(label)) return full;
      return `${id}${open}"${label}"${close}`;
    });
}

const quoteSquareLabels = makeNodeLabelQuoter(/([A-Za-z0-9_-]+)\[([^[\]"|]+)\]/g, '[', ']');
const quoteRoundLabels = makeNodeLabelQuoter(/([A-Za-z0-9_-]+)\(([^()"|]+)\)/g, '(', ')');
const quoteCurlyLabels = makeNodeLabelQuoter(/([A-Za-z0-9_-]+)\{([^{}"|]+)\}/g, '{', '}');

function repairLines(source: string, flowchart: boolean, startsOnNewLine = true): string {
  return source.split('\n').map((line, index) => {
    const atLineStart = index > 0 || startsOnNewLine;
    if (atLineStart && /^\s*\/\//.test(line)) return line.replace(/^(\s*)\/\//, '$1%%');
    if (!flowchart || !line.trim() || (atLineStart && line.trimStart().startsWith('%%'))) {
      return line;
    }
    let fixed = atLineStart ? line.replace(/^(\s*subgraph\s+[A-Za-z0-9_-]+)\[/, '$1 [') : line;
    fixed = mapOutsideQuotes(fixed, quoteEdgeLabels);
    fixed = mapOutsideQuotes(fixed, quoteSquareLabels);
    fixed = mapOutsideQuotes(fixed, quoteRoundLabels);
    fixed = mapOutsideQuotes(fixed, quoteCurlyLabels);
    return replaceArrowsOutsideLabels(fixed);
  }).join('\n');
}

function findShapeDataEnd(source: string, start: number): number {
  const delimiters = /["}]/g;
  delimiters.lastIndex = start;
  let quoted = false;
  for (let match = delimiters.exec(source); match; match = delimiters.exec(source)) {
    if (match[0] === '"') quoted = !quoted;
    else if (!quoted) return delimiters.lastIndex;
  }
  return -1;
}

function repairFlowchart(source: string, leadingComment = false): string {
  if (!leadingComment && !source.includes('"') && !source.includes('@{') && source.search(UNICODE_ARROW_RE) === -1) {
    return repairLines(source, true);
  }
  const statements = /^[^\S\r\n]*(?:%%|\/\/)[^\n]*|(?<directive>(?:^|;)[^\S\r\n]*(?:acc(?:Title|Descr)[^\S\r\n]*:[^\n]*|accDescr[^\S\r\n]*\{[^}]*\}|(?:click|classDef|class|style|linkStyle)[^\S\r\n]+(?:"[^"\r\n]*"|[^";\r\n])*))/;
  const groupTitle = /(?<title>(?:^|;)[^\S\r\n]*subgraph[^\S\r\n]+(?:"[^"]*"|[^";[\r\n])*\[?)/;
  const labels = /"[^"]*"|"[^"\n]*|\|[^|\n]+\||:::[\p{L}\p{N}\p{M}_]+(?:[.-]+[\p{L}\p{N}\p{M}_]+)*/u;
  const edgeId = leadingComment && source.includes('@')
    ? /(?<![^\s";}\])])[^\s"]+@(?=\s*[xo<]?(?:--|==|-\.|\.+-|~~~|[→⟶➔➜⇒⟹]))/
    : /(?<![^\s;])[^\s"@;]+@(?=[^\S\r\n]*[xo<]?(?:--|==|-\.|\.+-|~~~))/;
  const symbols = /--+[-xo>]|--|==+[=xo>]|==|(?<!\.)-?\.+-[xo>]?|-\.|~~~+|(?<=[\p{L}\p{N}\p{M}_.!,?#$%*+/:&'`\\-])(?:@\{|\([^()[\]{}"\n]*\)|\[[^()[\]{}"\n]*\]|\{[^()[\]{}"\n]*\}|\({2,3}|\(\[|\[[[(/\\]|\{\{|[({[>])/u;
  const patterns = leadingComment
    ? [groupTitle, statements, edgeId, labels, symbols, UNICODE_ARROW_RE]
    : [statements, labels, edgeId, symbols];
  const tokens = new RegExp(patterns.map((pattern) => pattern.source).join('|'), 'gmu');
  const edgeLabelClosers = new Map([['--', /^--+[-xo>]$/], ['==', /^==+[=xo>]$/], ['-.', /^\.+-[xo>]?$/]]);
  let result = '';
  let start = 0;
  let edgeLabelEnd: RegExp | undefined;
  const pipeLabel = /\s*(?:(?:%%|\/\/)[^\n]*\n\s*)*(\|(?:"[^"]*"|[^"|])+\|)/y;
  let edgeLabelStart = 0;
  const repairUntil = (end: number) => repairLines(source.slice(start, end), true, start === 0);

  function preserve(from: number, to: number) {
    result += repairUntil(from);
    result += source.slice(from, to);
    start = tokens.lastIndex = to;
  }

  let labelLineStart = 0;
  let labelLineEnd = -1;
  let labelEnds: ReturnType<typeof indexLabelEnds> | undefined;
  let documentLabelEnds: ReturnType<typeof indexLabelEnds> | undefined;
  const lastLabelClose = Math.max(source.lastIndexOf(']'), source.lastIndexOf(')'), source.lastIndexOf('}'));
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    const token = match[0];
    if (edgeLabelEnd) {
      if (leadingComment && (match.groups?.directive || match.groups?.title || token.startsWith('|'))) {
        tokens.lastIndex = match.index + 1;
      }
      if (!edgeLabelEnd.test(token)) continue;
      edgeLabelEnd = undefined;
      if (leadingComment) preserve(edgeLabelStart, tokens.lastIndex);
      continue;
    }
    edgeLabelEnd = edgeLabelClosers.get(token);
    if (edgeLabelEnd) {
      edgeLabelStart = match.index;
      continue;
    }
    if (leadingComment) {
      if (match.groups?.title && token.endsWith('[')) {
        documentLabelEnds ??= indexLabelEnds(source);
        const end = documentLabelEnds.bracketEnds.get(']')![tokens.lastIndex];
        if (end) preserve(match.index, end);
        continue;
      }
      const unquotedNode = token.length > 2 && token.at(-1) === LABEL_BRACKET_ENDS.get(token[0])
        && (!/[A-Za-z0-9_-]/.test(source[match.index - 1])
          || token.startsWith('(-') || token.startsWith('[|')
          || SHAPE_MODIFIER_HEAD.has(token[1]) || token[1] === '`');
      if (match.groups?.title || match.groups?.directive || token.endsWith('@') || unquotedNode) {
        preserve(match.index, tokens.lastIndex);
        continue;
      }
      if (/^(?:--|==|\.|-\.|~~~)/.test(token) || (token.length === 1 && token.search(UNICODE_ARROW_RE) === 0)) {
        pipeLabel.lastIndex = tokens.lastIndex;
        const label = pipeLabel.exec(source)?.[1];
        if (label && (/["\n]/.test(label) || !/[(){}[\]]/.test(label))) {
          preserve(pipeLabel.lastIndex - label.length, pipeLabel.lastIndex);
        }
      }
    }
    const shapeEnd = SHAPE_ENDS.get(token);
    const bracketEnd = LABEL_BRACKET_ENDS.get(token);
    let preservedEnd = -1;
    if (shapeEnd || bracketEnd) {
      if (match.index >= labelLineEnd) {
        labelLineStart = source.lastIndexOf('\n', match.index) + 1;
        const newline = source.indexOf('\n', match.index);
        labelLineEnd = newline === -1 ? source.length : newline;
        const labelLine = source.slice(labelLineStart, labelLineEnd);
        const needsIndex = /--|==|-\.|@\{/.test(labelLine) || (leadingComment && labelLine.includes('"'));
        labelEnds = needsIndex ? indexLabelEnds(labelLine) : undefined;
      }
      const offsets = shapeEnd ? labelEnds?.shapeEnds.get(shapeEnd) : labelEnds?.bracketEnds.get(bracketEnd!);
      const end = offsets?.[tokens.lastIndex - labelLineStart];
      if (end) {
        tokens.lastIndex = labelLineStart + end;
        if (leadingComment && source.slice(match.index, tokens.lastIndex).includes('"')) {
          preserve(match.index, tokens.lastIndex);
        }
        continue;
      }
      if (labelLineEnd < lastLabelClose) {
        documentLabelEnds ??= indexLabelEnds(source);
        const multilineOffsets = shapeEnd
          ? documentLabelEnds.shapeEnds.get(shapeEnd)
          : documentLabelEnds.bracketEnds.get(bracketEnd!);
        const multilineEnd = multilineOffsets![tokens.lastIndex];
        if (multilineEnd > labelLineEnd) preservedEnd = multilineEnd;
      }
    } else if (token === '@{') {
      preservedEnd = findShapeDataEnd(source, tokens.lastIndex);
      if (preservedEnd === -1) break;
    } else if (token.startsWith('"') && token.includes('\n')) {
      preservedEnd = tokens.lastIndex;
    }
    if (preservedEnd !== -1) preserve(match.index, preservedEnd);
  }
  return result + repairUntil(source.length);
}

export function repairMermaidSource(source: string): string {
  if (source.length > MAX_REPAIR_SOURCE_LENGTH) return source;
  const lines = source.split('\n');
  if (lines.some((l) => l.length > MAX_REPAIR_LINE_LENGTH)) return source;
  const { offset: chartStart, directiveHeader } = flowchartStartOffset(lines);
  if (chartStart === -1) return repairLines(source, false);
  if (chartStart === 0) return repairFlowchart(source);
  const header = source.slice(0, chartStart);
  return repairLines(header, false) + repairFlowchart(source.slice(chartStart), directiveHeader || /^\s*\/\//m.test(header));
}
