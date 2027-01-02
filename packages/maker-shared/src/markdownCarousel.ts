const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SLIDE_SEPARATOR_RE = /^ {0,3}<!--\s*slide\s*-->[ \t]*$/i;

export function isFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  let i = 0;
  let spaces = 0;
  while (i < line.length && line[i] === ' ' && spaces < 3) {
    i += 1;
    spaces += 1;
  }
  let run = 0;
  while (i < line.length && line[i] === fenceChar) {
    i += 1;
    run += 1;
  }
  if (run < fenceLen) return false;
  while (i < line.length) {
    const ch = line[i];
    if (ch !== ' ' && ch !== '\t') return false;
    i += 1;
  }
  return true;
}

export function readFenceOpen(line: string): { char: string; len: number } | null {
  const fence = FENCE_OPEN_RE.exec(line);
  if (!fence) return null;
  const marker = fence[1];
  const info = fence[2] ?? '';
  if (marker[0] === '`' && info.includes('`')) return null;
  return { char: marker[0], len: marker.length };
}

export function isCarouselFenceLanguage(lang: string | undefined | null): boolean {
  if (!lang) return false;
  const trimmed = lang.trim();
  if (!trimmed) return false;
  const firstToken = trimmed.split(/\s+/, 1)[0];
  return firstToken.toLowerCase() === 'carousel';
}

export function splitCarouselSlides(raw: string): string[] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const slides: string[] = [];
  let current: string[] = [];
  let activeFence: { char: string; len: number } | null = null;

  const flush = () => {
    let start = 0;
    let end = current.length;
    while (start < end && !current[start].trim()) start += 1;
    while (end > start && !current[end - 1].trim()) end -= 1;
    const content = current.slice(start, end);
    if (content.length > 0 && !/^(?: {4,}| *\t)/.test(content[0])) {
      content[0] = content[0].trimStart();
    }
    if (content.length > 0) {
      content[content.length - 1] = content[content.length - 1].trimEnd();
    }
    const joined = content.join('\n');
    if (joined) slides.push(joined);
    current = [];
  };

  for (const line of lines) {
    if (activeFence) {
      current.push(line);
      if (isFenceClose(line, activeFence.char, activeFence.len)) {
        activeFence = null;
      }
      continue;
    }

    if (SLIDE_SEPARATOR_RE.test(line)) {
      flush();
      continue;
    }

    activeFence = readFenceOpen(line);
    current.push(line);
  }

  flush();
  return slides;
}
