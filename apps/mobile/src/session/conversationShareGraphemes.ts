let segmenter: Intl.Segmenter | undefined;

function* splitUnpairedEmojiModifiers(segment: string): Generator<string> {
  if (!/\p{Emoji_Modifier}/u.test(segment)) {
    yield segment;
    return;
  }
  let current = "";
  let canTakeModifier = false;
  for (const char of segment) {
    const isModifier = /\p{Emoji_Modifier}/u.test(char);
    if (isModifier && !canTakeModifier) {
      if (current) {
        yield current;
        current = "";
      }
      yield char;
      canTakeModifier = false;
      continue;
    }
    current += char;
    if (isModifier) {
      canTakeModifier = false;
    } else if (!/[\uFE0E\uFE0F]/u.test(char)) {
      canTakeModifier = /\p{Emoji_Modifier_Base}/u.test(char);
    }
  }
  if (current) yield current;
}

export function* shareTextGraphemes(text: string): Generator<string> {
  if (typeof Intl.Segmenter === "function") {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of segmenter.segment(text)) {
      yield* splitUnpairedEmojiModifiers(segment);
    }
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
      yield* splitUnpairedEmojiModifiers(cluster);
      cluster = "";
    }
    pendingRegional = regional && !pendingRegional;
    cluster += char;
  }
  if (cluster) yield* splitUnpairedEmojiModifiers(cluster);
}
