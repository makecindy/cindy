import { youtubeVideo } from '../richAnswer';
import { describe, expect, it } from 'vitest';
import { RichAnswerStream, RichInteractionMemory, compactRichAnswer, hasDraftFrame, hasRichAnswer, parseDraftFrameAttrs, richAnswerText, splitRichAnswer, richDefaults, richEvaluate, richLabel, richResolvedValues, richChart, richCalculationUnavailable, richVisualStyle, richVector, richLinePlot, richMediaSource, type RichPalette, type RichValues } from '../richAnswer';
const line = (seq: number, op: Record<string, unknown>) => JSON.stringify({ seq, ...op }) + '\n';
describe('streaming answer documents', () => {
  it('counts physical lines and preserves safe identifiers without exposing rejected content', () => {
    const parser = new RichAnswerStream();
    const source = '\r\n' + line(1, { op: 'create', id: 'bad' }) + 'sensitive invalid JSON\n' +
      line(3, { op: 'create', id: 'unsafe id', kind: 'text' });
    const doc = parser.update(source);
    expect(doc.rejectedLines).toEqual([
      { line: 2, seq: 1, id: 'bad', reason: 'missing', field: 'kind' },
      { line: 3, reason: 'invalid', field: 'JSON' },
      { line: 4, seq: 3, reason: 'invalid', field: 'id' },
    ]);
    expect(doc.issues).toBe(4);
    expect(doc.rejectedCount).toBe(3);
    expect(parser.update(line(1, { op: 'create', id: 'good', kind: 'text' })).rejectedLines).toEqual([]);
  });
  it('bounds rejected-line details and keeps their total', () => {
    const doc = new RichAnswerStream().update('invalid\n'.repeat(30));
    expect(doc.rejectedLines).toHaveLength(20);
    expect(doc.rejectedCount).toBe(30);
  });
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
    expect(partial.rejectedLines).toHaveLength(1);
    expect(parser.update(heading + answer.slice(0, -8), true).issues).toBe(1);
    const recovered = parser.update(full, true);
    expect(recovered.roots).toEqual(['title', 'answer']);
    expect(recovered.nodes.get('answer')?.props.text).toBe('Complete findings');
    expect(recovered.issues).toBe(0);
    expect(recovered.rejectedLines).toEqual([]);
    expect(recovered.rejectedCount).toBe(0);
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
    const heading = (seq: number, id: string) => line(seq, { op: 'create', id, kind: 'heading', props: { text: id } });
    const malformed = '{"seq":3,"op":"create","id":"bad","kind":"markdown","props":{"text":"记了"注入"缺陷"}}\n';
    const doc = new RichAnswerStream().update(heading(1, 'a') + heading(2, 'b') + malformed + heading(4, 'c') + heading(5, 'd'));
    expect(doc.roots).toEqual(['a', 'b', 'c', 'd']);
    expect(doc.nodes.has('bad')).toBe(false);
    expect(doc.issues).toBe(2);
    const skipped = new RichAnswerStream().update(heading(1, 'a') + heading(3, 'c') + heading(4, 'd'));
    expect(skipped.roots).toEqual(['a', 'c', 'd']);
    expect(skipped.issues).toBe(1);
  });
});
it('restores persisted controls without overwriting input entered during a slow load', async () => {
  let release!: (value: string | null) => void;
  let persisted = JSON.stringify({ version: 1, entries: [['owner/device/message', { months: 2, enabled: true }]] });
  let firstRead = true;
  const memory = new RichInteractionMemory({
    read: () => {
      if (firstRead) {
        firstRead = false;
        return new Promise(resolve => { release = resolve; });
      }
      return Promise.resolve(persisted);
    },
    write: async value => { persisted = value; },
  });
  const loading = memory.load();
  memory.set('owner/device/message', { months: 9 });
  release(persisted);
  await loading;
  expect(memory.get('owner/device/message')).toEqual({ months: 9, enabled: true });
  await memory.flush();
  const restored = new RichInteractionMemory({ read: async () => persisted, write: async () => {} });
  await restored.load();
  expect(restored.get('owner/device/message')).toEqual({ months: 9, enabled: true });
});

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

it.each([
  ['HTTPS://Example.test/Media/Image.PNG?Token=Aa%2Bb#Preview', 'https://Example.test/Media/Image.PNG?Token=Aa%2Bb#Preview'],
  ['CINDY-MEDIA://blobs/AbC123.PNG?Token=Aa%2Bb#Preview', 'cindy-media://blobs/AbC123.PNG?Token=Aa%2Bb#Preview'],
])('normalizes only the allowed scheme in %s', (src, expected) => {
  expect(richMediaSource({ id: 'media', kind: 'image', props: { src }, children: [] })).toBe(expected);
});
it.each(['JaVaScRiPt:alert(1)', 'DaTa:text/html;base64,PHNjcmlwdD4='])('rejects unsafe media scheme %s', src => {
  expect(richMediaSource({ id: 'media', kind: 'image', props: { src }, children: [] })).toBeNull();
});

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
it("ignores model backgrounds and color values and keeps borders on the host border", () => {
  const card = new RichAnswerStream().update(
    line(1, { op: "create", id: "card", kind: "stack", props: { style: { backgroundColor: { light: "#14161b", dark: "#101216" }, color: { light: "#f5f6f8", dark: "#f5f6f8" }, borderColor: "#2a2e36", borderWidth: 3, padding: 20 } } }),
    true,
  ).nodes.get("card")!;
  expect(richVisualStyle(card, palette)).toEqual({ padding: 20, borderWidth: 1, borderStyle: "solid", borderColor: "B" });
  expect(richVisualStyle(card)).toEqual({ padding: 20, borderWidth: 1 });
});

it("ignores Object.prototype keys in style without throwing", () => {
  const rawSource =
    '{"version":1,"seq":1,"op":"create","id":"styled","kind":"text","props":{"text":"Safe","style":{"constructor":"x","toString":"y","valueOf":"z","hasOwnProperty":"w","prototype":"p","__proto__":{"polluted":true},"textAlign":"center","fontWeight":600,"padding":12}}}\n' +
    '{"seq":2,"op":"create","id":"topStyle","kind":"text","style":{"constructor":"x","toString":"y","__proto__":{"polluted":true},"flexDirection":"row"},"props":{"text":"Top"}}\n';
  const doc = new RichAnswerStream().update(rawSource, true);
  expect(doc.issues).toBe(0);
  const styledVisual = richVisualStyle(doc.nodes.get("styled")!, palette);
  expect(styledVisual).toEqual({ textAlign: "center", fontWeight: "600", padding: 12 });
  expect(Object.getPrototypeOf(styledVisual)).toBe(Object.prototype);
  expect(richVisualStyle(doc.nodes.get("topStyle")!, palette)).toEqual({ flexDirection: "row" });

  const directStyle = JSON.parse(
    '{"constructor":"x","toString":"y","valueOf":"z","hasOwnProperty":"w","__proto__":{"polluted":true},"borderStyle":"dashed"}',
  ) as Record<string, unknown>;
  const directVisual = richVisualStyle(
    { id: "direct", kind: "text", props: { style: directStyle }, children: [] },
    palette,
  );
  expect(directVisual).toEqual({ borderStyle: "dashed", borderWidth: 1, borderColor: "B" });
  expect(Object.getPrototypeOf(directVisual)).toBe(Object.prototype);
});

it("strips prototype-reserved keys from props.style during parsing and layout", async () => {
  const { richLaidOut } = await import("../richAnswer");
  const rawSource =
    '{"version":1,"seq":1,"op":"create","id":"styled","kind":"text","props":{"text":"Safe","style":{"constructor":"x","prototype":"p","__proto__":{"polluted":true},"padding":12}}}\n';
  const doc = new RichAnswerStream().update(rawSource, true);
  const parsedStyle = doc.nodes.get("styled")!.props.style as Record<string, unknown>;
  expect(Object.hasOwn(parsedStyle, "__proto__")).toBe(false);
  expect(Object.hasOwn(parsedStyle, "constructor")).toBe(false);
  expect(Object.hasOwn(parsedStyle, "prototype")).toBe(false);
  expect(parsedStyle).toEqual({ padding: 12 });

  const dynamicStyle = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"x","prototype":"p","padding":{"op":"add","args":[4,8]}}',
  ) as Record<string, unknown>;
  const laidOut = richLaidOut(
    { id: "dyn", kind: "stack", props: { style: dynamicStyle }, children: [] },
    {},
  );
  const laidOutStyle = laidOut.props.style as Record<string, unknown>;
  expect(Object.hasOwn(laidOutStyle, "__proto__")).toBe(false);
  expect(Object.hasOwn(laidOutStyle, "constructor")).toBe(false);
  expect(Object.hasOwn(laidOutStyle, "prototype")).toBe(false);
  expect(Object.getPrototypeOf(laidOutStyle)).toBe(Object.prototype);
  expect(richVisualStyle(laidOut, palette)).toEqual({ padding: 12 });
});

it("ignores non-primitive style and vector values without throwing", () => {
  const brokenPrimitive = { toString: "x" };
  const visual = richVisualStyle(
    {
      id: "obj",
      kind: "text",
      props: {
        style: {
          textAlign: brokenPrimitive,
          fontWeight: brokenPrimitive,
          padding: 8,
        },
      },
      children: [],
    },
    palette,
  );
  expect(visual).toEqual({ padding: 8 });

  const vector = richVector(
    {
      id: "vec",
      kind: "svg",
      props: {
        viewBox: brokenPrimitive,
        shapes: [
          {
            type: "text",
            x: 10,
            y: 20,
            text: brokenPrimitive,
            textAnchor: brokenPrimitive,
            fontWeight: brokenPrimitive,
            strokeLinecap: brokenPrimitive,
            strokeLinejoin: brokenPrimitive,
          },
        ],
      },
      children: [],
    },
    palette,
  );
  expect(vector).toEqual({
    viewBox: "0 0 640 360",
    shapes: [{ type: "text", props: { x: 10, y: 20 }, text: "" }],
  });
});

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

describe('plugin data, tables and call actions', () => {
  it('keeps partial number input as typed while sums still read it', async () => {
    const { richNumberInput } = await import('../richAnswer');
    expect(['1', '1.', '1.5', '-', '', '1.0'].map(richNumberInput)).toEqual([1, '1.', 1.5, '-', '', '1.0']);
    expect(richEvaluate({ op: 'mul', args: [richNumberInput('2.'), 3] }, {})).toBe(6);
  });
  const parse = (...ops: Record<string, unknown>[]) =>
    new RichAnswerStream().update(ops.map((op, i) => line(i + 1, op)).join(''), true);

  it.each(['状态', 'status'])('preserves Chinese table fields alongside %s in column order and text', async (status) => {
    const { richAnswerText, richTableColumns, richTableRows } = await import('../richAnswer');
    const rows = [{ [status]: '完成', 项目: '校对' }];
    const source = line(1, { version: 1, op: 'create', id: 'work', kind: 'table', props: {
      label: '清单', columns: [{ key: '项目', label: '事项' }, { key: status, label: '进度' }], rows,
    } });
    const doc = new RichAnswerStream().update(source, true);
    const table = doc.nodes.get('work')!;
    expect(richTableColumns(table).map(column => column.key)).toEqual(['项目', status]);
    expect(richTableRows(table, richResolvedValues(doc))).toEqual(rows);
    expect(richAnswerText('```cindy-ui\n' + source + '```')).toBe('清单\n\n| 事项 | 进度 |\n| --- | --- |\n| 校对 | 完成 |');
  });

  it('computes Chinese fields from edited rows without treating them as node IDs', async () => {
    const { richTableRows } = await import('../richAnswer');
    const doc = parse(
      { op: 'create', id: 'items', kind: 'table', props: { bind: 'rows', columns: [
        { key: '数量', input: 'number' },
        { key: '总价', value: { op: 'mul', args: [{ ref: 'row.数量' }, 5] } },
      ] } },
      { op: 'create', id: '数量', kind: 'text' },
    );
    expect(doc.rejectedLines).toMatchObject([{ field: 'id' }]);
    const table = doc.nodes.get('items')!;
    expect(richTableRows(table, richResolvedValues(doc))).toEqual([]);
    const edited = richResolvedValues(doc, { rows: [{ 数量: 3 }, {}] });
    expect(richTableRows(table, edited)).toEqual([{ 数量: 3, 总价: 15 }, {}]);
  });

  it('keeps table keys bounded and excludes unsafe names and paths even for computed fields', async () => {
    const { richTableColumns, richTableRows } = await import('../richAnswer');
    const longest = '列'.repeat(80);
    const keys = ['__proto__', 'prototype', 'constructor', '', '行.列', longest + '列', longest, '项目_id-1'];
    const columns = keys.map(key => ({ key, value: 1 }));
    const doc = parse({ op: 'create', id: 't', kind: 'table', props: { columns, rows: [{}] } });
    const table = doc.nodes.get('t')!;
    expect(richTableColumns(table).map(column => column.key)).toEqual([longest, '项目_id-1']);
    expect(richTableRows(table, {})).toEqual([{ [longest]: 1, '项目_id-1': 1 }]);
  });

  it.each(['Unit price', '金额(元)', '完成率%', 'Q1/Q2', 'カタカナ', '프로젝트', 'Größe', 'Имя', 'عمر', '😀'])('keeps the %s column and its values', async (key) => {
    const { richTableMarkdown } = await import('../richAnswer');
    const doc = parse({ op: 'create', id: 't', kind: 'table', props: {
      columns: [{ key }, { key: 'double', value: { op: 'mul', args: [{ ref: `row.${key}` }, 2] } }], rows: [{ [key]: 7 }],
    } });
    expect(richTableMarkdown(doc.nodes.get('t')!, richResolvedValues(doc))).toBe(`| ${key} | double |\n| --- | --- |\n| 7 | 14 |`);
    expect(doc).toMatchObject({ issues: 0, rejectedLines: [], rejectedCount: 0 });
  });

  it('totals edited columns whose names contain spaces and symbols', async () => {
    const doc = parse(
      { op: 'create', id: 'items', kind: 'table', props: { bind: 'rows', columns: [
        { key: 'Unit price', input: 'number' },
        { key: '金额(元)', value: { op: 'mul', args: [{ ref: 'row.Unit price' }, 3] } },
      ] } },
      { op: 'create', id: 'total', kind: 'stat', props: { value: { op: 'sum', args: [{ ref: 'rows' }, '金额(元)'] } } },
    );
    const values = richResolvedValues(doc, { rows: [{ 'Unit price': 2 }, { 'Unit price': 5 }] });
    expect(values.rows).toEqual([{ 'Unit price': 2, '金额(元)': 6 }, { 'Unit price': 5, '金额(元)': 15 }]);
    expect(values.total).toBe(21);
  });

  it('records omitted table columns without marking the answer as malformed', () => {
    const columns = [{ key: 'ok' }, { key: 'No.' }, { label: 'Missing key' }];
    const doc = parse(
      { op: 'create', id: 't', kind: 'table', props: { columns: [{ key: 'ok' }] } },
      { op: 'patch', id: 't', props: { label: 'Unchanged columns' } },
      { op: 'patch', id: 't', props: { columns } },
      { op: 'create', id: 'box', kind: 'stack', props: { children: [{ id: 'inner', kind: 'table', props: { columns } }] } },
      { op: 'create', id: 'other', kind: 'table', props: { columns } },
    );
    const omitted = { reason: 'invalid', field: 'columns[1].key, columns[2].key' };
    expect(doc.rejectedLines).toEqual([
      { line: 3, seq: 3, id: 't', ...omitted },
      { line: 4, seq: 4, id: 'inner', ...omitted },
      { line: 5, seq: 5, id: 'other', ...omitted },
    ]);
    expect(doc).toMatchObject({ issues: 0, rejectedCount: 3 });
  });

  it('exports only own cells and link targets from dynamic rows', async () => {
    const { richTableMarkdown } = await import('../richAnswer');
    const doc = parse({ op: 'create', id: 't', kind: 'table', props: {
      columns: [{ key: '项目', link: 'url' }], rows: { ref: 'items' },
    } });
    const inherited = { 项目: '隐藏', url: 'https://example.com' };
    const items = [Object.create(inherited), Object.assign(Object.create(inherited), { 项目: '校对' })];
    expect(richTableMarkdown(doc.nodes.get('t')!, { items })).toBe('| 项目 |\n| --- |\n|  |\n| 校对 |');
  });

  it('keeps backslashes and pipes in table headers and cells without shifting adjacent columns', async () => {
    const { richTableMarkdown } = await import('../richAnswer');
    const doc = parse({ op: 'create', id: 't', kind: 'table', props: {
      columns: [
        { key: 'first', label: '标题\\|列' },
        { key: 'path', label: '路径\\文件' },
        { key: 'last', label: '尾列' },
        { key: 'plain', label: '普通文本' },
      ],
      rows: [
        { first: 'A\\|B', path: 'folder\\item.txt', last: '右侧数据', plain: '普通' },
        { first: 'C\\\\|D', path: 'line\rbreak', last: 'E\r\nF\nG', plain: 'root\\\\\\\\leaf' },
      ],
    } });

    expect(richTableMarkdown(doc.nodes.get('t')!, {})).toBe(String.raw`| 标题\\\|列 | 路径\文件 | 尾列 | 普通文本 |
| --- | --- | --- | --- |
| A\\\|B | folder\item.txt | 右侧数据 | 普通 |
| C\\\\\|D | line break | E F G | root\\\\leaf |`);
  });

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
    const awaited = richAwaitedResults(doc, values);
    expect(richReadsAwaited(doc.nodes.get('id')!, awaited)).toBe(true);
    expect(richReadsAwaited(doc.nodes.get('id')!, richAwaitedResults(doc, { ...values, receipt: { id: 'PR-1' } }))).toBe(false);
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
    expect(controller.state('k', { ...request, args: { qty: 4 } }).status).toBe('idle');

    await controller.call('f', { stateKey: 's', result: 'other', once: true }, request, async () => ({ ok: false, message: 'Over budget' }));
    expect(controller.state('f', request)).toMatchObject({ status: 'failed', error: 'Over budget' });
    expect(memory.get('s').other).toBeUndefined();
    const huge = 'x'.repeat(70_000);
    let bigCalls = 0;
    const bigOk = async () => { bigCalls += 1; return { ok: true as const, result: { huge } }; };
    await controller.call('h', { stateKey: 's', result: 'big', once: true }, request, bigOk);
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

  it('prevents repeat once calls and stale overwrites across two instances sharing storage', async () => {
    const { RichCallController } = await import('../richAnswer');
    let saved: string | null = null;
    let writeCount = 0;
    const storage = {
      read: async () => saved,
      readSync: () => saved,
      write: async (v: string) => {
        writeCount += 1;
        saved = v;
      },
      writeSync: (v: string) => {
        writeCount += 1;
        saved = v;
      },
    };
    const memoryA = new RichInteractionMemory(storage);
    const memoryB = new RichInteractionMemory(storage);
    const controllerA = new RichCallController(memoryA);
    const controllerB = new RichCallController(memoryB);
    await memoryA.load();
    await memoryB.load();

    const request = { plugin: 'p', tool: 'submit_request', args: { qty: 3 } };
    let pluginCalls = 0;
    const caller = async () => {
      pluginCalls += 1;
      return { ok: true as const, result: { id: `PR-${pluginCalls}` } };
    };

    await controllerA.call('task:call:run', { stateKey: 'task', result: 'receipt', once: true }, request, caller);
    expect(pluginCalls).toBe(1);
    expect(controllerA.state('task:call:run', request).status).toBe('done');
    const writesAfterA = writeCount;

    await memoryB.flush();
    memoryB.flushSync();
    expect(writeCount).toBe(writesAfterA);

    await controllerB.call('task:call:run', { stateKey: 'task', result: 'receipt', once: true }, request, caller);
    expect(pluginCalls).toBe(1);
    expect(controllerB.state('task:call:run', request).status).toBe('done');
    expect(memoryB.get('task').receipt).toEqual({ id: 'PR-1' });

    const memoryC = new RichInteractionMemory(storage);
    await memoryC.load();
    memoryC.set('other-task', { note: 'from-c' });
    await memoryC.flush();

    const memoryD = new RichInteractionMemory(storage);
    await memoryD.load();
    memoryD.set('task', { note: 'same-entry-from-d' });
    memoryD.flushSync();

    const reopened = new RichInteractionMemory(storage);
    await reopened.load();
    const reopenedController = new RichCallController(reopened);
    expect(reopenedController.state('task:call:run', request).status).toBe('done');
    expect(reopened.get('task')).toEqual({ receipt: { id: 'PR-1' }, note: 'same-entry-from-d' });
    expect(reopened.get('other-task')).toEqual({ note: 'from-c' });
  });

  it('executes a once button only once when clicked twice on a single instance', async () => {
    const { RichCallController } = await import('../richAnswer');
    let saved: string | null = null;
    const storage = {
      read: async () => saved,
      write: async (v: string) => { saved = v; },
    };
    const memory = new RichInteractionMemory(storage);
    const controller = new RichCallController(memory);
    const request = { plugin: 'p', tool: 'submit_request', args: { qty: 1 } };
    let pluginCalls = 0;
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => { markCalled = resolve; });
    let release!: () => void;
    const caller = () => {
      pluginCalls += 1;
      markCalled();
      return new Promise<{ ok: true; result: { id: string } }>((resolve) => {
        release = () => resolve({ ok: true, result: { id: 'PR-1' } });
      });
    };

    const first = controller.call('single:call:run', { stateKey: 'single', once: true }, request, caller);
    await called;
    const second = controller.call('single:call:run', { stateKey: 'single', once: true }, request, caller);
    release();
    await Promise.all([first, second]);
    await controller.call('single:call:run', { stateKey: 'single', once: true }, request, caller);
    expect(pluginCalls).toBe(1);
    expect(controller.state('single:call:run', request).status).toBe('done');
  });

  it('bounds dirty patches alongside evicted entries when persistence fails', async () => {
    let saved: string | null = null;
    let shouldFail = true;
    let rejectInFlight: ((err: Error) => void) | undefined;
    let markInFlight!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => { markInFlight = resolve; });
    let holdNextWrite = false;
    const storage = {
      read: async () => saved,
      readSync: () => saved,
      write: async (value: string) => {
        if (holdNextWrite) {
          holdNextWrite = false;
          markInFlight();
          await new Promise<void>((_, reject) => { rejectInFlight = reject; });
        }
        if (shouldFail) throw new Error('quota exceeded');
        saved = value;
      },
      writeSync: (value: string) => {
        if (shouldFail) throw new Error('quota exceeded');
        saved = value;
      },
    };
    const memory = new RichInteractionMemory(storage);
    for (let i = 0; i < 280; i += 1) {
      memory.set(`entry-${i}`, { v: i });
      if (i === 100 || i === 279) await memory.flush();
    }
    memory.flushSync();
    const getDirty = () => (memory as unknown as { dirty: Map<string, RichValues> }).dirty;
    expect(getDirty().size).toBe(256);
    expect(getDirty().has('entry-0')).toBe(false);
    expect(getDirty().has('entry-23')).toBe(false);
    expect(getDirty().has('entry-24')).toBe(true);
    expect(getDirty().has('entry-279')).toBe(true);

    holdNextWrite = true;
    const failingFlush = memory.flush();
    await inFlightStarted;
    for (let i = 280; i < 300; i += 1) {
      memory.set(`entry-${i}`, { v: i });
    }
    rejectInFlight!(new Error('quota exceeded'));
    await failingFlush;
    expect(getDirty().size).toBe(256);
    expect(getDirty().has('entry-43')).toBe(false);
    expect(getDirty().has('entry-44')).toBe(true);
    expect(getDirty().has('entry-299')).toBe(true);

    shouldFail = false;
    await memory.flush();
    const restored = new RichInteractionMemory(storage);
    await restored.load();
    expect(restored.get('entry-43')).toEqual({});
    expect(restored.get('entry-44')).toEqual({ v: 44 });
    expect(restored.get('entry-299')).toEqual({ v: 299 });

    shouldFail = true;
    const largeMemory = new RichInteractionMemory(storage);
    const chunk = 'x'.repeat(50_000);
    for (let i = 0; i < 14; i += 1) {
      largeMemory.set(`big-${i}`, { payload: chunk });
    }
    await largeMemory.flush();
    const largeDirty = (largeMemory as unknown as { dirty: Map<string, RichValues> }).dirty;
    expect(JSON.stringify({ version: 1, entries: [...largeDirty] }).length).toBeLessThanOrEqual(524288);
    expect(largeDirty.has('big-0')).toBe(false);
    expect(largeDirty.has('big-13')).toBe(true);
  });

  it('waits for a superseding reload snapshot before resolving load so a persisted send receipt is not resent', async () => {
    const { RichCallController, RichSubmissionController } = await import('../richAnswer');
    let persisted = JSON.stringify({
      version: 1,
      entries: [['owner:msg:sent', { text: 'Plan: Park' }]],
    });
    const pendingReads: Array<(value: string | null) => void> = [];
    let deferredReads = 2;
    const storage = {
      read: () => {
        if (deferredReads > 0) {
          deferredReads -= 1;
          return new Promise<string | null>((resolve) => { pendingReads.push(resolve); });
        }
        return Promise.resolve(persisted);
      },
      write: async (value: string) => { persisted = value; },
    };
    const memory = new RichInteractionMemory(storage);
    const submissions = new RichSubmissionController(memory);
    const calls = new RichCallController(memory);
    let sentCount = 0;
    const send = async () => {
      sentCount += 1;
      return true;
    };

    const initialLoad = memory.load();
    const submitting = submissions.submit('owner:msg:sent', 'Plan: Park', send);
    const calling = calls.call(
      'owner:msg:call',
      { stateKey: 'owner:msg', once: true },
      { plugin: 'p', tool: 'run', args: {} },
      async () => ({ ok: true, result: { ok: true } }),
    );
    expect(pendingReads).toHaveLength(2);

    pendingReads[0](persisted);
    await Promise.resolve();
    await Promise.resolve();
    expect(sentCount).toBe(0);

    pendingReads[1](persisted);
    await Promise.all([initialLoad, submitting, calling]);
    expect(sentCount).toBe(0);
    expect(submissions.status('owner:msg:sent', 'Plan: Park')).toBe('sent');
  });

  it('clears a stale local call failure when an external success receipt is synced while keeping unrelated and retry failures', async () => {
    const { RichCallController } = await import('../richAnswer');
    let saved: string | null = null;
    const storage = {
      read: async () => saved,
      write: async (v: string) => { saved = v; },
    };
    const memoryA = new RichInteractionMemory(storage);
    const memoryB = new RichInteractionMemory(storage);
    const controllerA = new RichCallController(memoryA);
    const controllerB = new RichCallController(memoryB);
    await memoryA.load();
    await memoryB.load();

    const request = { plugin: 'p', tool: 'approve', args: { id: '1' } };
    await controllerB.call(
      'task:call:approve',
      { stateKey: 'task', result: 'receipt', once: true },
      request,
      async () => ({ ok: false, message: 'Temporary error' }),
    );
    expect(controllerB.state('task:call:approve', request)).toEqual({
      status: 'failed',
      error: 'Temporary error',
    });

    memoryA.set('other-task', { note: 'unrelated' });
    await memoryA.flush();
    await memoryB.reload();
    expect(controllerB.state('task:call:approve', request)).toEqual({
      status: 'failed',
      error: 'Temporary error',
    });

    await controllerA.call(
      'task:call:approve',
      { stateKey: 'task', result: 'receipt', once: true },
      request,
      async () => ({ ok: true, result: { id: 'APR-1' } }),
    );
    await memoryB.reload();
    expect(controllerB.state('task:call:approve', request)).toEqual({ status: 'done' });
    expect(memoryB.get('task').receipt).toEqual({ id: 'APR-1' });

    const repeatReq = { plugin: 'p', tool: 'refresh', args: { id: '2' } };
    await controllerB.call(
      'task:call:refresh',
      { stateKey: 'task', once: false },
      repeatReq,
      async () => ({ ok: true, result: { v: 1 } }),
    );
    expect(controllerB.state('task:call:refresh', repeatReq)).toEqual({ status: 'done' });
    await controllerB.call(
      'task:call:refresh',
      { stateKey: 'task', once: false },
      repeatReq,
      async () => ({ ok: false, message: 'Retry failed' }),
    );
    expect(controllerB.state('task:call:refresh', repeatReq)).toEqual({
      status: 'failed',
      error: 'Retry failed',
    });
    memoryA.set('other-task', { note: 'unrelated-2' });
    await memoryA.flush();
    await memoryB.reload();
    expect(controllerB.state('task:call:refresh', repeatReq)).toEqual({
      status: 'failed',
      error: 'Retry failed',
    });
  });

  it('preserves form input, send receipt and later plugin patches when flushSync interleaves with an async flush read', async () => {
    const { RichCallController, RichSubmissionController } = await import('../richAnswer');
    let persisted: string | null = null;
    const storage = {
      async read() {
        return persisted;
      },
      readSync() {
        return persisted;
      },
      writeSync(value: string) {
        persisted = value;
      },
      async write(value: string) {
        persisted = value;
      },
    };
    const memory = new RichInteractionMemory(storage);
    const submissions = new RichSubmissionController(memory);
    const calls = new RichCallController(memory);
    await memory.load();

    let resolveSend!: (accepted: boolean) => void;
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });
    let resolveCall!: (outcome: { ok: true; result: unknown }) => void;
    let markCallStarted!: () => void;
    const callStarted = new Promise<void>((resolve) => { markCallStarted = resolve; });

    const request = { plugin: 'p', tool: 'approve', args: { id: '9' } };
    const submitting = submissions.submit('task:sent:send', 'Confirm order', () => {
      markSendStarted();
      return new Promise<boolean>((resolve) => { resolveSend = resolve; });
    });
    const calling = calls.call(
      'task:call:run',
      { stateKey: 'task', result: 'receipt', once: true },
      request,
      () => {
        markCallStarted();
        return new Promise<{ ok: true; result: unknown }>((resolve) => { resolveCall = resolve; });
      },
    );
    await Promise.all([sendStarted, callStarted]);

    memory.set('task', { note: 'keep-me' });
    const autoFlush = memory.flush();
    resolveSend(true);
    resolveCall({ ok: true, result: { id: 'R-9' } });
    await Promise.all([autoFlush, submitting, calling]);

    expect(memory.get('task')).toEqual({ note: 'keep-me', receipt: { id: 'R-9' } });
    expect(submissions.status('task:sent:send', 'Confirm order')).toBe('sent');
    expect(calls.state('task:call:run', request).status).toBe('done');

    const reopened = new RichInteractionMemory(storage);
    await reopened.load();
    expect(reopened.get('task')).toEqual({ note: 'keep-me', receipt: { id: 'R-9' } });
    expect(new RichSubmissionController(reopened).status('task:sent:send', 'Confirm order')).toBe('sent');
    expect(new RichCallController(reopened).state('task:call:run', request).status).toBe('done');
  });

  it('bounds async flush retries when synchronous flushes keep intervening during read', async () => {
    let persisted: string | null = null;
    let readCount = 0;
    let memory!: RichInteractionMemory;
    const storage = {
      async read() {
        readCount += 1;
        const snapshot = persisted;
        await Promise.resolve();
        memory.set('sync-task', { step: readCount });
        memory.flushSync();
        memory.set('async-task', { step: readCount });
        return snapshot;
      },
      readSync() {
        return persisted;
      },
      writeSync(value: string) {
        persisted = value;
      },
      async write(value: string) {
        persisted = value;
      },
    };
    memory = new RichInteractionMemory(storage);
    memory.set('async-task', { step: 0 });
    await memory.flush();
    expect(readCount).toBeLessThanOrEqual(4);
    const reopened = new RichInteractionMemory({
      read: async () => persisted,
      write: async () => {},
    });
    await reopened.load();
    expect(reopened.get('sync-task')).toEqual({ step: readCount });
    expect(reopened.get('async-task')).toEqual({ step: readCount });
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
    const samples = Array.from({ length: 60 }, (_, i) => [0.1 + i * 0.01, 0.2 + i * 0.005] as [number, number]);
    const stroke = { id: 'A4', type: 'brush' as const, x: 0.1, y: 0.2, points: [...samples, [0.69, 0.9] as [number, number]] };
    expect((richMarksValue([stroke]) as { points: number[][] }[])[0].points).toEqual([[0.1, 0.2], [0.69, 0.495], [0.69, 0.9]]);
  });
});

it.sequential.each([
  ['.', ','],
  ['\u00a0', ','],
  ["'", '.'],
])('uses the five-digit separator %j for ungrouped four-digit stats', (group, decimal) => {
  const original = Number.prototype.toLocaleString;
  Number.prototype.toLocaleString = function (this: number) {
    return String(this).replace('.', decimal).replace(/^(\d{2})(\d{3})$/, `$1${group}$2`);
  };
  try {
    const stat = (value: number) => richLabel({ id: 's', kind: 'stat', props: { value }, children: [] }, {});
    expect(stat(1.234)).toBe(`1${decimal}234`);
    expect(stat(1234)).toBe(`1${group}234`);
    expect(stat(-1234.5678912)).toBe(`-1${group}234${decimal}567891`);
    expect(stat(999.9999996)).toBe(`1${group}000`);
    expect(stat(12345)).toBe(`12${group}345`);
  } finally {
    Number.prototype.toLocaleString = original;
  }
});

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

it('sizes the annotation canvas from the image at the available width', async () => {
  const { richStageHeight } = await import('../richAnswer');
  expect(richStageHeight({ w: 1200, h: 800 }, 342, 500)).toBe(228);
  expect(richStageHeight({ w: 800, h: 2400 }, 342, 500)).toBe(500);
  expect(richStageHeight({ w: 300, h: 60 }, 342, 500)).toBe(160);
  expect(richStageHeight(null, 342, 500)).toBe(240);
});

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
  expect(doc.nodes.has('$width')).toBe(false);
  const at = (width?: number) => {
    const values = richResolvedValues(doc, richWithWidth({}, width));
    const node = (id: string) => richLaidOut(doc.nodes.get(id)!, values);
    return { columns: node('kpis').props.columns, gap: (node('kpis').props.style as any).gap, tabs: richHidden(node('tabs')), pick: richHidden(node('pick')) };
  };
  expect(at(390)).toEqual({ columns: 2, gap: 8, tabs: true, pick: false });
  expect(at(820)).toEqual({ columns: 4, gap: 16, tabs: false, pick: true });
  expect(at(undefined)).toEqual({ columns: undefined, gap: undefined, tabs: false, pick: false });
  const text = richAnswerText('```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'wide', kind: 'text', props: { text: 'Wide', hidden: narrow } }) + '\n'
    + JSON.stringify({ seq: 2, op: 'create', id: 'slim', kind: 'text', props: { text: 'Slim', hidden: { op: 'if', args: [narrow, false, true] } } }) + '\n```');
  expect(text).toContain('Wide');
  expect(text).not.toContain('Slim');
});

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
    const request = { plugin: 'p', tool: 'submit', args: { note: '"'.repeat(60_000) } };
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
    const grid = { ...row, children: ['a', 'b', 'c', 'd'], props: { weights: [1, 1] } };
    expect(richShownLayout(grid, (id) => id === 'b').props.weights).toEqual([1, 1]);
  });
});

describe('rich answer delivery guide', () => {
  it('keeps literal send buttons in the resident basic prompt and syntax first in the full guide', async () => {
    const { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT, RICH_ANSWER_GUIDE } = await import('../richAnswerGuide');
    for (const [prompt, budget] of [[ANSWER_DELIVERY_PROMPT, 3353], [PI_ANSWER_DELIVERY_PROMPT, 3453], [RICH_ANSWER_GUIDE, 15449]] as const) {
      expect(new TextEncoder().encode(prompt).byteLength).toBeLessThan(budget);
      expect(prompt).toContain('last [客户端说明]');
      expect(prompt).toContain('progress updates and concise results');
      expect(prompt).toMatch(/plugin card or view already shows the status or data/i);
      expect(prompt).toMatch(/do not duplicate it in cindy-ui/i);
    }
    for (const prompt of [ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT]) {
      expect(prompt).toContain('button: {label,send}');
      expect(prompt).toContain('rich-answers');
      expect(prompt).toContain('wrap plain prose in text/markdown');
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

describe('multi-line JSON objects and unescaped string controls in RichAnswerStream', () => {
  it('parses pretty-printed multi-line JSON objects alongside single-line NDJSON without issues', async () => {
    const { richAnswerText, richSteps } = await import('../richAnswer');
    const source = [
      '{"version":1,"seq":1,"op":"create","id":"h1","kind":"heading","props":{"text":"会话时间线"}}',
      '{',
      '  "seq": 2,',
      '  "op": "create",',
      '  "id": "s1",',
      '  "kind": "steps",',
      '  "props": {"items": [{"label": "12-17 验证", "status": "done"}]}',
      '}',
      '{"seq":3,"op":"create","id":"t1","kind":"text","props":{"text":"后续结论"}}',
      '',
    ].join('\n');
    const doc = new RichAnswerStream().update(source, true);
    expect(doc.issues).toBe(0);
    expect(doc.rejectedCount).toBe(0);
    expect(doc.rejectedLines).toEqual([]);
    expect(doc.roots).toEqual(['h1', 's1', 't1']);
    expect(doc.nodes.get('h1')?.props.text).toBe('会话时间线');
    expect(richSteps(doc.nodes.get('s1')!, {})).toEqual([{ label: '12-17 验证', status: 'done', detail: '' }]);
    expect(doc.nodes.get('t1')?.props.text).toBe('后续结论');
    const text = richAnswerText('```cindy-ui\n' + source + '```');
    expect(text).toContain('### 会话时间线');
    expect(text).toContain('12-17 验证');
    expect(text).toContain('后续结论');
  });

  it('streams pretty-printed multi-line JSON char-by-char without premature errors and keeps physical line numbers', () => {
    const heading = line(1, { version: 1, op: 'create', id: 'h1', kind: 'heading', props: { text: '进度' } });
    const pretty = JSON.stringify({
      seq: 2,
      op: 'create',
      id: 's1',
      kind: 'steps',
      props: { items: [{ label: 'Step A', status: 'done' }] },
    }, null, 2) + '\n';
    const invalidAfter = line(3, { op: 'create', id: 'bad id', kind: 'text' });
    const full = heading + pretty;
    const parser = new RichAnswerStream();
    for (let length = 0; length <= full.length; length++) {
      const doc = parser.update(full.slice(0, length), false);
      expect(doc.issues).toBe(0);
      expect(doc.rejectedLines).toEqual([]);
      expect(doc.nodes.has('h1')).toBe(length >= heading.length);
      expect(doc.nodes.has('s1')).toBe(length === full.length);
    }
    const withBad = parser.update(full + invalidAfter, true);
    const expectedLine = heading.split('\n').length + pretty.split('\n').length - 1;
    expect(withBad.rejectedLines).toEqual([{ line: expectedLine, seq: 3, reason: 'invalid', field: 'id' }]);
    expect(withBad.issues).toBe(1);
  });

  it.each([false, true])('handles pretty-printed JSON without trailing newline and recovers premature finalization (newline=%s)', (newline) => {
    const heading = line(1, { version: 1, op: 'create', id: 'h1', kind: 'heading', props: { text: '标题' } });
    const pretty = JSON.stringify({
      seq: 2,
      op: 'create',
      id: 'body',
      kind: 'markdown',
      props: { text: '正文内容' },
    }, null, 2);
    const full = heading + pretty + (newline ? '\n' : '');
    const cut = heading.length + pretty.indexOf('"id"');
    const parser = new RichAnswerStream();
    const partial = parser.update(full.slice(0, cut), true);
    expect(partial.roots).toEqual(['h1']);
    expect(partial.issues).toBeGreaterThan(0);
    expect(parser.update(full.slice(0, cut), true).issues).toBe(partial.issues);
    const recovered = parser.update(full, true);
    expect(recovered.roots).toEqual(['h1', 'body']);
    expect(recovered.nodes.get('body')?.props.text).toBe('正文内容');
    expect(recovered.issues).toBe(0);
    expect(recovered.rejectedCount).toBe(0);
    expect(recovered.rejectedLines).toEqual([]);
  });

  it('parses multi-line JSON with blank lines, CRLF, and reports semantic rejections on the opening physical line', () => {
    const source = [
      '{\r',
      '  "seq": 1,\r',
      '\r',
      '  "op": "create",\r',
      '  "id": "bad"\r',
      '}\r',
      line(2, { op: 'create', id: 'ok', kind: 'text', props: { text: 'Survived' } }).trimEnd() + '\r',
      'bad json\r',
      '',
    ].join('\n');
    const doc = new RichAnswerStream().update(source, true);
    expect(doc.roots).toEqual(['ok']);
    expect(doc.nodes.get('ok')?.props.text).toBe('Survived');
    expect(doc.rejectedLines).toEqual([
      { line: 1, seq: 1, id: 'bad', reason: 'missing', field: 'kind' },
      { line: 8, reason: 'invalid', field: 'JSON' },
    ]);
    expect(doc.rejectedCount).toBe(2);
  });

  it('escapes unescaped literal newlines and tabs inside JSON string literals across lines and at EOF', () => {
    const source = [
      '{"version":1,"seq":1,"op":"create","id":"c1","kind":"code","props":{"language":"c","text":"int main() {\r',
      '\tprintf(\\"ok\\");\r',
      '  return 0;\r',
      '}"}}',
      '{"seq":2,"op":"create","id":"c2","kind":"code","props":{"text":"a\tb"}}',
    ].join('\n');
    const doc = new RichAnswerStream().update(source, true);
    expect(doc.issues).toBe(0);
    expect(doc.rejectedCount).toBe(0);
    expect(doc.nodes.get('c1')?.props.text).toBe('int main() {\n\tprintf("ok");\n  return 0;\n}');
    expect(doc.nodes.get('c2')?.props.text).toBe('a\tb');
  });

  it('rolls back truncated or unclosed brace lines without swallowing subsequent valid operations', () => {
    const cases = [
      ['{"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"first"}}', '{"seq":2', '{"seq":3,"op":"create","id":"b","kind":"text","props":{"text":"second"}}'],
      ['{"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"first"}}', '{"seq":2,"props":{"text":"unterminated', '{"seq":3,"op":"create","id":"b","kind":"text","props":{"text":"second"}}'],
      ['{"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"first"}}', '{"seq":2,"props":', '{"seq":3,"op":"create","id":"b","kind":"text","props":{"text":"second"}}'],
      ['{"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"first"}}', '{"seq":2} trailing', '{"seq":3,"op":"create","id":"b","kind":"text","props":{"text":"second"}}'],
    ];
    for (const lines of cases) {
      const doc = new RichAnswerStream().update(lines.join('\n') + '\n', true);
      expect(doc.roots).toEqual(['a', 'b']);
      expect(doc.nodes.get('b')?.props.text).toBe('second');
      expect(doc.rejectedLines).toEqual([{ line: 2, reason: 'invalid', field: 'JSON' }]);
      expect(doc.rejectedCount).toBe(1);
    }
  });

  it('preserves a finalized multi-line tail and applies a later appended operation exactly once', () => {
    const first = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'body', kind: 'text', props: { text: 'one' } }, null, 2);
    const second = JSON.stringify({ seq: 2, op: 'append', id: 'body', text: ' two' }, null, 2);
    const parser = new RichAnswerStream();
    expect(parser.update(first, true).nodes.get('body')?.props.text).toBe('one');
    const next = parser.update(first + '\n' + second, true);
    expect(next.nodes.get('body')?.props.text).toBe('one two');
    expect(next.issues).toBe(0);
    expect(parser.update(first + '\n' + second, true).nodes.get('body')?.props.text).toBe('one two');
  });

  it('handles nested literals, escapes, and rejects over-deep unclosed input without losing later operations', () => {
    const complex = [
      '{',
      '  "version": 1,',
      '  "seq": 1,',
      '  "op": "create",',
      '  "id": "chart1",',
      '  "kind": "chart",',
      '  "props": {',
      '    "label": "C:\\\\path\\\\\\u4e2d",',
      '    "includeZero": true,',
      '    "showGrid": false,',
      '    "empty": null,',
      '    "data": [',
      '      {"label": "A", "value": -1.25e+1},',
      '      {"label": "B", "value": 0}',
      '    ]',
      '  }',
      '}',
      '{"a":'.repeat(70),
      '{"seq":2,"op":"create","id":"after","kind":"text","props":{"text":"still here"}}',
      '',
    ].join('\n');
    const doc = new RichAnswerStream().update(complex, true);
    expect(doc.roots).toEqual(['chart1', 'after']);
    expect(doc.nodes.get('chart1')?.props.label).toBe('C:\\path\\中');
    expect(doc.nodes.get('after')?.props.text).toBe('still here');
    expect(doc.rejectedLines).toEqual([{ line: 18, reason: 'invalid', field: 'JSON' }]);
    expect(doc.rejectedCount).toBe(1);
  });
});

describe('draft frame blocks (cindy-draft)', () => {
  it('streams unclosed single-paragraph growth progressively before newline or closing fence and preserves blank lines when closed', () => {
    const prefix = '前言说明。\n\n```cindy-draft title="模拟稿" width=narrow align=justify\n';
    const chunk1 = prefix + '第一段前半句';
    const chunk2 = chunk1 + '，不换行继续增长';
    const chunk3 = chunk2 + '，直到写完第一段。';
    const full = chunk3 + '\n\n第二段正文，保留段间空行。\n```\n\n后记说明。';

    const p1 = splitRichAnswer(chunk1);
    expect(p1).toHaveLength(2);
    expect(p1[0]).toMatchObject({ kind: 'markdown', source: '前言说明。\n\n', complete: true });
    expect(p1[1]).toMatchObject({
      kind: 'draft',
      source: '第一段前半句',
      complete: false,
      draft: { title: '模拟稿', width: '52ch', align: 'justify' },
    });

    const p2 = splitRichAnswer(chunk2);
    expect(p2[1]).toMatchObject({ kind: 'draft', source: '第一段前半句，不换行继续增长', complete: false });

    const p3 = splitRichAnswer(chunk3);
    expect(p3[1]).toMatchObject({ kind: 'draft', source: '第一段前半句，不换行继续增长，直到写完第一段。', complete: false });

    const finalParts = splitRichAnswer(full);
    expect(finalParts).toHaveLength(3);
    expect(finalParts[0]).toMatchObject({ kind: 'markdown', source: '前言说明。\n\n', complete: true });
    expect(finalParts[1]).toMatchObject({
      kind: 'draft',
      source: '第一段前半句，不换行继续增长，直到写完第一段。\n\n第二段正文，保留段间空行。',
      complete: true,
      draft: { title: '模拟稿', width: '52ch', align: 'justify' },
    });
    expect(finalParts[1]?.bodyStart).toBe(prefix.length);
    expect(finalParts[2]).toMatchObject({ kind: 'markdown', source: '\n后记说明。', complete: false });

    expect(hasDraftFrame(full)).toBe(true);
    expect(hasRichAnswer(full)).toBe(false);
  });

  it('parses key=value and JSON header attributes safely and ignores unsafe CSS values', () => {
    expect(parseDraftFrameAttrs('title="关于 \\"Q4\\" 计划" width=medium align=center')).toEqual({
      title: '关于 "Q4" 计划',
      width: '68ch',
      align: 'center',
    });
    expect(parseDraftFrameAttrs("title='周报' width=60ch align=right")).toEqual({
      title: '周报',
      width: '60ch',
      align: 'right',
    });
    expect(parseDraftFrameAttrs('{"title":"正式函件","width":"640px","align":"justify"}')).toEqual({
      title: '正式函件',
      width: '640px',
      align: 'justify',
    });
    expect(parseDraftFrameAttrs('width=5ch align=LEFT')).toEqual({ width: '20ch', align: 'left' });
    expect(parseDraftFrameAttrs('width=9999px')).toEqual({ width: '1200px' });
    expect(parseDraftFrameAttrs('width=wide')).toEqual({ width: '82ch' });
    expect(parseDraftFrameAttrs('width=calc(100vw) align=invalid title=""')).toEqual({});
    expect(parseDraftFrameAttrs('width="url(https://evil.test)" align="start; color:red"')).toEqual({});
  });

  it('leaves ordinary code fences and quoted cindy-draft blocks untouched and supports 4-backtick outer draft fences', () => {
    const ordinary = '```ts\nconst x = 1;\n```\n\n```cindy-draft-example\nnot a draft\n```';
    expect(hasDraftFrame(ordinary)).toBe(false);
    expect(splitRichAnswer(ordinary)).toEqual([{ kind: 'markdown', key: 0, source: ordinary, complete: false }]);

    const quoted = '````markdown\n```cindy-draft title="x"\nhello\n```\n````';
    expect(hasDraftFrame(quoted)).toBe(false);
    expect(splitRichAnswer(quoted).every((part) => part.kind === 'markdown')).toBe(true);

    const nestedCode = '````cindy-draft title="含代码片段"\n正文\n\n```ts\nconst ok = true;\n```\n````';
    const parts = splitRichAnswer(nestedCode);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      kind: 'draft',
      complete: true,
      draft: { title: '含代码片段' },
      source: '正文\n\n```ts\nconst ok = true;\n```',
    });
  });

  it('projects draft body cleanly in richAnswerText and preserves draft fence verbatim in compactRichAnswer', () => {
    const draftOnly = '前言\n\n```cindy-draft title="标题" width=narrow\n第一段\n\n第二段\n```\n\n后记';
    expect(richAnswerText(draftOnly)).toBe('前言\n\n第一段\n\n第二段\n\n后记');

    const mixed = draftOnly + '\n\n```cindy-ui\n' + line(1, { op: 'create', id: 'a', kind: 'text', props: { text: '组件' } }) + '```\n';
    expect(compactRichAnswer(mixed)).toContain('```cindy-draft title="标题" width=narrow\n第一段\n\n第二段\n```');
  });

  it('ignores inline backtick code spans mentioning cindy-draft at line start without swallowing following blocks', () => {
    const inlineOnly = '```cindy-draft title="x"``` is the draft syntax.\n\nNext paragraph.';
    expect(hasDraftFrame(inlineOnly)).toBe(false);
    expect(splitRichAnswer(inlineOnly)).toEqual([
      { kind: 'markdown', key: 0, source: inlineOnly, complete: false },
    ]);

    const followedByReal = `${inlineOnly}\n\n\`\`\`cindy-draft title="Real"\nActual body\n\`\`\``;
    const parts = splitRichAnswer(followedByReal);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ kind: 'markdown', source: `${inlineOnly}\n\n`, complete: true });
    expect(parts[1]).toMatchObject({
      kind: 'draft',
      source: 'Actual body',
      complete: true,
      draft: { title: 'Real' },
    });
  });
});
