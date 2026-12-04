import type { Root } from 'mdast';
import type { Parser, Plugin } from 'unified';
import { EXIT, visit } from 'unist-util-visit';

// Bullets copied from rich text are not CommonMark list markers.
export const unicodeListMarkerAtStart = /^[•◦▪][\t ]+(?=\S)/;

export const remarkUnicodeListMarkers: Plugin<[], string, Root> = function () {
  const parse = this.parser as Parser<Root> | undefined;
  if (!parse) return;

  this.parser = (source, file) => {
    const tree = parse(source, file);
    if (!/[•◦▪]/.test(source)) return tree;
    const candidates = /^(?:[\t ]*>)*[\t ]*[•◦▪](?=[\t ]+\S)/gm;
    let next = candidates.exec(source);
    if (!next) return tree;

    // Only replace markers parsed as prose: code, HTML and math stay literal.
    // A one-character replacement keeps source lines and offsets valid.
    const parts: string[] = [];
    let copiedThrough = 0;
    visit(tree, 'text', ({ position }, _index, parent) => {
      if (!next) return EXIT;
      if (parent?.type !== 'paragraph') return;
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (start === undefined || end === undefined) return;

      while (next) {
        const offset = next.index + next[0].length - 1;
        if (offset >= end) break;
        if (offset >= start) {
          parts.push(source.slice(copiedThrough, offset), '-');
          copiedThrough = offset + 1;
        }
        next = candidates.exec(source);
      }
    });

    return parts.length ? parse(parts.join('') + source.slice(copiedThrough), file) : tree;
  };
};
