const selectorParser = require('postcss-selector-parser');

const REDUCED_MOTION_MEDIA_RE = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/i;

function parseNodes(fragment) {
  return selectorParser().astSync(fragment).first.nodes.map((node) => node.clone());
}

function isKeyframesParent(node) {
  let parent = node.parent;
  while (parent) {
    if (parent.type === 'atrule' && /(?:^|-)keyframes$/i.test(parent.name)) return true;
    parent = parent.parent;
  }
  return false;
}

function isNestedRule(rule) {
  let parent = rule.parent;
  while (parent && parent.type !== 'root') {
    if (parent.type === 'rule') return true;
    parent = parent.parent;
  }
  return false;
}

function prependNodesPreservingLeadingSpace(selector, insertedNodes) {
  if (!insertedNodes.length) return;
  const firstExisting = selector.nodes[0];
  if (firstExisting && firstExisting.spaces && firstExisting.spaces.before) {
    insertedNodes[0].spaces = {
      ...insertedNodes[0].spaces,
      before: firstExisting.spaces.before,
    };
    firstExisting.spaces.before = '';
  }
  selector.nodes.splice(0, 0, ...insertedNodes);
}

function rewriteRuleSelectors(selectorText, qualifier) {
  return selectorParser((selectors) => {
    const nextSelectors = [];
    for (const selector of selectors.nodes) {
      const combinatorIdx = selector.nodes.findIndex((node) => node.type === 'combinator');
      const leadingEnd = combinatorIdx === -1 ? selector.nodes.length : combinatorIdx;
      const leading = selector.nodes.slice(0, leadingEnd);
      const rootNode = leading.find(
        (node) =>
          (node.type === 'pseudo' && node.value === ':root') ||
          (node.type === 'tag' && node.value.toLowerCase() === 'html'),
      );
      if (rootNode) {
        const clone = selector.clone();
        const target = clone.nodes[leading.indexOf(rootNode)];
        const idx = clone.nodes.indexOf(target);
        clone.nodes.splice(idx + 1, 0, ...parseNodes(`:where(${qualifier})`));
        nextSelectors.push(clone);
        continue;
      }

      const universalIdx = leading.findIndex((node) => node.type === 'universal');
      if (universalIdx !== -1) {
        const selfClone = selector.clone();
        const replacedUniversal = selfClone.nodes[universalIdx];
        const selfNodes = parseNodes(`:where(:root${qualifier})`);
        if (replacedUniversal && replacedUniversal.spaces && replacedUniversal.spaces.before) {
          selfNodes[0].spaces = { ...selfNodes[0].spaces, before: replacedUniversal.spaces.before };
        }
        if (replacedUniversal && replacedUniversal.spaces && replacedUniversal.spaces.after) {
          selfNodes[selfNodes.length - 1].spaces = {
            ...selfNodes[selfNodes.length - 1].spaces,
            after: replacedUniversal.spaces.after,
          };
        }
        selfClone.nodes.splice(universalIdx, 1, ...selfNodes);
        nextSelectors.push(selfClone);

        const descendantClone = selector.clone();
        prependNodesPreservingLeadingSpace(descendantClone, [
          ...parseNodes(`:where(:root${qualifier})`),
          selectorParser.combinator({ value: ' ' }),
        ]);
        nextSelectors.push(descendantClone);
        continue;
      }

      const hasNonHtmlTag = leading.some((node) => node.type === 'tag');
      const startsWithPseudoElement =
        leading.length > 0 && leading[0].type === 'pseudo' && leading[0].value.startsWith('::');

      const descendantClone = selector.clone();
      prependNodesPreservingLeadingSpace(descendantClone, [
        ...parseNodes(`:where(:root${qualifier})`),
        selectorParser.combinator({ value: ' ' }),
      ]);
      nextSelectors.push(descendantClone);

      if (!hasNonHtmlTag && !startsWithPseudoElement) {
        const selfClone = selector.clone();
        prependNodesPreservingLeadingSpace(selfClone, parseNodes(`:where(:root${qualifier})`));
        nextSelectors.push(selfClone);
      }
    }
    selectors.nodes = nextSelectors;
  }).processSync(selectorText);
}

function scopeContainerRules(container, qualifier) {
  container.walkRules((rule) => {
    if (isKeyframesParent(rule) || isNestedRule(rule)) return;
    rule.selector = rewriteRuleSelectors(rule.selector, qualifier);
  });
}

function motionPreferencePlugin() {
  const processed = new WeakSet();
  return {
    postcssPlugin: 'cindy-motion-preference',
    AtRule: {
      media(atRule) {
        if (processed.has(atRule)) return;
        const match = REDUCED_MOTION_MEDIA_RE.exec(atRule.params.trim());
        if (!match) return;
        processed.add(atRule);

        const kind = match[1].toLowerCase();
        const mediaQualifier =
          kind === 'reduce'
            ? ':not([data-motion-preference="always"])'
            : ':not([data-motion-preference="reduce"])';
        const overrideQualifier =
          kind === 'reduce'
            ? '[data-motion-preference="reduce"]'
            : '[data-motion-preference="always"]';

        const overrideNodes = atRule.nodes.map((node) => node.clone());
        scopeContainerRules(atRule, mediaQualifier);

        const wrapper = atRule.clone({ nodes: overrideNodes });
        scopeContainerRules(wrapper, overrideQualifier);
        atRule.after(wrapper.nodes);
      },
    },
  };
}

motionPreferencePlugin.postcss = true;

module.exports = motionPreferencePlugin;
