import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Element, Root, Text } from 'hast';

import {
  _resetWordFadeStateCacheForTests,
  commitWordFadeCandidate,
  createWordFadeCandidate,
  createWordFadeState,
  getOrCreateWordFadeState,
  releaseWordFadeState,
  rehypeStreamWordFade,
  scheduleWordFadeSegment,
  splitWords,
  WORD_FADE_DURATION_MS,
  WORD_FADE_MIN_DURATION_MS,
  type WordFadeState,
} from '../rehypeStreamWordFade';

afterEach(() => {
  _resetWordFadeStateCacheForTests();
});

function textNode(value: string): Text {
  return { type: 'text', value };
}

function el(
  tagName: string,
  children: Element['children'],
  properties: Element['properties'] = {},
): Element {
  return { type: 'element', tagName, properties, children };
}

function root(...children: Root['children']): Root {
  return { type: 'root', children };
}

function run(tree: Root, state: WordFadeState, nowMs = 0): Root {
  state.timeline.nowFn = () => nowMs;
  const transformer = (rehypeStreamWordFade as (s: WordFadeState) => (t: Root) => void)(state);
  transformer(tree);
  return tree;
}

function nodeText(node: Root | Element): string {
  let out = '';
  for (const child of node.children) {
    if (child.type === 'text') out += child.value;
    else if (child.type === 'element') out += nodeText(child);
  }
  return out;
}

function collectWords(node: Root | Element): { text: string; delay: number; key: string }[] {
  const out: { text: string; delay: number; key: string }[] = [];
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    const cls = child.properties?.className;
    if (Array.isArray(cls) && cls.includes('stream-word')) {
      const style = String(child.properties?.style ?? '');
      const m = /--wf-delay:(-?\d+)ms/.exec(style);
      out.push({
        text: nodeText(child),
        delay: m ? Number(m[1]) : NaN,
        key: String(child.properties?.dataWfKey ?? ''),
      });
      continue;
    }
    out.push(...collectWords(child));
  }
  return out;
}

function schedule(state: WordFadeState, key: string): number {
  let writtenDelay = '';
  const element = {
    style: {
      setProperty(name: string, value: string) {
        if (name === '--wf-delay') writtenDelay = value;
      },
    },
  } as unknown as HTMLElement;
  const delay = scheduleWordFadeSegment(state, key, element);
  expect(writtenDelay).toBe(`${delay}ms`);
  return delay;
}

describe('scheduleWordFadeSegment 的自适应淡入时长', () => {
  function durationsAt(segmentsPerSecond: number): number[] {
    const state = createWordFadeState();
    let now = 0;
    state.timeline.nowFn = () => now;
    const written: number[] = [];
    for (let i = 0; i < segmentsPerSecond; i++) {
      now = (i * 1000) / segmentsPerSecond;
      const element = {
        style: {
          setProperty(name: string, value: string) {
            if (name === '--wf-duration') written.push(Number.parseFloat(value));
          },
        },
      } as unknown as HTMLElement;
      scheduleWordFadeSegment(state, `k${i}`, element);
    }
    return written;
  }

  it('慢速出字保持完整长淡入，高速出字缩短但不低于下限', () => {
    expect(Math.min(...durationsAt(20))).toBe(WORD_FADE_DURATION_MS);
    const fast = durationsAt(800).slice(-100);
    expect(Math.max(...fast)).toBeLessThan(WORD_FADE_DURATION_MS / 2);
    expect(Math.min(...fast)).toBeGreaterThanOrEqual(WORD_FADE_MIN_DURATION_MS);
  });

  it('remount 沿用开播时定下的时长', () => {
    const state = createWordFadeState();
    state.timeline.nowFn = () => 0;
    const values: string[] = [];
    const element = { style: { setProperty: (name: string, value: string) => { if (name === '--wf-duration') values.push(value); } } } as unknown as HTMLElement;
    scheduleWordFadeSegment(state, 'same', element);
    state.timeline.nowFn = () => 40;
    scheduleWordFadeSegment(state, 'same', element);
    expect(values[0]).toBe(values[1]);
  });
});

describe('splitWords', () => {
  it('英文按空格切词,空白并入前一词', () => {
    expect(splitWords('hello world foo')).toEqual(['hello ', 'world ', 'foo']);
  });

  it('CJK 无空格也按词切(Intl.Segmenter),不整句一团', () => {
    const words = splitWords('今天天气很好');
    expect(words.length).toBeGreaterThan(1);
    expect(words.join('')).toBe('今天天气很好');
  });

  it('切词无损:任意混排拼回原文', () => {
    const src = 'mixed 中文 and English,标点。 done';
    expect(splitWords(src).join('')).toBe(src);
  });

  it('完整覆盖 JavaScript Unicode 空白字符并入前一词，不把零宽空格误判为空白', () => {
    expect(splitWords('甲\u3000乙')).toEqual(['甲\u3000', '乙']);
    expect(splitWords('甲\u202f乙')).toEqual(['甲\u202f', '乙']);
    for (const ws of ['\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000']) {
      expect(splitWords(`甲${ws}乙`), `U+${ws.charCodeAt(0).toString(16)}`).toEqual([`甲${ws}`, '乙']);
    }
    for (const ws of ['\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']) {
      const wsTree = root(el('p', [textNode(ws)]));
      run(wsTree, createWordFadeState());
      expect(collectWords(wsTree), `standalone U+${ws.charCodeAt(0).toString(16)}`).toEqual([]);
    }

    const state = createWordFadeState();
    const tree = root(el('p', [textNode('甲\u3000乙\u202f丙')]));
    run(tree, state);
    const words = collectWords(tree);
    expect(words.map((w) => w.text)).toEqual(['甲\u3000', '乙\u202f', '丙']);
    expect(words.map((w) => w.delay)).toEqual([0, 16, 32]);

    const zwspTree = root(el('p', [textNode('\u200b')]));
    run(zwspTree, createWordFadeState());
    expect(collectWords(zwspTree).map((w) => w.text)).toEqual(['\u200b']);
  });
});

describe('rehypeStreamWordFade', () => {
  it('同一条流式消息 remount 超过动画时长后把旧词兜底落袋', () => {
    const cacheKey = 'session-1\u0000message-1';
    const firstMount = getOrCreateWordFadeState(cacheKey);
    const tree1 = root(el('p', [textNode('one two')]));
    run(tree1, firstMount, 0);
    const firstKeys = collectWords(tree1).map((word) => word.key);
    for (const key of firstKeys) schedule(firstMount, key);

    const remount = getOrCreateWordFadeState(cacheKey);
    const tree2 = root(el('p', [textNode('one two three')]));
    run(tree2, remount, 1000);
    const words = collectWords(tree2);

    expect(remount).toBe(firstMount);
    expect(firstKeys.every((key) => remount.timeline.settled.has(key))).toBe(true);
    expect(words.map((word) => word.text)).toEqual(['three']);
    expect(schedule(remount, words[0].key)).toBe(0);
  });

  it('消息进入终态后释放 remount 状态', () => {
    const cacheKey = 'session-1\u0000message-1';
    const active = getOrCreateWordFadeState(cacheKey);
    releaseWordFadeState(cacheKey);
    expect(getOrCreateWordFadeState(cacheKey)).not.toBe(active);
  });

  it('首帧估值按 16ms 连续错峰，DOM commit 时间线与之对齐', () => {
    const state = createWordFadeState();
    const tree = root(el('p', [textNode('one two three')]));
    run(tree, state);
    const words = collectWords(tree);
    expect(words.map((w) => w.text)).toEqual(['one ', 'two ', 'three']);
    expect(words.map((w) => w.delay)).toEqual([0, 16, 32]);
    expect(words.map((word) => schedule(state, word.key))).toEqual([0, 16, 32]);
  });

  it('积压到 96ms 后把新增段步长压缩为 4ms', () => {
    const state = createWordFadeState();
    state.timeline.nowFn = () => 0;
    const delays = Array.from({ length: 10 }, (_, index) => schedule(state, `wf-${index}`));
    expect(delays).toEqual([0, 16, 32, 48, 64, 80, 96, 100, 104, 108]);
  });

  it('同一 state 重跑时已见词恢复原进度，新词续接消息时间线', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('one two')]));
    run(tree1, state);
    const keys1 = collectWords(tree1).map((w) => w.key);
    expect(keys1.map((key) => schedule(state, key))).toEqual([0, 16]);

    const tree2 = root(el('p', [textNode('one two three four')]));
    run(tree2, state, 100);
    const words = collectWords(tree2);
    expect(words[0].key).toBe(keys1[0]);
    expect(words[1].key).toBe(keys1[1]);
    expect(words[0].delay).toBe(-100);
    expect(words[1].delay).toBe(-84);
    expect(words.slice(2).map((word) => schedule(state, word.key))).toEqual([0, 16]);
  });

  it('空闲后突发的新段从当前时刻重新起排', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('a b')]));
    run(tree1, state);
    for (const word of collectWords(tree1)) schedule(state, word.key);
    const tree2 = root(el('p', [textNode('a b x y z')]));
    run(tree2, state, 5000);
    const newWords = collectWords(tree2);
    expect(newWords.map((w) => w.text)).toEqual(['x ', 'y ', 'z']);
    expect(newWords.map((word) => schedule(state, word.key))).toEqual([0, 16, 32]);
  });

  it('chunk 边界半个词长成整词:前缀延续复用同一 key', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('hello wor')]));
    run(tree1, state);
    const keys1 = collectWords(tree1).map((w) => w.key);

    const tree2 = root(el('p', [textNode('hello world done')]));
    run(tree2, state);
    const words = collectWords(tree2);
    expect(words[1].text).toBe('world ');
    expect(words[1].key).toBe(keys1[1]);
  });

  it('结构变化吃掉前置词(列表标记)后,后续词按内容找回旧 key —— 不重淡', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('2. alpha beta gamma')]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    const keyOf = new Map(words1.map((w) => [w.text, w.key]));

    const tree2 = root(el('ol', [el('li', [textNode('alpha beta gamma delta')])]));
    run(tree2, state);
    const words2 = collectWords(tree2);
    expect(words2[0].key).toBe(keyOf.get('alpha '));
    expect(words2[1].key).toBe(keyOf.get('beta '));
    expect(words1.map((w) => w.key)).not.toContain(words2[3].key);
  });

  it('文本节点被行内结构劈开(加粗闭合)后,两侧词仍复用旧 key', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('aa **bb** cc')]));
    run(tree1, state);
    const keys1 = collectWords(tree1).map((w) => w.key);

    const tree2 = root(el('p', [textNode('aa '), el('strong', [textNode('bb')]), textNode(' cc')]));
    run(tree2, state);
    const words2 = collectWords(tree2);
    expect(words2.map((w) => w.text)).toEqual(['aa ', 'bb', 'cc']);
    expect(words2[0].key).toBe(keys1[0]);
  });

  it('超大 tick 在阈值后压缩步长，并把透明等待收敛到 160ms', () => {
    const state = createWordFadeState();
    const many = Array.from({ length: 500 }, (_, i) => `w${i}`).join(' ');
    const tree = root(el('p', [textNode(many)]));
    run(tree, state);
    const delays = collectWords(tree).map((w) => w.delay);
    expect(delays).toHaveLength(500);
    expect(delays.slice(0, 10)).toEqual([0, 16, 32, 48, 64, 80, 96, 100, 104, 108]);
    expect(Math.max(...delays)).toBe(160);
    expect(delays.at(-1)).toBe(160);
  });

  it('被放弃的 render candidate 不污染 committed key 状态', () => {
    const committed = createWordFadeState();
    const abandoned = createWordFadeCandidate(committed);
    run(root(el('p', [textNode('abandoned render')])), abandoned, 10);

    expect(committed.nextId).toBe(0);
    expect(committed.previous).toEqual([]);
    expect(committed.timeline.startAtByKey.size).toBe(0);

    const mounted = createWordFadeCandidate(committed);
    const tree = root(el('p', [textNode('mounted render')]));
    run(tree, mounted, 20);
    expect(collectWords(tree)[0].key).toBe('wf-0');
  });

  it('layout commit 发布 candidate，并保留提交间隙到达的 settled 事件', () => {
    const committed = createWordFadeState();
    const candidate = createWordFadeCandidate(committed);
    const tree = root(el('p', [textNode('one two')]));
    run(tree, candidate, 0);
    const keys = collectWords(tree).map((word) => word.key);

    committed.timeline.settled.add('older-frame');
    commitWordFadeCandidate(committed, candidate);

    expect(committed.previous.map((segment) => segment.key)).toEqual(keys);
    expect(committed.timeline.startAtByKey.size).toBe(0);
    expect(committed.timeline.settled.has('older-frame')).toBe(true);
  });

  it('inline code 与前文进入同一条连续时间线，不会抢先显示', () => {
    const state = createWordFadeState();
    const code = el('code', [textNode('meta.Disabled')]);
    const pre = el('pre', [el('code', [textNode('const a = 1')])]);
    const paragraph = el('p', [textNode('看 line 241 上下文和 line 145 '), code]);
    const tree = root(paragraph, pre);
    run(tree, state);
    const segments = collectWords(tree);
    const codeSegment = paragraph.children.at(-1) as Element;

    expect(segments.at(-1)?.text).toBe('meta.Disabled');
    expect(segments.map((segment) => schedule(state, segment.key))).toEqual(
      segments.map((_, index) => (index <= 6 ? index * 16 : 96 + (index - 6) * 4)),
    );
    expect(codeSegment.tagName).toBe('span');
    expect(codeSegment.properties?.className).toContain('stream-word');
    expect(codeSegment.children).toEqual([code]);
    expect((pre.children[0] as Element).tagName).toBe('code');
    expect((pre.children[0] as Element).properties?.className).toBeUndefined();
  });

  it('inline code 作为带类型的原子段复用稳定 key，不与同文本正文串 key', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('same '), el('code', [textNode('same')])]));
    run(tree1, state, 0);
    const first = collectWords(tree1);
    for (const segment of first) schedule(state, segment.key);

    const tree2 = root(
      el('p', [textNode('same '), el('code', [textNode('same')]), textNode(' tail')]),
    );
    run(tree2, state, 100);
    const second = collectWords(tree2);

    expect(first[0].key).not.toBe(first[1].key);
    expect(second[0].key).toBe(first[0].key);
    expect(second[1].key).toBe(first[1].key);
    expect(second[1].delay).toBe(-84);
  });

  it('表格格内文字照常分段淡入,结构(table/tr/td)不打任何动画标', () => {
    const state = createWordFadeState();
    const td = el('td', [textNode('早晚 跑步 最佳')]);
    const tr = el('tr', [td]);
    const tree = root(el('table', [el('tbody', [tr])]));
    run(tree, state);
    expect(collectWords(tree).map((w) => w.text)).toEqual(['早晚 ', '跑步 ', '最佳']);
    expect(tr.properties?.dataStreamBlock).toBeUndefined();
    expect(tr.properties?.dataStreamMarker).toBeUndefined();
  });

  it('li 圆点借用第一个词的 key/delay 同帧浮现;hr/blockquote 不打标', () => {
    const state = createWordFadeState();
    const li = el('li', [textNode('alpha beta')]);
    const hr = el('hr', []);
    const quote = el('blockquote', [el('p', [textNode('quoted')])]);
    const tree = root(el('ul', [li]), hr, quote);
    run(tree, state);
    const words = collectWords(tree);
    expect(words.map((w) => w.text)).toEqual(['alpha ', 'beta', 'quoted']);
    expect(li.properties?.dataStreamMarker).toBe(true);
    expect(li.properties?.dataWfKey).toBe(words[0].key);
    expect(String(li.properties?.style)).toContain(`--wf-delay:${words[0].delay}ms`);
    expect(hr.properties?.dataStreamMarker).toBeUndefined();
    expect(quote.properties?.dataStreamMarker).toBeUndefined();
    const li2 = el('li', [textNode('x')], { className: ['task-list-item'] });
    run(root(el('ul', [li2])), createWordFadeState());
    expect(li2.properties?.className).toEqual(['task-list-item']);
    expect(li2.properties?.dataStreamMarker).toBe(true);
  });

  it('空 li 立即淡入，文字到达后切到首段 key 不重播', () => {
    const state = createWordFadeState();
    const li = el('li', []);
    run(root(el('p', [textNode('one two three')]), el('ul', [li])), state, 0);
    expect(li.properties?.dataStreamMarker).toBe(true);
    expect(li.properties?.dataWfKey).toBeUndefined();
    expect(String(li.properties?.style)).toContain('--wf-delay:0ms');
    const li2 = el('li', [textNode('four')]);
    run(root(el('p', [textNode('one two three')]), el('ul', [li2])), state, 0);
    const words = collectWords(root(li2));
    expect(words.map((w) => w.text)).toEqual(['four']);
    expect(li2.properties?.dataWfKey).toBe(words[0].key);
    expect(String(li2.properties?.style)).toContain(`--wf-delay:${words[0].delay}ms`);
    state.timeline.settled.add(words[0].key);
    const li3 = el('li', [textNode('four')]);
    run(root(el('p', [textNode('one two three')]), el('ul', [li3])), state, 0);
    expect(li3.properties?.dataStreamMarker).toBeUndefined();
  });

  it('KaTeX 子树跳过(公式内部 span 不拆)', () => {
    const state = createWordFadeState();
    const katex = el('span', [el('span', [textNode('x + y')])], { className: ['katex'] });
    const tree = root(el('p', [katex]));
    run(tree, state);
    expect(collectWords(tree)).toEqual([]);
  });

  it('块间纯空白文本节点原样保留,不生成 span、不占词位', () => {
    const state = createWordFadeState();
    const tree = root(el('p', [textNode('a')]), textNode('\n'), el('p', [textNode('b')]));
    run(tree, state);
    expect(tree.children[1]).toEqual(textNode('\n'));
    const words = collectWords(tree);
    expect(words.map((w) => w.text)).toEqual(['a', 'b']);
  });

  it('全 settled 的文本槽位坍缩为普通文本节点，不生成 span 也不重播动画', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('one two three')]), el('p', [textNode('tail')]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    state.timeline.settled.add(words1[0].key);
    state.timeline.settled.add(words1[1].key);
    state.timeline.settled.add(words1[2].key);

    const tree2 = root(el('p', [textNode('one two three')]), el('p', [textNode('tail more')]));
    run(tree2, state, 100);
    const p1 = tree2.children[0] as Element;
    expect(p1.children).toEqual([textNode('one two three')]);
    expect(nodeText(p1)).toBe('one two three');
    const words2 = collectWords(tree2);
    expect(words2.map((w) => w.text)).toEqual(['tail ', 'more']);
    expect(words2[0].key).toBe(words1[3].key);
  });

  it('部分 settled 的槽位将已定格前段合并为文本节点，只有活动段挂载 span', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('one two three')]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    state.timeline.settled.add(words1[0].key);

    const tree2 = root(el('p', [textNode('one two three four')]));
    run(tree2, state, 100);
    const words2 = collectWords(tree2);
    expect(words2.map((w) => w.text)).toEqual(['two ', 'three ', 'four']);
    const p = tree2.children[0] as Element;
    expect(p.children).toHaveLength(4);
    expect(p.children[0]).toEqual(textNode('one '));
    expect((p.children[1] as Element).properties?.dataWfKey).toBe(words1[1].key);
    expect((p.children[1] as Element).properties?.className).toEqual(['stream-word']);
  });

  it('长 settled 前缀合并坍缩为单个文本节点，增长尾部继续取得新 key', () => {
    const state = createWordFadeState();
    const prefix = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ');
    const tree1 = root(el('p', [textNode(`${prefix} tail`)]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    for (const word of words1.slice(0, 200)) state.timeline.settled.add(word.key);

    const tree2 = root(el('p', [textNode(`${prefix} tail next`)]));
    run(tree2, state, 100);
    const p = tree2.children[0] as Element;
    expect(p.children).toHaveLength(3);
    expect(p.children[0]).toEqual(textNode(`${prefix} `));
    expect(nodeText(p)).toBe(`${prefix} tail next`);
    expect(collectWords(tree2).map((w) => w.text)).toEqual(['tail ', 'next']);
  });

  it('已定格的内联代码、链接与交替段坍缩时保持结构与文本 100% 等价', () => {
    const state = createWordFadeState();
    const code = el('code', [textNode('run()')]);
    const link = el('a', [textNode('docs guide')], { href: 'https://example.com' });
    const tree1 = root(el('p', [textNode('see '), code, textNode(' in '), link, textNode(' now')]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    for (const word of words1) state.timeline.settled.add(word.key);

    const code2 = el('code', [textNode('run()')]);
    const link2 = el('a', [textNode('docs guide')], { href: 'https://example.com' });
    const tree2 = root(
      el('p', [textNode('see '), code2, textNode(' in '), link2, textNode(' now live')]),
    );
    run(tree2, state, 100);
    const p = tree2.children[0] as Element;
    expect(p.children[0]).toEqual(textNode('see '));
    expect(p.children[1]).toBe(code2);
    expect(p.children[2]).toEqual(textNode(' in '));
    expect(p.children[3]).toBe(link2);
    expect(link2.children).toEqual([textNode('docs guide')]);
    expect(p.children[4]).toEqual(textNode(' now '));
    expect(collectWords(tree2).map((w) => w.text)).toEqual(['live']);
    expect(nodeText(p)).toBe('see run() in docs guide now live');
  });

  it('相邻已定格词仅在非活动区间合并，不跨越活动词合并', () => {
    const state = createWordFadeState();
    const tree1 = root(el('p', [textNode('a b c d e')]));
    run(tree1, state);
    const words1 = collectWords(tree1);
    state.timeline.settled.add(words1[0].key);
    state.timeline.settled.add(words1[1].key);
    state.timeline.settled.add(words1[3].key);
    state.timeline.settled.add(words1[4].key);

    const tree2 = root(el('p', [textNode('a b c d e')]));
    run(tree2, state, 100);
    const p = tree2.children[0] as Element;
    expect(p.children).toHaveLength(3);
    expect(p.children[0]).toEqual(textNode('a b '));
    expect((p.children[1] as Element).properties?.dataWfKey).toBe(words1[2].key);
    expect(p.children[2]).toEqual(textNode('d e'));
  });
});

describe('globals.css 的 stream-word 动画本体', () => {
  const css = readFileSync(
    fileURLToPath(new URL('../../../styles/globals.css', import.meta.url)),
    'utf8',
  );

  it('引用 --motion-stream-word token(可被 --wf-duration 按段覆盖) + linear + both 填充', () => {
    const rule = /\.stream-word\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? '';
    expect(rule).toContain('var(--wf-duration, var(--motion-stream-word)) linear');
    expect(rule).toContain('var(--wf-delay');
    expect(rule).toContain('both');
    expect(css).not.toContain('--motion-ease-stream-word');
  });

  it('文字只动 color，避免每个词各占一个合成层；行内代码带底色，仍动 opacity', () => {
    const word = /@keyframes stream-word-in\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(word).toContain('color: transparent');
    expect(word).not.toMatch(/opacity|transform|width|height|margin|top|left/);
    const code = /@keyframes stream-code-in\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(code).toContain('opacity');
    expect(code).not.toMatch(/transform|width|height|margin|top|left/);
    expect(/\.stream-word\s*\{[\s\S]*?\}/.exec(css)?.[0]).not.toContain('infinite');
  });

  it('列表圆点 ::marker 淡入规则存在且纳入 reduced-motion 关停清单', () => {
    const rule = /\[data-stream-marker\]::marker\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? '';
    expect(rule).toContain('stream-marker-in');
    expect(rule).toContain('var(--wf-duration, var(--motion-stream-word)) linear');
    expect(rule).toContain('var(--wf-delay');
    expect(rule).toContain('both');
    const kf = /@keyframes stream-marker-in\s*\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(kf).toContain('color: transparent');
    expect(kf).not.toMatch(/opacity|transform/);
    expect(css).not.toContain('data-stream-block');
    expect(css).toMatch(
      /\.stream-word,\s*\[data-stream-marker\]::marker,[\s\S]{0,300}?animation: none !important/,
    );
  });
});

it('bounds retained word payload while keeping hot small entries and exact text', () => {
  const cold = 'cold-' + 'a'.repeat(60_000);
  const first = splitWords(cold);
  expect(first.join('')).toBe(cold);
  const hot = 'hot-small-budget-probe';
  const hotWords = splitWords(hot);
  for (let index = 0; index < 12; index += 1) {
    const text = `${index}-` + 'b'.repeat(60_000);
    expect(splitWords(text).join('')).toBe(text);
    expect(splitWords(hot)).toBe(hotWords);
  }
  expect(splitWords(cold)).not.toBe(first);
  const huge = 'oversize-' + 'c'.repeat(600_000);
  const hugeWords = splitWords(huge);
  expect(hugeWords.join('')).toBe(huge);
  expect(splitWords(huge)).not.toBe(hugeWords);
  expect(splitWords(hot)).toBe(hotWords);
});

describe('rehypeStreamWordFade zero-clone candidate & high-throughput degradation', () => {
  it('shares committed Map/Set on candidate without cloning and merges only candidateSettled on commit', () => {
    const committed = createWordFadeState();
    committed.timeline.settled.add('already-settled');
    committed.timeline.startAtByKey.set('wf-0', 0);
    committed.timeline.durationByKey.set('wf-0', WORD_FADE_MIN_DURATION_MS);
    committed.previous = [{ kind: 'text', content: 'old ', key: 'wf-0' }];
    committed.nextId = 1;

    const abandoned = createWordFadeCandidate(committed);
    expect(abandoned.timeline.startAtByKey).toBe(committed.timeline.startAtByKey);
    expect(abandoned.timeline.settled).toBe(committed.timeline.settled);

    run(root(el('p', [textNode('old new')])), abandoned, 160);
    expect(committed.timeline.settled.has('wf-0')).toBe(false);

    const committedCandidate = createWordFadeCandidate(committed);
    run(root(el('p', [textNode('old new')])), committedCandidate, 160);
    commitWordFadeCandidate(committed, committedCandidate);

    expect(committed.timeline.settled.has('already-settled')).toBe(true);
    expect(committed.timeline.settled.has('wf-0')).toBe(true);
    expect(committed.timeline.startAtByKey.has('wf-0')).toBe(false);
  });

  it('degrades newly arriving segments to settled spans during sustained high throughput and recovers after', () => {
    const state = createWordFadeState();
    for (let i = 0; i < 140; i += 1) {
      state.timeline.recentStarts.push(900 + Math.floor((i * 80) / 140));
    }

    const burstTree = root(el('p', [textNode('fast burst words here')]));
    run(burstTree, state, 1000);
    expect(nodeText(burstTree)).toBe('fast burst words here');
    expect(collectWords(burstTree)).toEqual([]);
    expect((burstTree.children[0] as Element).children).toEqual([textNode('fast burst words here')]);

    const calmTree = root(el('p', [textNode('fast burst words here resumed')]));
    run(calmTree, state, 1700);
    expect(collectWords(calmTree).map((w) => w.text)).toEqual(['resumed']);
  });
});
