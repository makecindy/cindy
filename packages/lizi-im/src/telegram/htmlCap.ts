function renderCandidate(html: string, cutLength: number): { cut: string; closers: string } {
  let cut = html.slice(0, cutLength);
  const lastOpen = cut.lastIndexOf('<');
  if (lastOpen > cut.lastIndexOf('>')) cut = cut.slice(0, lastOpen);
  const lastAmp = cut.lastIndexOf('&');
  if (lastAmp !== -1 && !cut.slice(lastAmp).includes(';') && cut.length - lastAmp <= 10) {
    cut = cut.slice(0, lastAmp);
  }
  const stack: string[] = [];
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(cut)) !== null) {
    const name = m[2].toLowerCase();
    if (m[1]) {
      const idx = stack.lastIndexOf(name);
      if (idx !== -1) stack.splice(idx, 1);
    } else {
      stack.push(name);
    }
  }
  const closers = stack
    .reverse()
    .map((name) => `</${name}>`)
    .join('');
  return { cut, closers };
}

export function capRenderedText(html: string, maxChars: number): string {
  if (html.length <= maxChars) return html;
  let cutLength = maxChars - 1;
  while (cutLength > 0) {
    const { cut, closers } = renderCandidate(html, cutLength);
    const rendered = `${cut}…${closers}`;
    if (rendered.length <= maxChars) return rendered;
    cutLength -= 1;
  }
  return '…';
}
