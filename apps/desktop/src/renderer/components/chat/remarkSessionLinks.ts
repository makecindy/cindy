import type { Plugin } from 'unified';
import type { Root, Text, Link, PhrasingContent } from 'mdast';
import { visit, SKIP } from 'unist-util-visit';

import {
  parseSessionDeepLinkHref,
  parseGroupThreadLink,
  parseProjectDeepLinkHref,
  MESSAGE_LINK_SOURCE,
  PROJECT_DEEP_LINK_RE_SOURCE,
} from '@/lib/deepLink';
import { textContainsDeepLink } from '../../../shared/deepLinkSchemes';

interface SessionLinkMatch {
  start: number;
  end: number;
  value: string;
}

function findSessionLinkMatches(text: string): SessionLinkMatch[] {
  const matches: SessionLinkMatch[] = [];
  const combined = new RegExp(
    `(${MESSAGE_LINK_SOURCE})|(${PROJECT_DEEP_LINK_RE_SOURCE})`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = combined.exec(text)) !== null) {
    const value = m[0].replace(/[.,;:!?]+$/, '');
    const valid = m[1] !== undefined
      ? parseSessionDeepLinkHref(value) ?? parseGroupThreadLink(value)
      : parseProjectDeepLinkHref(value);
    if (!valid) continue;
    matches.push({ start: m.index, end: m.index + value.length, value });
  }
  return matches;
}

function splitTextNode(node: Text, matches: SessionLinkMatch[]): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  const value = node.value;
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      out.push({ type: 'text', value: value.slice(cursor, match.start) });
    }
    const link: Link = {
      type: 'link',
      url: match.value,
      children: [{ type: 'text', value: match.value }],
    };
    out.push(link);
    cursor = match.end;
  }
  if (cursor < value.length) {
    out.push({ type: 'text', value: value.slice(cursor) });
  }
  return out;
}

const remarkSessionLinks: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP;
      if (node.type !== 'text' || !parent || index == null) return;
      if (!node.value || !textContainsDeepLink(node.value)) return;

      const matches = findSessionLinkMatches(node.value);
      if (matches.length === 0) return;

      const replacement = splitTextNode(node, matches);
      parent.children.splice(index, 1, ...replacement);
      return [SKIP, index + replacement.length];
    });
  };
};

export default remarkSessionLinks;
