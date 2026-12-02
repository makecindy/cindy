import { youtubeVideo } from '../richAnswer';
import { describe, expect, it } from 'vitest';
import { RichAnswerStream, RichInteractionMemory, hasRichAnswer, splitRichAnswer, richDefaults, richEvaluate, richLabel, richResolvedValues, richChart, richCalculationUnavailable, richVisualStyle, richVector, richLinePlot, richMediaSource, type RichPalette, type RichValues } from '../richAnswer';
// Tier 1: actual stream reducer. Regression targets are partial transport, edits,
// replay and preservation of user input; no DOM/source-string contracts.
const line = (seq: number, op: Record<string, unknown>) => JSON.stringify({ seq, ...op }) + '\n';
describe('streaming answer documents', () => {
  it('commits complete operations before the closing fence without exposing partial protocol', () => {
    const first = line(1, { op: 'create', id: 'title', kind: 'heading', props: { text: '你好' } });
    const second = line(2, { op: 'append', id: 'title', text: '，世界' });
    const parser = new RichAnswerStream();
    const input = 'Introduction\n```cindy-ui\n' + first + second;
    for (let length = 0; length <= input.length; length++) {
      const parts = splitRichAnswer(input.slice(0, length));
      const part = parts.find(p => p.kind === 'rich');
      if (!part) continue;
      const doc = parser.update(part.source, part.complete);
      const expected = length >= input.length ? '你好，世界' : length >= input.length - second.length ? '你好' : undefined;
      expect(doc.nodes.get('title')?.props.text).toBe(expected);
      expect(doc.issues).toBe(0);
    }
    expect(hasRichAnswer('```cindy-ui')).toBe(true);
    expect(hasRichAnswer('````markdown\n```cindy-ui\n{}\n```\n````')).toBe(false);
  });
  it('replays source snapshots, ignores duplicate operations and never mutates earlier snapshots', () => {
    const create = line(1, { op: 'create', id: 'a', kind: 'text', props: { text: 'one' } });
    const append = line(2, { op: 'append', id: 'a', text: ' two' });
    const parser = new RichAnswerStream(), first = parser.update(create);
    const next = parser.update(create + append + append);
    expect(next.nodes.get('a')?.props.text).toBe('one two');
    expect(first.nodes.get('a')?.props.text).toBe('one');
    expect(new RichAnswerStream().update(create + append).nodes).toEqual(next.nodes);
    expect(parser.update(create).nodes.get('a')?.props.text).toBe('one');
  });
  it.each([false, true])('recovers a prematurely finalized partial operation when the full snapshot arrives (newline=%s)', (newline) => {
    const heading = line(1, { op: 'create', id: 'title', kind: 'heading', props: { text: 'Results' } });
    const answer = line(2, { op: 'create', id: 'answer', kind: 'markdown', props: { text: 'Complete findings' } });
    const full = heading + (newline ? answer : answer.trimEnd());
    const parser = new RichAnswerStream();
    const partial = parser.update(heading + answer.slice(0, -8), true);
    expect(partial.roots).toEqual(['title']);
    expect(partial.issues).toBe(1);
    // Identical snapshots must not count the unfinished tail as another error.
    expect(parser.update(heading + answer.slice(0, -8), true).issues).toBe(1);
    const recovered = parser.update(full, true);
    expect(recovered.roots).toEqual(['title', 'answer']);
    expect(recovered.nodes.get('answer')?.props.text).toBe('Complete findings');
    expect(recovered.issues).toBe(0);
    expect(recovered.nodes).toEqual(new RichAnswerStream().update(full, true).nodes);
    expect(partial.roots).toEqual(['title']);
    expect(partial.nodes.has('answer')).toBe(false);
  });
  it('preserves a valid finalized tail and applies later operations exactly once', () => {
    const create = line(1, { op: 'create', id: 'answer', kind: 'text', props: { text: 'one' } }).trimEnd();
    const append = line(2, { op: 'append', id: 'answer', text: ' two' });
    const parser = new RichAnswerStream();
    const first = parser.update(create, true);
    const full = create + String.fromCharCode(10) + append;
    const next = parser.update(full, true);
    expect(next.nodes.get('answer')?.props.text).toBe('one two');
    expect(next.issues).toBe(0);
    expect(parser.update(full, true).nodes.get('answer')?.props.text).toBe('one two');
    expect(first.nodes.get('answer')?.props.text).toBe('one');
  });
  it.each(['create', 'append', 'patch'])('preserves a committed %s tail when malformed suffixes keep growing', (operation) => {
    const create = line(1, { op: 'create', id: 'answer', kind: 'text', props: { text: 'one' } });
    const update = operation === 'create' ? create.trimEnd() : create + line(2, operation === 'append'
      ? { op: 'append', id: 'answer', text: ' two' }
      : { op: 'patch', id: 'answer', props: { text: 'one two' } }).trimEnd();
    const expected = operation === 'create' ? 'one' : 'one two';
    const parser = new RichAnswerStream();
    const committed = parser.update(update, true);
    for (const suffix of ['{', '{"seq":', '{"seq":3']) {
      const next = parser.update(update + suffix, true);
      expect(next.nodes.get('answer')?.props.text).toBe(expected);
      expect(next.roots).toEqual(['answer']);
      expect(next.issues).toBeGreaterThan(0);
    }
    const prefix = update + '{"seq":3' + String.fromCharCode(10);
    const beforeRecovery = parser.update(prefix, true);
    const later = line(operation === 'create' ? 2 : 3, { op: 'create', id: 'later', kind: 'text', props: { text: 'Later' } });
    parser.update(prefix + later.slice(0, -8), true);
    const recovered = parser.update(prefix + later, true);
    expect(recovered.nodes.get('answer')?.props.text).toBe(expected);
    expect(recovered.nodes.get('later')?.props.text).toBe('Later');
    expect(recovered.issues).toBe(beforeRecovery.issues);
    expect(committed.nodes.get('answer')?.props.text).toBe(expected);
  });
  it('preserves committed content when an extended finalized tail exceeds the source limit', () => {
    const create = line(1, { op: 'create', id: 'answer', kind: 'text', props: { text: 'Readable' } }).trimEnd();
    const parser = new RichAnswerStream();
    parser.update(create, true);
    const rejected = parser.update(create + ' '.repeat(2_000_001), true);
    expect(rejected.nodes.get('answer')?.props.text).toBe('Readable');
    expect(rejected.issues).toBe(1);
    const recovered = parser.update(create + String.fromCharCode(10), true);
    expect(recovered.nodes.get('answer')?.props.text).toBe('Readable');
    expect(recovered.issues).toBe(0);
  });
  it('retains genuine malformed-line issues after an unfinished tail recovers', () => {
    const prefix = 'invalid' + String.fromCharCode(10);
    const answer = line(1, { op: 'create', id: 'answer', kind: 'text', props: { text: 'Readable' } });
    const parser = new RichAnswerStream();
    expect(parser.update(prefix + answer.slice(0, -8), true).issues).toBe(2);
    expect(parser.update(prefix + answer.slice(0, -8) + ' '.repeat(2_000_001), true).issues).toBe(2);
    const recovered = parser.update(prefix + answer, true);
    expect(recovered.nodes.get('answer')?.props.text).toBe('Readable');
    expect(recovered.issues).toBe(1);
  });
  it('keeps user-edited state while model defaults and calculated data change', () => {
    const parser = new RichAnswerStream(), memory = new RichInteractionMemory();
    const source = line(1, { op: 'create', id: 'months', kind: 'range', props: { default: 6 } }) + line(2, { op: 'create', id: 'cost', kind: 'stat', props: { value: { op: 'mul', args: [{ ref: 'months' }, 10] } } });
    let doc = parser.update(source);
    memory.set('owner/device/message', { months: 9 });
    doc = parser.update(source + line(3, { op: 'patch', id: 'months', props: { default: 12 } }));
    const values = { ...richDefaults(doc), ...memory.get('owner/device/message') };
    expect(richLabel(doc.nodes.get('cost')!, values)).toBe('90');
    expect(memory.get('other-owner/device/message')).toEqual({});
    expect(richEvaluate({ op: 'div', args: [1, 0] }, values)).toBeUndefined();
  });
  it('moves and removes subtrees and isolates invalid updates from existing readable content', () => {
    const ops = [
      { op: 'create', id: 'group', kind: 'stack' },
      { op: 'create', id: 'text', kind: 'text', parent: 'group', props: { text: 'Readable' } },
      { op: 'move', id: 'group', parent: 'group' },
      { op: 'move', id: 'text', parent: 'root' },
      { op: 'remove', id: 'group' },
    ];
    const doc = new RichAnswerStream().update(ops.map((op, i) => line(i + 1, op)).join(''));
    expect(doc.roots).toEqual(['text']);
    expect(doc.nodes.get('text')?.props.text).toBe('Readable');
    expect(doc.issues).toBe(1);
  });
  it('commits later operations after a malformed or skipped sequence instead of orphaning them', () => {
    // Real-world regression (session 3c876950): one unescaped quote in a props.text
    // used to reject every following line via the strict +1 gate, dropping 9 of 13 ops.
    const heading = (seq: number, id: string) => line(seq, { op: 'create', id, kind: 'heading', props: { text: id } });
    const malformed = '{"seq":3,"op":"create","id":"bad","kind":"markdown","props":{"text":"记了"注入"缺陷"}}\n';
    const doc = new RichAnswerStream().update(heading(1, 'a') + heading(2, 'b') + malformed + heading(4, 'c') + heading(5, 'd'));
    expect(doc.roots).toEqual(['a', 'b', 'c', 'd']);
    expect(doc.nodes.has('bad')).toBe(false);
    expect(doc.issues).toBe(2); // the malformed line itself + the skipped sequence 3
    const skipped = new RichAnswerStream().update(heading(1, 'a') + heading(3, 'c') + heading(4, 'd'));
    expect(skipped.roots).toEqual(['a', 'c', 'd']);
    expect(skipped.issues).toBe(1);
  });
});
it('restores persisted controls without overwriting input entered during a slow load', async () => {
  let release!: (value: string | null) => void;
  let persisted = '';
  const memory = new RichInteractionMemory({
    read: () => new Promise(resolve => { release = resolve; }),
    write: async value => { persisted = value; },
  });
  const loading = memory.load();
  memory.set('owner/device/message', { months: 9 });
  release(JSON.stringify({ version: 1, entries: [['owner/device/message', { months: 2, enabled: true }]] }));
  await loading;
  expect(memory.get('owner/device/message')).toEqual({ months: 9, enabled: true });
  await memory.flush();
  const restored = new RichInteractionMemory({ read: async () => persisted, write: async () => {} });
  await restored.load();
  expect(restored.get('owner/device/message')).toEqual({ months: 9, enabled: true });
});

// Tier 1: a real Claude comparison referenced calculated stat IDs. Previously
// totals were right but the winner, savings and chart silently treated them as zero.
it('resolves calculated references and updates dependent labels and charts after input', () => {
  const source = [
    { id: 'months', kind: 'range', props: { default: 6 } },
    { id: 'extra', kind: 'check', props: { default: false } },
    { id: 'saving', kind: 'stat', props: { value: { op: 'sub', args: [{ ref: 'monthly' }, { ref: 'yearly' }] } } },
    { id: 'monthly', kind: 'stat', props: { value: { op: 'mul', args: [{ ref: 'months' }, { op: 'if', args: [{ ref: 'extra' }, 25, 20] }] } } },
    { id: 'yearly', kind: 'stat', props: { value: { op: 'add', args: [180, { op: 'if', args: [{ ref: 'extra' }, { op: 'mul', args: [5, { ref: 'months' }] }, 0] }] } } },
    { id: 'winner', kind: 'text', props: { value: { op: 'if', args: [{ op: 'gt', args: [{ ref: 'saving' }, 0] }, 'yearly', 'monthly'] } } },
    { id: 'chart', kind: 'chart', props: { data: [{ label: 'Monthly', value: { ref: 'monthly' } }, { label: 'Yearly', value: { ref: 'yearly' } }] } },
  ].map((node, i) => line(i + 1, { op: 'create', ...node })).join('');
  const doc = new RichAnswerStream().update(source, true);
  const initial = richResolvedValues(doc);
  expect(richLabel(doc.nodes.get('winner')!, initial)).toBe('monthly');
  const edited = richResolvedValues(doc, { months: 12, extra: true });
  expect(richLabel(doc.nodes.get('saving')!, edited)).toBe('60');
  expect(richLabel(doc.nodes.get('winner')!, edited)).toBe('yearly');
  expect(richChart(doc.nodes.get('chart')!, edited).map(x => x.value)).toEqual([300, 240]);
});
it('keeps missing, cyclic and invalid calculations unavailable instead of reporting zero', () => {
  const source = line(1, { op: 'create', id: 'a', kind: 'stat', props: { value: { ref: 'b' } } });
  const parser = new RichAnswerStream();
  let doc = parser.update(source);
  expect(richCalculationUnavailable(doc.nodes.get('a')!, richResolvedValues(doc))).toBe(true);
  doc = parser.update(source + line(2, { op: 'create', id: 'b', kind: 'stat', props: { value: { ref: 'a' } } }));
  expect(richLabel(doc.nodes.get('a')!, richResolvedValues(doc))).toBe('—');
  doc = parser.update(source + line(2, { op: 'create', id: 'b', kind: 'stat', props: { value: 25 } }));
  expect(richLabel(doc.nodes.get('a')!, richResolvedValues(doc))).toBe('25');
  expect(richEvaluate({ op: 'add', args: ['', 2] }, {})).toBeUndefined();
  expect(richEvaluate({ op: 'concat', args: Array(32).fill({ ref: 'text' }) }, { text: 'a'.repeat(4096) })).toBeUndefined();
});

const palette: RichPalette = { primary: "P", secondary: "S", tertiary: "T", success: "OK", warning: "W", danger: "D", border: "B" };
// Tier 1: model visual attributes must reach both renderers without admitting
// executable SVG/URL payloads; the reported stock data must not flatten at zero.
it("maps color roles, keeps vector geometry, excludes executable attributes, and fits line domains", () => {
  const source = line(1, {
    op: "create",
    id: "visual",
    kind: "svg",
    props: {
      style: {
        color: "secondary",
        fontSize: 28,
        gap: 24,
        backgroundColor: "url(https://example.test/track)",
      },
      viewBox: [0, 0, 400, 240],
      shapes: [
        {
          type: "path",
          d: "M 0 20 L 40 30",
          stroke: "success",
          fill: "none",
          strokeWidth: 4,
          onClick: "alert(1)",
        },
        { type: "script", text: "alert(1)" },
        { type: "image", href: "file:///private" },
        { type: "text", x: 20, y: 40, text: "Model label", fill: "#1257ab" },
      ],
    },
  });
  const doc = new RichAnswerStream().update(source, true),
    node = doc.nodes.get("visual")!;
  expect(doc.issues).toBe(0);
  expect(richVisualStyle(node, palette)).toEqual({
    color: "S",
    fontSize: 28,
    gap: 24,
  });
  const vector = richVector(node, palette);
  expect(vector.viewBox).toBe("0 0 400 240");
  expect(vector.shapes).toHaveLength(2);
  expect(vector.shapes[0].props).toEqual({
    d: "M 0 20 L 40 30",
    stroke: "OK",
    fill: "none",
    strokeWidth: 4,
  });
  const data = [
    23972.29, 24040.34, 24280.56, 24130.5, 23785.79, 24213.55, 24271.2,
    24345.22, 24314.17, 24062.72, 24186.83,
  ].map((value, i) => ({ label: String(i), value }));
  const plot = richLinePlot(data, 640);
  expect(plot.min).toBeGreaterThan(23000);
  expect(plot.max).toBeGreaterThan(24345.22);
  expect(plot.showValues).toBe(false);
  const chosen = richLinePlot(data, 640, {
    yMin: 23000,
    yMax: 25000,
    height: 300,
    ticks: 6,
    showValues: true,
  });
  expect(chosen).toMatchObject({
    min: 23000,
    max: 25000,
    height: 300,
    showValues: true,
  });
  expect(chosen.ticks).toHaveLength(6);
});

// Tier 1: small-valued series used to round every axis label to zero; mobile
// nested charts also need x labels sampled independently of point annotations.
it("keeps small-valued axes distinguishable and dense dates on the same coordinate system", () => {
  const plot = richLinePlot(
    Array.from({ length: 11 }, (_, i) => ({
      label: `10/${i + 2}`,
      value: 0.00001 + i * 0.000001,
    })),
    300,
  );
  expect(new Set(plot.ticks.map((t) => t.label)).size).toBe(plot.ticks.length);
  expect(plot.labels.length).toBeLessThan(plot.points.length);
  expect(
    plot.labels.every((t) =>
      plot.points.some((p) => p.x === t.x && p.label === t.label),
    ),
  ).toBe(true);
  expect(
    richLinePlot([{ label: "a", value: 24000 }], 300, { includeZero: true })
      .min,
  ).toBeLessThanOrEqual(0);
});

// Unit: RFC 3986 schemes are case-insensitive. Existing media coverage missed
// case normalization; only the scheme may change, and unsafe schemes stay denied.
it.each([
  ['HTTPS://Example.test/Media/Image.PNG?Token=Aa%2Bb#Preview', 'https://Example.test/Media/Image.PNG?Token=Aa%2Bb#Preview'],
  ['CINDY-MEDIA://blobs/AbC123.PNG?Token=Aa%2Bb#Preview', 'cindy-media://blobs/AbC123.PNG?Token=Aa%2Bb#Preview'],
])('normalizes only the allowed scheme in %s', (src, expected) => {
  expect(richMediaSource({ id: 'media', kind: 'image', props: { src }, children: [] })).toBe(expected);
});
it.each(['JaVaScRiPt:alert(1)', 'DaTa:text/html;base64,PHNjcmlwdD4='])('rejects unsafe media scheme %s', src => {
  expect(richMediaSource({ id: 'media', kind: 'image', props: { src }, children: [] })).toBeNull();
});

// Unit: the reported YouTube watch URL used to reach the file player. Existing
// media tests cover file URLs only; verify host routing and the navigation boundary.
it('routes YouTube pages to canonical players without turning arbitrary URLs into embeds', () => {
  for (const src of ['https://www.youtube.com/watch?v=glW1pXWebnY', 'https://youtu.be/glW1pXWebnY', 'https://m.youtube.com/shorts/glW1pXWebnY']) {
    const video = youtubeVideo(src)!;
    expect(video.id).toBe('glW1pXWebnY');
    expect(video.embed).toBe('https://www.youtube.com/embed/glW1pXWebnY?playsinline=1&autoplay=0');
  }
  expect(youtubeVideo('https://youtu.be/glW1pXWebnY?t=1m2s')?.embed).toContain('start=62');
  for (const src of ['https://youtube.com.evil.test/watch?v=glW1pXWebnY', 'https://evil@www.youtube.com/watch?v=glW1pXWebnY', 'file:///watch?v=glW1pXWebnY', 'https://example.org/movie.mp4', 'https://youtube.com/watch?v=bad']) expect(youtubeVideo(src)).toBeNull();
  expect(youtubeVideo('https://www.youtube-nocookie.com/embed/glW1pXWebnY?autoplay=1')?.embed).toBe('https://www.youtube.com/embed/glW1pXWebnY?playsinline=1&autoplay=0');
});
// 2026-10-18 owner decision: colors and backgrounds belong to Cindy. Answers written
// before it (and literal colors from models) must not paint backgrounds or custom colors.
it("ignores model backgrounds and color values and keeps borders on the host border", () => {
  const card = new RichAnswerStream().update(
    line(1, { op: "create", id: "card", kind: "stack", props: { style: { backgroundColor: { light: "#14161b", dark: "#101216" }, color: { light: "#f5f6f8", dark: "#f5f6f8" }, borderColor: "#2a2e36", borderWidth: 3, padding: 20 } } }),
    true,
  ).nodes.get("card")!;
  expect(richVisualStyle(card, palette)).toEqual({ padding: 20, borderWidth: 1, borderStyle: "solid", borderColor: "B" });
  expect(richVisualStyle(card)).toEqual({ padding: 20, borderWidth: 1 });
});

// Unit: new explicit send protocol. Existing local-state tests cannot detect a
// message duplicated on double-click/remount or an invalid expression submitted.
it('resolves only bounded message text and keeps local actions independent', async () => {
  const { richSendText, richSendPreview, richAction } = await import('../richAnswer');
  const node = { id: 'send', kind: 'button' as const, children: [], props: {
    send: { op: 'concat', args: ['Plan: ', { ref: 'choice' }] },
    set: { choice: 'local' },
  } };
  expect(richSendText(node, { choice: 'Park' })).toBe('Plan: Park');
  expect(richSendText(node, {})).toBeUndefined();
  for (const send of ['', '   ', false, { op: 'execute', args: ['bad'] }, 'x'.repeat(16001)])
    expect(richSendText({ ...node, props: { send } }, {})).toBeUndefined();
  expect(richAction(node, {})).toEqual({ choice: 'local' });
  // A form that has not been filled in is not an error; an oversized message is.
  const draft = { ...node, props: { send: { ref: 'note' } } };
  expect(richSendPreview(draft, { note: '' })).toEqual({});
  expect(richSendPreview(draft, { note: 'x'.repeat(16001) }).issue).toBe('sendTextUnavailable');
});

it('holds an in-flight submission across remounts and restores accepted receipts', async () => {
  const { RichSubmissionController } = await import('../richAnswer');
  let persisted = '';
  const storage = { read: async () => persisted, write: async (v: string) => { persisted = v; } };
  const memory = new RichInteractionMemory(storage), controller = new RichSubmissionController(memory);
  let finish!: (accepted: boolean) => void;
  const messages: string[] = [];
  const send = (text: string) => { messages.push(text); return new Promise<boolean>(resolve => { finish = resolve; }); };
  const first = controller.submit('owner:message:send', 'Plan: Park', send);
  await memory.load();
  await Promise.resolve();
  await controller.submit('owner:message:send', 'Plan: Park', send);
  expect(controller.status('owner:message:send', 'Plan: Park')).toBe('sending');
  expect(messages).toEqual(['Plan: Park']);
  finish(true); await first;
  const restored = new RichSubmissionController(new RichInteractionMemory(storage));
  await restored.submit('owner:message:send', 'Plan: Park', send);
  expect(messages).toEqual(['Plan: Park']);
  expect(restored.status('owner:message:send', 'Plan: Park')).toBe('sent');
  expect(restored.status('owner:message:send', 'Plan: Museum')).toBe('idle');
  expect(restored.status('other-owner:message:send', 'Plan: Park')).toBe('idle');
});

it('lets the user retry a refused submission without consuming field values', async () => {
  const { RichSubmissionController } = await import('../richAnswer');
  const memory = new RichInteractionMemory(), controller = new RichSubmissionController(memory);
  memory.set('fields', { choice: 'Park' });
  await controller.submit('receipt', 'Park', async () => false);
  expect(controller.status('receipt', 'Park')).toBe('failed');
  expect(memory.get('fields')).toEqual({ choice: 'Park' });
  await controller.submit('receipt', 'Park', async () => true);
  expect(controller.status('receipt', 'Park')).toBe('sent');
});


// #7627: two near-miss drafts models keep writing. Both used to drop the whole
// node (or all of its text) and leave only the "part of this content was hidden" line.
describe('malformed node drafts stay readable', () => {
  it('keeps the text of a node whose props is a plain string', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'b', kind: 'text', props: '这一行会消失' }),
    );
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('b')?.props.text).toBe('这一行会消失');
  });
  it('turns inline children of a details node into child nodes', () => {
    const doc = new RichAnswerStream().update(
      line(1, {
        op: 'create',
        id: 'd',
        kind: 'details',
        props: { label: '折叠块', children: [{ kind: 'markdown', text: '正文' }] },
      }),
    );
    const details = doc.nodes.get('d');
    expect(doc.issues).toBe(0);
    expect(details?.props.children).toBeUndefined();
    expect(details?.children).toHaveLength(1);
    const child = doc.nodes.get(details?.children[0] ?? '');
    expect(child?.kind).toBe('markdown');
    expect(child?.props.text).toBe('正文');
  });
});

// 测试价值
// - 生产入口与可观察结果：RichAnswerStream 重放 cindy-ui 围栏；用户看到容器卡片里的
//   正文，而不是空卡片加「部分内容未能显示」。
// - Bug／规则依据：会话 66065272 实录（details 写 children:["kind:stack"]，另有 5 条
//   append 直接打到 stack/details 容器，正文全部丢失）；#7627 同族的第三类笔误。
// - 现有覆盖缺口：#7627 用例只盖裸字符串 props 与对象型内联 children；
//   append→容器与字符串 children draft 均无覆盖。
// - 最小失败输入：create details(children:["kind:stack"]) + append 到容器。
// - tier：unit（与同文件流归约测试同级，复用同一模块加载）。
// - 实测耗时：pnpm --filter @cindy/maker-shared exec vitest run src/__tests__/richAnswer.test.ts
//   （修复前新增用例红、修复后全绿）。
describe('append to a container stays readable', () => {
  it('routes prose appended to a container into one implicit markdown child', () => {
    const parser = new RichAnswerStream();
    const source =
      line(1, { op: 'create', id: 'card', kind: 'stack' }) +
      line(2, { op: 'append', id: 'card', text: '**提交表**\n' });
    const doc = parser.update(source + line(3, { op: 'append', id: 'card', text: '| a | b |' }));
    const children = doc.nodes.get('card')?.children ?? [];
    expect(children).toEqual(['card-1']);
    expect(doc.nodes.get('card-1')?.kind).toBe('markdown');
    expect(doc.nodes.get('card-1')?.props.text).toBe('**提交表**\n| a | b |');
    expect(doc.issues).toBe(0);
    // 历史消息从原文重放，容错结果必须逐节点一致。
    expect(new RichAnswerStream().update(source + line(3, { op: 'append', id: 'card', text: '| a | b |' })).nodes).toEqual(doc.nodes);
  });

  it('keeps a details label and its appended body when children only name kinds', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'd', kind: 'details', props: { label: '折叠块', children: ['kind:stack'] } }) +
      line(2, { op: 'append', id: 'd', text: '正文' }),
    );
    const details = doc.nodes.get('d');
    expect(details?.props.label).toBe('折叠块');
    expect(details?.children).toHaveLength(1);
    expect(doc.nodes.get(details?.children[0] ?? '')?.props.text).toBe('正文');
    // 只有救不回的字符串 draft 计一次，append 本身算成功。
    expect(doc.issues).toBe(1);
  });

  it('grows a fresh implicit child after the old subtree is removed or moved away', () => {
    const parser = new RichAnswerStream();
    const base =
      line(1, { op: 'create', id: 'card', kind: 'stack' }) +
      line(2, { op: 'append', id: 'card', text: 'one' });
    const removed = parser.update(
      base + line(3, { op: 'remove', id: 'card' }) +
      line(4, { op: 'create', id: 'card', kind: 'stack' }) +
      line(5, { op: 'append', id: 'card', text: 'two' }),
    );
    expect(removed.nodes.get('card')?.children).toEqual(['card-1']);
    expect(removed.nodes.get('card-1')?.props.text).toBe('two');
    const moved = parser.update(
      base + line(3, { op: 'move', id: 'card-1', parent: 'root' }) +
      line(4, { op: 'append', id: 'card', text: 'two' }),
    );
    expect(moved.roots).toContain('card-1');
    expect(moved.nodes.get('card-1')?.props.text).toBe('one');
    expect(moved.nodes.get('card')?.children).toEqual(['card-1-2']);
    expect(moved.nodes.get('card-1-2')?.props.text).toBe('two');
  });

  it('still rejects appends to leaves that render no text', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'stat', kind: 'stat', props: { value: 1 } }) +
      line(2, { op: 'append', id: 'stat', text: 'x' }),
    );
    expect(doc.nodes.get('stat')?.props.text).toBeUndefined();
    expect(doc.issues).toBe(1);
  });

  // Greptile P1：删除容器后旧映射仍在，重建同名容器时同 id 可能换成别的 kind，
  // 正文会写进不渲染 props.text 的节点并且不计 issues。
  it('keeps prose out of a rebuilt container child that is not the implicit one', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'card', kind: 'stack' }) +
      line(2, { op: 'append', id: 'card', text: 'one' }) +
      line(3, { op: 'remove', id: 'card' }) +
      line(4, { op: 'create', id: 'card', kind: 'stack', props: { children: [{ kind: 'stat', props: { value: 1 } }] } }) +
      line(5, { op: 'append', id: 'card', text: 'two' }),
    );
    const children = doc.nodes.get('card')?.children ?? [];
    expect(children).toHaveLength(2);
    const stat = doc.nodes.get(children[0]);
    expect(stat?.kind).toBe('stat');
    expect(stat?.props.text).toBeUndefined();
    const body = doc.nodes.get(children[1]);
    expect(body?.kind).toBe('markdown');
    expect(body?.props.text).toBe('two');
  });

  // Greptile P2：节点数上限只在真要新建节点时才拦，追加到已有隐式子节点不受限。
  it('appends to an existing implicit child after the node limit is reached', () => {
    const head =
      line(1, { op: 'create', id: 'card', kind: 'stack' }) +
      line(2, { op: 'append', id: 'card', text: 'one' });
    const filler = Array.from({ length: 2046 }, (_, i) =>
      line(i + 3, { op: 'create', id: `n${i}`, kind: 'text', props: { text: 'x' } }),
    ).join('');
    const doc = new RichAnswerStream().update(
      head + filler + line(2049, { op: 'append', id: 'card', text: 'two' }),
      true,
    );
    expect(doc.nodes.size).toBe(2048);
    expect(doc.nodes.get('card-1')?.props.text).toBe('onetwo');
    expect(doc.issues).toBe(0);
  });

  // 维护者 zqchris：append → create 子节点 → 再 append 时，第二段正文不能并进
  // 排在子节点之前的隐式子节点，否则读者看到的顺序与模型写的顺序不一致。
  it('keeps appended prose in the order the model wrote it', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'card', kind: 'stack' }) +
      line(2, { op: 'append', id: 'card', text: 'before' }) +
      line(3, { op: 'create', id: 'table', kind: 'markdown', parent: 'card', props: { text: '| a |' } }) +
      line(4, { op: 'append', id: 'card', text: 'after' }),
    );
    const children = doc.nodes.get('card')?.children ?? [];
    expect(children).toHaveLength(3);
    expect(doc.nodes.get(children[0])?.props.text).toBe('before');
    expect(doc.nodes.get(children[1])?.props.text).toBe('| a |');
    expect(doc.nodes.get(children[2])?.props.text).toBe('after');
    expect(doc.issues).toBe(0);
  });
});
describe('inline draft limits', () => {
  it('caps nested inline drafts at the depth limit', () => {
    let nested: Record<string, unknown> = { kind: 'markdown', text: 'deepest' };
    for (let level = 0; level < 40; level++) nested = { kind: 'stack', children: [nested] };
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'd', kind: 'details', props: { label: '折叠块', children: [nested] } }),
    );
    expect(doc.nodes.size).toBeLessThanOrEqual(32);
    expect(doc.nodes.get('d')?.children).toHaveLength(1);
    // 被深度上限截掉的子树属于「没能显示出来的内容」, 不能让 issues 保持 0。
    expect(doc.issues).toBeGreaterThan(0);
  });
  it('skips one unreadable inline draft without losing its siblings', () => {
    const doc = new RichAnswerStream().update(
      line(1, {
        op: 'create',
        id: 'd',
        kind: 'details',
        props: {
          label: '折叠块',
          children: [
            { kind: 'markdown', text: '第一段' },
            { kind: 'text', props: 123 },
            { kind: 'markdown', text: '第二段' },
          ],
        },
      }),
    );
    const details = doc.nodes.get('d');
    expect(details?.children).toHaveLength(2);
    const texts = (details?.children ?? []).map((id) => doc.nodes.get(id)?.props.text);
    expect(texts).toEqual(['第一段', '第二段']);
    expect(doc.issues).toBe(1);
  });
});
describe('inline draft ids', () => {
  it('limits string props by the size of the node it becomes', () => {
    const quoted = '"'.repeat(65_535);
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'q', kind: 'text', props: quoted }),
    );
    // 原始字符串没超限, 但存下来的是 {text: ...}, 序列化后翻倍越过上限。
    expect(doc.nodes.get('q')).toBeUndefined();
    expect(doc.issues).toBe(1);
    const plain = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'p', kind: 'text', props: 'a'.repeat(30_000) }),
    );
    expect(plain.nodes.get('p')?.props.text).toHaveLength(30_000);
  });
  it('keeps generated ids inside the eighty character grammar', () => {
    const parentId = 'p'.repeat(79);
    const drafts = Array.from({ length: 1001 }, (_, i) => ({ kind: 'markdown', text: `第${i}段` }));
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: parentId, kind: 'details', props: { label: '折叠块', children: drafts } }),
    );
    const children = doc.nodes.get(parentId)?.children ?? [];
    expect(children).toHaveLength(1001);
    expect(new Set(children).size).toBe(1001);
    for (const id of children) expect(id.length).toBeLessThanOrEqual(80);
    expect(doc.issues).toBe(0);
  });
});

// #7627 review: a draft that names itself keeps that id, and a bare string only
// counts as text for the kinds that render `props.text`.
describe('inline draft ids and text-only props', () => {
  it('keeps an inline child id that the draft declares', () => {
    const doc = new RichAnswerStream().update(
      line(1, {
        op: 'create',
        id: 'tabs',
        kind: 'details',
        props: {
          label: 'x',
          children: [
            { id: 'second', kind: 'markdown', text: 'two' },
            { kind: 'markdown', text: 'three' },
          ],
        },
      }),
    );
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('tabs')?.children[0]).toBe('second');
  });

  it('keeps a string props on the kinds that render text from it', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'm', kind: 'math', props: 'E = mc^2' }),
    );
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('m')?.props.text).toBe('E = mc^2');
  });
  it('drops a string props on a kind that never reads text', () => {
    const doc = new RichAnswerStream().update(
      line(1, { op: 'create', id: 'd', kind: 'details', props: 'plain string' }),
    );
    expect(doc.nodes.has('d')).toBe(false);
    expect(doc.issues).toBe(1);
  });
});

/*
 * 测试价值（plugin data, tables, steps and call actions）
 * - 生产入口与可观察结果：RichAnswerStream + richResolvedValues / richTableRows / richSteps /
 *   richChart / richCallPreview / RichCallController / richAnswerText，即两端渲染与 IM 投影读取的值。
 * - 依据：本 PR 的组件协议（call、列表值、table/steps）；实测中模型把 result/once 写进 call，
 *   以及提交前引用结果的节点显示「无法计算」。
 * - 覆盖缺口：既有用例只有标量值和 send 按钮。
 * - 最小失败输入：见各用例；tier：unit（纯内存，无 DOM）。
 */
describe('plugin data, tables and call actions', () => {
  // Review regression (mobile number field): typing "1.5" one key at a time lost the dot,
  // because each keystroke became a number and the controlled field showed it back as "1".
  it('keeps partial number input as typed while sums still read it', async () => {
    const { richNumberInput } = await import('../richAnswer');
    expect(['1', '1.', '1.5', '-', '', '1.0'].map(richNumberInput)).toEqual([1, '1.', 1.5, '-', '', '1.0']);
    expect(richEvaluate({ op: 'mul', args: [richNumberInput('2.'), 3] }, {})).toBe(6);
  });
  const parse = (...ops: Record<string, unknown>[]) =>
    new RichAnswerStream().update(ops.map((op, i) => line(i + 1, op)).join(''), true);

  it('totals an editable table through calculated columns and ignores a blank new row', async () => {
    const { richTableRows } = await import('../richAnswer');
    const doc = parse(
      { op: 'create', id: 'items', kind: 'table', props: { bind: 'rows', columns: [
        { key: 'name', label: 'Item', input: 'text' },
        { key: 'qty', label: 'Qty', input: 'number' },
        { key: 'price', label: 'Price', input: 'number' },
        { key: 'amount', label: 'Amount', value: { op: 'mul', args: [{ ref: 'row.qty' }, { ref: 'row.price' }] } },
      ], default: [{ name: 'Monitor', qty: 3, price: 1899 }] } },
      { op: 'create', id: 'total', kind: 'stat', props: { label: 'Total', value: { op: 'sum', args: [{ ref: 'rows' }, 'amount'] } } },
    );
    expect(doc.issues).toBe(0);
    expect(richResolvedValues(doc).total).toBe(5697);
    // The user adds an empty row: the total is unchanged, not unavailable.
    const edited: RichValues = { rows: [{ name: 'Monitor', qty: 3, price: 1899 }, {}] };
    const values = richResolvedValues(doc, edited);
    expect(values.total).toBe(5697);
    expect(richTableRows(doc.nodes.get('items')!, values)).toEqual([{ name: 'Monitor', qty: 3, price: 1899, amount: 5697 }, {}]);
  });

  it('reads plugin results by dotted path for stats, tables, steps and charts', async () => {
    const { richTableRows, richSteps, richChart } = await import('../richAnswer');
    const doc = parse(
      { op: 'create', id: 'left', kind: 'stat', props: { label: 'Left', value: { ref: 'budget.total.remaining' } } },
      { op: 'create', id: 'count', kind: 'stat', props: { label: 'Departments', value: { op: 'len', args: [{ ref: 'budget.departments' }] } } },
      { op: 'create', id: 'table', kind: 'table', props: { columns: [{ key: 'department', label: 'Dept' }, { key: 'remaining', label: 'Left' }], rows: { ref: 'budget.departments' } } },
      { op: 'create', id: 'chart', kind: 'chart', props: { label: 'Left', variant: 'bar', data: { ref: 'budget.departments' }, labelKey: 'department', valueKey: 'remaining' } },
      { op: 'create', id: 'steps', kind: 'steps', props: { items: { ref: 'request.steps' } } },
    );
    const values = richResolvedValues(doc, {
      budget: { total: { remaining: 239200 }, departments: [{ department: 'R&D', remaining: 117600 }, { department: 'Ops', remaining: 21200 }] },
      request: { steps: [{ name: 'Submit', status: 'done' }, { name: 'Finance', status: 'rejected', comment: 'No budget' }, { name: 'Buy', status: 'pending' }] },
    });
    expect([values.left, values.count]).toEqual([239200, 2]);
    expect(richTableRows(doc.nodes.get('table')!, values)).toHaveLength(2);
    expect(richChart(doc.nodes.get('chart')!, values)).toEqual([{ label: 'R&D', value: 117600 }, { label: 'Ops', value: 21200 }]);
    expect(richSteps(doc.nodes.get('steps')!, values).map((step) => [step.status, step.detail])).toEqual([['done', ''], ['failed', 'No budget'], ['pending', '']]);
    // Lists are data: shown as text they stay unavailable instead of "[object Object]".
    expect(richLabel({ id: 't', kind: 'text', props: { text: { ref: 'budget' } }, children: [] }, values)).toBe('—');
  });

  it('builds a call from literal arguments holding expressions, wherever the model put result/once', async () => {
    const { richCallPreview, richCallOptions, richAwaitedResults, richReadsAwaited } = await import('../richAnswer');
    const doc = parse(
      { op: 'create', id: 'qty', kind: 'input', props: { label: 'Qty', type: 'number', default: 3 } },
      { op: 'create', id: 'go', kind: 'button', props: { label: 'Submit', call: {
        plugin: 'procurement-budget-example', tool: 'submit_request', result: 'receipt', once: true,
        args: { department: 'Design', items: [{ name: 'Monitor', quantity: { ref: 'qty' }, unitPrice: 1899 }] } } } },
      { op: 'create', id: 'id', kind: 'stat', props: { label: 'Request', value: { ref: 'receipt.id' } } },
    );
    const values = richResolvedValues(doc);
    const node = doc.nodes.get('go')!;
    expect(richCallPreview(node, values).request).toEqual({ plugin: 'procurement-budget-example', tool: 'submit_request',
      args: { department: 'Design', items: [{ name: 'Monitor', quantity: 3, unitPrice: 1899 }] } });
    expect(richCallOptions(node)).toEqual({ result: 'receipt', once: true });
    // Before the click the receipt stat waits silently instead of "unavailable".
    const awaited = richAwaitedResults(doc, values);
    expect(richReadsAwaited(doc.nodes.get('id')!, awaited)).toBe(true);
    expect(richReadsAwaited(doc.nodes.get('id')!, richAwaitedResults(doc, { ...values, receipt: { id: 'PR-1' } }))).toBe(false);
    // An unknown binding or an invalid tool name never produces a request.
    expect(richCallPreview({ ...node, props: { call: { plugin: 'p', tool: 'submit', args: { n: { ref: 'missing' } } } } }, values))
      .toEqual({ issue: 'sendValueUnavailable' });
    expect(richCallPreview({ ...node, props: { call: { plugin: 'p', tool: 'rm -rf' } } }, values)).toEqual({ issue: 'callUnavailable' });
  });

  it('stores a result once, refuses a repeat submission and keeps failures retryable', async () => {
    const { RichCallController } = await import('../richAnswer');
    const memory = new RichInteractionMemory(), controller = new RichCallController(memory);
    const request = { plugin: 'p', tool: 'submit_request', args: { qty: 3 } };
    let calls = 0;
    const ok = async () => { calls++; return { ok: true as const, result: { id: 'PR-1', steps: [{ name: 'Submit', status: 'done' }], empty: null } }; };
    await controller.call('k', { stateKey: 's', result: 'receipt', once: true }, request, ok);
    expect(memory.get('s').receipt).toEqual({ id: 'PR-1', steps: [{ name: 'Submit', status: 'done' }] });
    expect(controller.state('k', request).status).toBe('done');
    await controller.call('k', { stateKey: 's', result: 'receipt', once: true }, request, ok);
    expect(calls).toBe(1);
    // Changed values may be submitted again.
    expect(controller.state('k', { ...request, args: { qty: 4 } }).status).toBe('idle');

    await controller.call('f', { stateKey: 's', result: 'other', once: true }, request, async () => ({ ok: false, message: 'Over budget' }));
    expect(controller.state('f', request)).toMatchObject({ status: 'failed', error: 'Over budget' });
    expect(memory.get('s').other).toBeUndefined();
    const huge = 'x'.repeat(70_000);
    let bigCalls = 0;
    const bigOk = async () => { bigCalls += 1; return { ok: true as const, result: { huge } }; };
    await controller.call('h', { stateKey: 's', result: 'big', once: true }, request, bigOk);
    // Accepted but too large to keep: shown as done with a notice, and the write is not reopened.
    expect(controller.state('h', request)).toMatchObject({ status: 'done', errorCode: 'resultTooLarge' });
    await controller.call('h', { stateKey: 's', result: 'big', once: true }, request, bigOk);
    expect(bigCalls).toBe(1);
  });

  it('restores stored plugin results after a restart', async () => {
    let saved: string | null = null;
    const storage = { read: async () => saved, write: async (v: string) => { saved = v; } };
    const memory = new RichInteractionMemory(storage);
    memory.set('s', { receipt: { id: 'PR-1', items: [1, 2] } });
    await memory.flush();
    const restored = new RichInteractionMemory(storage);
    await restored.load();
    expect(restored.get('s').receipt).toEqual({ id: 'PR-1', items: [1, 2] });
  });

  it('projects tables, steps and badges into readable text for channels without components', async () => {
    const { richAnswerText } = await import('../richAnswer');
    const source = '```cindy-ui\n' + [
      line(1, { op: 'create', id: 't', kind: 'table', props: { label: 'Budget', columns: [{ key: 'd', label: 'Dept' }, { key: 'v', label: 'Left' }], rows: [{ d: 'R&D', v: 117600 }] } }),
      line(2, { op: 'create', id: 's', kind: 'steps', props: { items: [{ label: 'Submit', status: 'done' }, { label: 'Finance', status: 'current' }] } }),
      line(3, { op: 'create', id: 'b', kind: 'badge', props: { text: 'Pending' } }),
      line(4, { op: 'create', id: 'go', kind: 'button', props: { label: 'Submit', call: { plugin: 'p', tool: 't' } } }),
    ].join('') + '```\n';
    const text = richAnswerText(source);
    expect(text).toContain('| Dept | Left |');
    expect(text).toContain(`| R&D | ${(117600).toLocaleString()} |`);
    expect(text).toContain('✓ Submit\n● Finance');
    expect(text).toContain('Pending');
    expect(text).not.toContain('Submit\n\nSubmit');
  });
});

// Tier 1: protocol behavior reached through RichAnswerStream, the evaluator and the text
// projection used for copy/IM. Gaps covered: per-record cards from plugin data, interactive
// filtering without the model, links, data-driven media and annotation values (none existed).
describe('repeat, filtering, links and annotations', () => {
  const doc = (lines: Record<string, unknown>[]) =>
    new RichAnswerStream().update(lines.map((l, i) => line(i + 1, i === 0 ? { version: 1, ...l } : l)).join(''), true);
  const requests = [
    { id: 'PR-1', title: 'Monitors', dept: 'Design', amount: 5697, url: 'https://example.com/1' },
    { id: 'PR-2', title: 'Servers', dept: 'R&D', amount: 39200, url: 'https://example.com/2' },
    { id: 'PR-3', title: 'Printer paper', dept: 'Ops', amount: 25, url: 'javascript:alert(1)' },
  ];

  it('draws one block per item and projects it to text with each item\'s fields', async () => {
    const { richAnswerText } = await import('../richAnswer');
    const source = '```cindy-ui\n' + [
      line(1, { version: 1, op: 'create', id: 'dept', kind: 'select', props: { label: 'Dept', default: '', options: [{ label: 'All', value: '' }, { label: 'Design', value: 'Design' }] } }),
      line(2, { op: 'create', id: 'list', kind: 'repeat', props: { items: { op: 'filter', args: [requests, 'dept', { ref: 'dept' }] } } }),
      line(3, { op: 'create', id: 'title', kind: 'text', parent: 'list', props: { text: { op: 'concat', args: [{ ref: 'item.id' }, ' ', { ref: 'item.title' }] } } }),
    ].join('') + '```';
    expect(richAnswerText(source)).toContain('PR-1 Monitors');
    expect(richAnswerText(source)).toContain('PR-3 Printer paper');
    const parsed = doc([{ op: 'create', id: 'list', kind: 'repeat', props: { items: requests, as: 'req' } }]);
    expect(parsed.issues).toBe(0);
  });

  it('filters, searches and sorts lists; an empty choice keeps everything', async () => {
    const { richEvaluate } = await import('../richAnswer');
    const ids = (v: unknown) => (v as { id: string }[]).map((r) => r.id);
    expect(ids(richEvaluate({ op: 'filter', args: [requests, 'dept', 'Design'] }, {}))).toEqual(['PR-1']);
    expect(ids(richEvaluate({ op: 'filter', args: [requests, 'dept', ''] }, {}))).toEqual(['PR-1', 'PR-2', 'PR-3']);
    expect(ids(richEvaluate({ op: 'search', args: [requests, 'SERV', 'title'] }, {}))).toEqual(['PR-2']);
    expect(ids(richEvaluate({ op: 'sort', args: [requests, 'amount', 'desc'] }, {}))).toEqual(['PR-2', 'PR-1', 'PR-3']);
    expect(richEvaluate({ op: 'filter', args: ['not a list', 'dept', 'x'] }, {})).toBeUndefined();
    expect(richEvaluate({ op: 'json', args: [[{ id: 'A1' }]] }, {})).toBe('[{"id":"A1"}]');
  });

  it('opens only web and mail links, from literals, data or table rows', async () => {
    const { richOpenTarget, richTableMarkdown } = await import('../richAnswer');
    const open = (v: unknown, values = {}) => richOpenTarget({ id: 'b', kind: 'button', props: { open: v }, children: [] }, values);
    expect(open('https://example.com/a')).toBe('https://example.com/a');
    expect(open({ ref: 'r.url' }, { r: requests[1] })).toBe('https://example.com/2');
    expect(open('javascript:alert(1)')).toBeUndefined();
    expect(open('file:///etc/passwd')).toBeUndefined();
    const table = { id: 't', kind: 'table' as const, props: { columns: [{ key: 'id', label: 'ID', link: 'url' }], rows: requests }, children: [] };
    const md = richTableMarkdown(table, {});
    expect(md).toContain('[PR-1](https://example.com/1)');
    expect(md).toContain('| PR-3 |');
  });

  it('reads media sources from data and keeps annotation marks within the image', async () => {
    const { richMediaSource, richMarks, richMarksValue, richNextMarkId } = await import('../richAnswer');
    const image = { id: 'i', kind: 'image' as const, props: { src: { ref: 'result.image' } }, children: [] };
    expect(richMediaSource(image, { result: { image: 'https://cdn.example.com/out.png' } })).toBe('https://cdn.example.com/out.png');
    expect(richMediaSource(image, {})).toBeNull();
    expect(richMediaSource({ ...image, props: { src: { ref: 'r' } } }, { r: 'javascript:alert(1)' })).toBeNull();
    const marks = richMarks([
      { id: 'A1', type: 'box', x: 0.1, y: 0.2, w: 0.3, h: 2 },
      { id: 'A2', type: 'laser', x: 0.5, y: 0.5 },
      { id: 'bad id', type: 'point', x: 0.5, y: 0.5 },
      { id: 'A3', type: 'brush', x: 0.1, y: 0.1, points: [[0.1, 0.1], [1.5, -1], ['x', 0]] },
    ]);
    expect(marks.map((m) => m.id)).toEqual(['A1', 'A3']);
    expect(marks[0].h).toBe(1);
    expect(marks[1].points).toEqual([[0.1, 0.1], [1, 0]]);
    expect(richNextMarkId(marks)).toBe('A2');
    // A straight drag sampled 60 times reaches the conversation as its two ends; a bend survives.
    const samples = Array.from({ length: 60 }, (_, i) => [0.1 + i * 0.01, 0.2 + i * 0.005] as [number, number]);
    const stroke = { id: 'A4', type: 'brush' as const, x: 0.1, y: 0.2, points: [...samples, [0.69, 0.9] as [number, number]] };
    expect((richMarksValue([stroke]) as { points: number[][] }[])[0].points).toEqual([[0.1, 0.2], [0.69, 0.495], [0.69, 0.9]]);
  });
});

// Unit: stat values showed bare digits ("¥1284500") on every client, and phones whose
// JS engine lacks full Intl return bare digits from toLocaleString as well.
it('groups digits in stat values even where toLocaleString does not', async () => {
  const { richLabel } = await import('../richAnswer');
  const stat = { id: 's', kind: 'stat' as const, props: { prefix: '¥', value: 1284500 }, children: [] };
  const year = { id: 'y', kind: 'text' as const, props: { value: 2026 }, children: [] };
  const original = Number.prototype.toLocaleString;
  Number.prototype.toLocaleString = function (this: number) { return String(this); };
  try {
    expect(richLabel(stat, {})).toBe('¥1,284,500');
    expect(richLabel({ ...stat, props: { value: -2500.75 } }, {})).toBe('-2,500.75');
  } finally {
    Number.prototype.toLocaleString = original;
  }
  expect(richLabel(year, {})).toBe('2026');
  expect(richLabel({ ...stat, props: { value: '68%' } }, {})).toBe('68%');
});

// Unit: the annotation canvas had a fixed height, leaving empty bands under wide photos
// on phones. Both clients size it from the image through this rule.
it('sizes the annotation canvas from the image at the available width', async () => {
  const { richStageHeight } = await import('../richAnswer');
  expect(richStageHeight({ w: 1200, h: 800 }, 342, 500)).toBe(228); // wide photo: no bands
  expect(richStageHeight({ w: 800, h: 2400 }, 342, 500)).toBe(500); // tall image: capped
  expect(richStageHeight({ w: 300, h: 60 }, 342, 500)).toBe(160);   // tiny strip: still usable
  expect(richStageHeight(null, 342, 500)).toBe(240);                // before the image loads
});

// Unit: responsive answers. Layout props read the live $width like a media query, a
// node can be hidden at some widths, and an answer cannot overwrite $width itself.
it('lays out answers from their live width and hides parts the answer chooses to', async () => {
  const { RichAnswerStream, richResolvedValues, richWithWidth, richLaidOut, richHidden, richAnswerText } = await import('../richAnswer');
  const narrow = { op: 'lt', args: [{ ref: '$width' }, 480] };
  const lines = [
    { id: 'kpis', kind: 'grid', props: { columns: { op: 'if', args: [narrow, 2, 4] }, style: { gap: { op: 'if', args: [narrow, 8, 16] } } } },
    { id: 'tabs', kind: 'tabs', props: { hidden: narrow } },
    { id: 'pick', kind: 'select', props: { hidden: { op: 'if', args: [narrow, false, true] }, options: [] } },
    { id: '$width', kind: 'input', props: { default: 1 } },
  ];
  const source = lines.map((n, i) => JSON.stringify({ seq: i + 1, ...(i ? {} : { version: 1 }), op: 'create', ...n })).join('\n') + '\n';
  const doc = new RichAnswerStream().update(source, true);
  expect(doc.nodes.has('$width')).toBe(false); // not a valid id
  const at = (width?: number) => {
    const values = richResolvedValues(doc, richWithWidth({}, width));
    const node = (id: string) => richLaidOut(doc.nodes.get(id)!, values);
    return { columns: node('kpis').props.columns, gap: (node('kpis').props.style as any).gap, tabs: richHidden(node('tabs')), pick: richHidden(node('pick')) };
  };
  expect(at(390)).toEqual({ columns: 2, gap: 8, tabs: true, pick: false });
  expect(at(820)).toEqual({ columns: 4, gap: 16, tabs: false, pick: true });
  expect(at(undefined)).toEqual({ columns: undefined, gap: undefined, tabs: false, pick: false }); // defaults apply
  // Copied text follows the wide layout, so it carries one version, not both.
  const text = richAnswerText('```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'wide', kind: 'text', props: { text: 'Wide', hidden: narrow } }) + '\n'
    + JSON.stringify({ seq: 2, op: 'create', id: 'slim', kind: 'text', props: { text: 'Slim', hidden: { op: 'if', args: [narrow, false, true] } } }) + '\n```');
  expect(text).toContain('Wide');
  expect(text).not.toContain('Slim');
});

// Review fixes (#13954). Each case failed before its fix:
// - nested lists multiplied without a total (4 × 100 items = 100 million copies);
// - a request near the argument limit could not be recorded, so `once` fired again;
// - an out-and-back stroke lost its far end;
// - a hidden child kept its column and width ratio.
describe('limits and layout found in review', () => {
  it('caps nested list copies along the whole chain, in copied text too', async () => {
    const { richAnswerText } = await import('../richAnswer');
    const hundred = Array.from({ length: 100 }, (_, i) => i);
    const lines = [
      { id: 'a', kind: 'repeat', props: { items: hundred, as: 'a' } },
      { id: 'b', kind: 'repeat', parent: 'a', props: { items: hundred, as: 'b' } },
      { id: 'c', kind: 'repeat', parent: 'b', props: { items: hundred, as: 'c' } },
      { id: 'd', kind: 'repeat', parent: 'c', props: { items: hundred, as: 'd' } },
      { id: 'leaf', kind: 'text', parent: 'd', props: { text: 'x' } },
    ];
    const source = '```cindy-ui\n' + lines.map((n, i) => JSON.stringify({ seq: i + 1, ...(i ? {} : { version: 1 }), op: 'create', ...n })).join('\n') + '\n```';
    const started = Date.now();
    const copies = (richAnswerText(source).match(/^x$/gm) ?? []).length;
    expect(copies).toBeGreaterThan(0);
    expect(copies).toBeLessThanOrEqual(1000);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('records a large accepted request so a once button stays done', async () => {
    const { RichCallController } = await import('../richAnswer');
    const memory = new RichInteractionMemory(), controller = new RichCallController(memory);
    const request = { plugin: 'p', tool: 'submit', args: { note: '"'.repeat(60_000) } }; // escapes twice when stored
    let calls = 0;
    const ok = async () => { calls += 1; return { ok: true as const, result: { id: 'R-1' } }; };
    await controller.call('big', { stateKey: 's', once: true }, request, ok);
    await controller.call('big', { stateKey: 's', once: true }, request, ok);
    expect(controller.state('big', request).status).toBe('done');
    expect(calls).toBe(1);
    expect(controller.state('big', { ...request, args: { note: 'other' } }).status).toBe('idle');
  });

  it('keeps the far end of an out-and-back stroke', async () => {
    const { richMarksValue } = await import('../richAnswer');
    const stroke = { id: 'A1', type: 'brush' as const, x: 0.1, y: 0.2, points: [[0.1, 0.2], [0.8, 0.2], [0.3, 0.2]] as [number, number][] };
    expect((richMarksValue([stroke]) as { points: number[][] }[])[0].points).toEqual([[0.1, 0.2], [0.8, 0.2], [0.3, 0.2]]);
  });

  it('lets hidden children give up their column and width ratio', async () => {
    const { richShownLayout } = await import('../richAnswer');
    const row = { id: 'r', kind: 'row' as const, children: ['wide', 'narrow', 'side'], props: { weights: [3, 2, 1] } };
    const shown = richShownLayout(row, (id) => id === 'narrow');
    expect(shown.children).toEqual(['wide', 'side']);
    expect(shown.props.weights).toEqual([3, 1]);
    expect(richShownLayout(row, () => false)).toBe(row);
    // Ratios given per column (fewer than children) are left alone.
    const grid = { ...row, children: ['a', 'b', 'c', 'd'], props: { weights: [1, 1] } };
    expect(richShownLayout(grid, (id) => id === 'b').props.weights).toEqual([1, 1]);
  });
});

// Prompt regression: trimming the resident prompt (#13954) removed button/send from
// basic kinds and left button/form at char ~7,600 of the on-demand guide, so sliced
// capability reads fell back to static markdown cards without clickable options.
describe('rich answer delivery guide', () => {
  it('keeps literal send buttons in the resident basic prompt and syntax first in the full guide', async () => {
    const { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT, RICH_ANSWER_GUIDE } = await import('../richAnswerGuide');
    for (const prompt of [ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT]) {
      expect(prompt).toContain('button: {label,send}');
      expect(prompt).toContain('rich-answers');
      expect(prompt).not.toContain(RICH_ANSWER_GUIDE);
      expect(prompt.length).toBeLessThan(4_000);
    }
    const buttonIndex = RICH_ANSWER_GUIDE.indexOf('- button/form:');
    const selectIndex = RICH_ANSWER_GUIDE.indexOf('select:');
    const deviceProseIndex = RICH_ANSWER_GUIDE.indexOf('Every answer must work across devices and modes.');
    expect(buttonIndex).toBeGreaterThanOrEqual(0);
    expect(buttonIndex).toBeLessThan(200);
    expect(selectIndex).toBeGreaterThan(buttonIndex);
    expect(selectIndex).toBeLessThan(2_000);
    expect(deviceProseIndex).toBeGreaterThan(selectIndex);
  });
});

/*
 * 测试价值（cindy-ui 外部 IM 降级可读性与围栏容错）
 * - 生产入口与可观察结果：splitRichAnswer / richAnswerText，即外部 IM 出站与复制降级链路。
 * - 依据：Telegram 等外部 IM 不支持 cindy-ui，需稳定降级标题、列表、链接、代码块与关键状态，
 *   且不能误伤普通代码块或外层围栏内引用的 cindy-ui 示例。
 * - 覆盖缺口：既有用例未覆盖 level 标题、空容器(details/tabs)、select 选项名、range 单位、
 *   空 repeat、未点击 call 占位、动态媒体与音视频链接、大小写/单行折叠围栏与缝隙空行清理。
 * - 最小失败输入：各场景最小 cindy-ui 围栏；tier：unit（纯内存）。
 */
describe('richAnswerText external IM degradation', () => {
  it('degrades headings, lists, links, code blocks, media and status components cleanly', async () => {
    const { richAnswerText } = await import('../richAnswer');
    const source = 'Before\n\n```Cindy-UI\n' + [
      line(1, { version: 1, op: 'create', id: 'h2', kind: 'heading', props: { text: 'Deployment Summary', level: 2 } }),
      line(2, { op: 'create', id: 'emptyHeading', kind: 'heading', props: { text: '' } }),
      line(3, { op: 'create', id: 'md', kind: 'markdown', props: { text: '- Item one\n- Item two\n\nSee [release notes](https://example.com/notes)' } }),
      line(4, { op: 'create', id: 'code', kind: 'code', props: { language: 'ts', text: 'const ok = true;' } }),
      line(5, { op: 'create', id: 'stat', kind: 'stat', props: { value: 99.5, suffix: '%' } }),
      line(6, { op: 'create', id: 'badge', kind: 'badge', props: { label: 'Status', text: 'Healthy' } }),
      line(7, { op: 'create', id: 'badgeLabelOnly', kind: 'badge', props: { label: 'Ready' } }),
      line(8, { op: 'create', id: 'env', kind: 'select', props: { label: 'Env', default: 'prod', options: [{ label: 'Production', value: 'prod' }] } }),
      line(9, { op: 'create', id: 'budget', kind: 'range', props: { label: 'Budget', default: 50, prefix: '$', suffix: 'k' } }),
      line(10, { op: 'create', id: 'note', kind: 'input', props: { label: 'Note', default: '' } }),
      line(11, { op: 'create', id: 'emptyDetails', kind: 'details', props: { label: 'More details' } }),
      line(12, { op: 'create', id: 'emptyTabs', kind: 'tabs', props: {} }),
      line(13, { op: 'create', id: 'emptyRepeat', kind: 'repeat', props: { items: [], empty: 'No warnings' } }),
      line(14, { op: 'create', id: 'openBtn', kind: 'button', props: { label: 'Open Dashboard', open: 'https://example.com/dash' } }),
      line(15, { op: 'create', id: 'clip', kind: 'video', props: { alt: 'Demo Clip', src: 'https://example.com/demo(1).mp4' } }),
      line(16, { op: 'create', id: 'callBtn', kind: 'button', props: { label: 'Run', call: { plugin: 'p', tool: 'run', result: 'res' } } }),
      line(17, { op: 'create', id: 'awaitedStat', kind: 'stat', props: { label: 'Ticket', value: { ref: 'res.id' } } }),
      line(18, { op: 'create', id: 'chart', kind: 'chart', props: { data: [{ label: 'CPU', value: 42 }] } }),
      line(19, { op: 'create', id: 'localClip', kind: 'video', props: { src: '/tmp/clip.mp4', caption: 'Local clip caption' } }),
      line(20, { op: 'create', id: 'managedAudio', kind: 'audio', props: { src: 'cindy-media://blobs/audio.mp3', alt: 'Office audio' } }),
    ].join('') + '```\n\nAfter';

    const out = richAnswerText(source);
    expect(out).toContain('Before\n\n## Deployment Summary');
    expect(out).toContain('- Item one\n- Item two');
    expect(out).toContain('[release notes](https://example.com/notes)');
    expect(out).toContain('```ts\nconst ok = true;\n```');
    expect(out).toContain('99.5%');
    expect(out).not.toContain(': 99.5%');
    expect(out).toContain('Status: Healthy');
    expect(out).toContain('Ready');
    expect(out).toContain('Env: Production');
    expect(out).toContain('Budget: $50k');
    expect(out).toContain('More details');
    expect(out).not.toContain('More details: false');
    expect(out).not.toContain('Note: ');
    expect(out).toContain('No warnings');
    expect(out).toContain('[Open Dashboard](https://example.com/dash)');
    expect(out).toContain('[Demo Clip](<https://example.com/demo(1).mp4>)');
    expect(out).toContain('\n\nLocal clip caption\n\nOffice audio\n\n');
    expect(out).not.toContain('/tmp/clip.mp4');
    expect(out).not.toContain('cindy-media://');
    expect(out).toContain('CPU: 42');
    expect(out).not.toContain('Ticket: —');
    expect(out).not.toContain('### \n');
    expect(out).not.toContain('cindy-ui');
    expect(out).not.toContain('"op"');
    expect(out.endsWith('\n\nAfter')).toBe(true);
    expect(out).not.toContain('\n\n\n');
  });

  it.each([
    [
      'boundary blank lines with CRLF without losing Markdown indentation or hard breaks',
      ' \t\r\n  前文  \r\n \t\r\n~~~cindy-ui {"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"组件"}}~~~\r\n\t\r\n    后文  \r\n \t',
      '  前文  \n\n组件\n\n    后文  ',
    ],
    [
      'collapsed single-line block',
      '```cindy-ui {"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"单行组件"}} ```',
      '单行组件',
    ],
    [
      'collapsed opening followed by closing line',
      '```cindy-ui {"version":1,"seq":1,"op":"create","id":"a","kind":"heading","props":{"text":"标题"}}\n```',
      '### 标题',
    ],
    [
      'quoted cindy-ui inside outer markdown fence stays untouched',
      '````markdown\n```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"x"}}\n```\n````',
      '````markdown\n```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"x"}}\n```\n````',
    ],
    [
      'ordinary json fence stays untouched',
      '```json\n{"version":1,"op":"create"}\n```',
      '```json\n{"version":1,"op":"create"}\n```',
    ],
  ])('handles %s', async (_label, input, expected) => {
    const { richAnswerText } = await import('../richAnswer');
    expect(richAnswerText(input)).toBe(expected);
  });
});
