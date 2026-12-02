// Keeps or drops `:::global` / `:::cn` container directives depending on the
// edition being built. Kept blocks are unwrapped so their content renders as
// ordinary Markdown.
import { MARKET_IDS } from './market.mjs';

/**
 * @param {{ market: string }} options
 */
export function remarkMarket({ market }) {
  return (/** @type {any} */ tree) => {
    filterChildren(tree, market);
  };
}

/**
 * @param {any} node
 * @param {string} market
 */
function filterChildren(node, market) {
  if (!Array.isArray(node.children)) return;
  /** @type {any[]} */
  const next = [];
  for (const child of node.children) {
    if (child.type === 'containerDirective' && MARKET_IDS.includes(child.name)) {
      if (child.name !== market) continue;
      filterChildren(child, market);
      next.push(...child.children);
      continue;
    }
    filterChildren(child, market);
    next.push(child);
  }
  node.children = next;
}
