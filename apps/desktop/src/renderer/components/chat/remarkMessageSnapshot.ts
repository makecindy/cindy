import type { Root } from 'mdast';
import type { Parser, PluggableList, Plugin } from 'unified';
import { createLogger } from '@/lib/logger';

interface ParsedMessage {
  source: string;
  plugins: PluggableList;
  tree: Root;
}

const log = createLogger('MessageSnapshot');
const COPY_WARNING_INTERVAL_MS = 60_000;
let nextCopyWarningAt = 0;
const MAX_SOURCE_CHARS = 64 * 1024;
let snapshots = new WeakMap<object, ParsedMessage>();
let storedChars = 0;

export function canReuseSyntax(source: string): boolean {
  return source.length >= 1024 && source.length <= MAX_SOURCE_CHARS / 2;
}

function copyNode(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyNode);
  const result: Record<string, unknown> = { ...value };
  for (const key of Object.keys(result)) {
    if (typeof result[key] === 'object') result[key] = copyNode(result[key]);
  }
  return result;
}

function copySyntax(tree: Root): Root | undefined {
  try {
    return copyNode(tree) as Root;
  } catch {
    const now = Date.now();
    if (now >= nextCopyWarningAt) {
      nextCopyWarningAt = now + COPY_WARNING_INTERVAL_MS;
      log.warn('syntax fallback', { stage: 'copy', code: 'TREE_COPY_FAILED' });
    }
    return undefined;
  }
}

export function withMessageSnapshot(plugins: PluggableList, snapshot: object): PluggableList {
  const reuseSyntax: Plugin<[], string, Root> = function () {
    const parse = this.parser as Parser<Root>;
    this.parser = (source, file) => {
      if (!canReuseSyntax(source)) return parse(source, file);
      const cached = snapshots.get(snapshot);
      if (cached?.source === source && cached.plugins === plugins) return copySyntax(cached.tree) ?? parse(source, file);
      const tree = parse(source, file);
      const copy = copySyntax(tree);
      if (!copy) return tree;
      if (storedChars + source.length > MAX_SOURCE_CHARS) {
        snapshots = new WeakMap();
        storedChars = 0;
      }
      snapshots.set(snapshot, { source, plugins, tree: copy });
      storedChars += source.length;
      return tree;
    };
  };
  return [...plugins, reuseSyntax];
}
