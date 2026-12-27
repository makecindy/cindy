let segmenter: Intl.Segmenter | undefined;

export function* shareTextGraphemes(text: string): Generator<string> {
  if (typeof Intl.Segmenter === "function") {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of segmenter.segment(text)) yield segment;
    return;
  }

  let cluster = "";
  let pendingRegional = false;
  for (const char of text) {
    const regional = /[\u{1F1E6}-\u{1F1FF}]/u.test(char);
    const extendsCluster =
      /[\p{M}\u0E33\u0EB3\u200D\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]/u.test(char) ||
      cluster.endsWith("\u200D") ||
      (regional && pendingRegional);
    if (cluster && (!extendsCluster || char === "\n" || cluster === "\n")) {
      yield cluster;
      cluster = "";
    }
    pendingRegional = regional && !pendingRegional;
    cluster += char;
  }
  if (cluster) yield cluster;
}
