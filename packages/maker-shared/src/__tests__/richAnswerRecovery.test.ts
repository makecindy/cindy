import { describe, expect, it } from 'vitest';
import {
  RichAnswerStream, compactRichAnswer, recoverRichAnswerParts, recoverRichAnswerText,
  richAnswerMediaSources, richAnswerText, splitRichAnswer,
} from '../richAnswer';

const line = (seq: number, op: Record<string, unknown>) => JSON.stringify({ seq, ...op });
const block = (...lines: string[]) => '~~~cindy-ui\n' + lines.join('\n') + '\n~~~';
const document = (...parts: string[]) => parts.join('\n\n');
const create = (id: string, kind: string, props = {}, parent?: string) => ({ op: 'create', id, kind, props, parent });
const append = (id: string, text: string) => ({ op: 'append', id, text });
const rich = (text: string) => recoverRichAnswerParts(text, true).filter(part => part.kind === 'rich');
const fallback = (text: string) => recoverRichAnswerParts(text, true).filter(part => part.kind === 'fallback');
const rawBody = (source: string) => splitRichAnswer(source).filter(part => part.kind === 'rich').at(-1)?.source;

describe('finished rich answer display recovery', () => {
  it('restores 17 text fragments, four child cards and one outlying sequence in a 23-block synthetic answer', () => {
    const paragraphs = Array.from({ length: 18 }, (_, index) =>
      ('公开测试 段落' + index.toString().padStart(2, '0') + '。').padEnd(index < 11 ? 175 : 174, '样'));
    const anchor = block(
      line(1, { ...create('report', 'stack'), version: 1 }),
      line(2, create('body', 'markdown', { text: paragraphs[0] }, 'report')),
    );
    const source = document(anchor,
      ...paragraphs.slice(1, 9).map((text, index) => block(line(index + 3, append('body', text)))),
      block(JSON.stringify(append('body', '。尾。'))),
      ...paragraphs.slice(9).map((text, index) => block(line(index + 12, append('body', text)))),
      ...[1, 2, 3, 4].map(index => block(line(index + 20, create('card-' + index, 'stat', { label: '样例 ' + index, value: index }, 'report')))));
    const parts = splitRichAnswer(source).filter(part => part.kind === 'rich');
    expect(parts).toHaveLength(23);
    expect(parts.slice(1).map(part => new RichAnswerStream().update(part.source, true).rejectedCount)).toEqual(Array(22).fill(1));
    const shown = rich(source);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ key: parts[0]!.key, bodyStart: parts[0]!.bodyStart, recovered: true });
    const result = new RichAnswerStream().update(shown[0]!.source, true);
    expect(result.issues).toBe(0);
    expect(result.nodes.get('report')?.children).toEqual(['body', 'card-1', 'card-2', 'card-3', 'card-4']);
    expect(result.nodes.get('body')?.props.text).toBe(paragraphs.slice(0, 9).join('') + '。尾。' + paragraphs.slice(9).join(''));
    expect(result.nodes.get('body')?.props.text).toHaveLength(3146);
    expect(fallback(source)).toEqual([]);
    expect(recoverRichAnswerText(source)).toContain(paragraphs[9]!);
    expect(richAnswerText(source)).not.toContain(paragraphs[9]!);
  });

  it('does not merge separately valid documents or cross Markdown, incomplete fences or a separate message', () => {
    const left = block(line(1, create('same', 'text', { text: 'left' })));
    const independent = block(line(1, create('same', 'text', { text: 'right' })));
    const continuation = block(line(2, append('same', 'carry')));
    expect(rich(document(left, independent))).toEqual(splitRichAnswer(document(left, independent)).filter(part => part.kind === 'rich'));
    expect(rich(document(left, 'Ordinary Markdown', continuation))).toHaveLength(1);
    expect(fallback(document(left, 'Ordinary Markdown', continuation)).map(part => part.source)).toEqual([rawBody(continuation)]);
    expect(rich(document(left, continuation.slice(0, -3)))).toHaveLength(1);
    expect(fallback(document(left, continuation.slice(0, -3))).map(part => part.source)).toEqual([rawBody(continuation)]);
    expect(rich(continuation)).toHaveLength(0);
    expect(fallback(continuation).map(part => part.source)).toEqual([rawBody(continuation)]);
    expect(recoverRichAnswerParts(document(left, continuation), false)).toEqual(splitRichAnswer(document(left, continuation)));
  });

  it('leaves orthogonal valid nodes and replays unchanged; shows only the unread rejected text', () => {
    const source = document(block(line(1, create('kept', 'text', { text: 'First' })), line(2, append('missing', 'Missing body')),
      line(3, create('last', 'text', { text: 'Last' }))));
    expect(rich(source)[0]?.source).toContain('Last');
    const rejectedLine = line(2, append('missing', 'Missing body')) + '\n';
    expect(fallback(source).map(part => part.source)).toEqual([rejectedLine]);
    expect(recoverRichAnswerText(source)).toBe('First\n\nLast\n\n' + rejectedLine);
    const anchor = block(line(1, create('body', 'text', { text: 'base' })), line(2, append('body', ' mark')));
    const replay = document(anchor, block(line(2, append('body', ' mark'))));
    expect(fallback(replay).map(part => part.source)).toEqual([rawBody(replay)]);
    expect(new RichAnswerStream().update(rich(replay)[0]!.source, true).nodes.get('body')?.props.text).toBe('base mark');
  });

  it('does not invent relationships or enable actions, remote media, links or malformed ordering', () => {
    const anchor = block(line(1, create('report', 'stack')), line(2, create('body', 'markdown', { text: 'Text' }, 'report')));
    const incorrect = document(anchor, block(line(3, create('x', 'text', { text: 'orphan' }, 'unknown'))));
    expect(fallback(incorrect).map(part => part.source)).toEqual([rawBody(incorrect)]);
    const mixedRoots = document(anchor, block(line(3, append('body', 'branch')), line(4, create('other', 'text', { text: 'independent' }))));
    expect(fallback(mixedRoots).map(part => part.source)).toEqual([line(3, append('body', 'branch')) + '\n']);
    const denied = document(anchor, block(line(3, create('hidden', 'button', { label: 'Show label', send: 'not shown' }, 'report'))));
    expect(fallback(denied).map(part => part.source)).toEqual([rawBody(denied)]);
    const media = document(anchor, block(line(3, create('media', 'image', { alt: 'Image label', src: 'https://example.invalid/synthetic' }, 'report'))));
    expect(fallback(media).map(part => part.source)).toEqual([rawBody(media)]);
    expect(recoverRichAnswerText(media)).toContain(rawBody(media)!);
    expect(richAnswerMediaSources(media).size).toBe(0);
    const ordered = document(anchor, block(line(3, append('body', '123')), line(2, append('body', 'abc'))));
    expect(fallback(ordered).map(part => part.source)).toEqual([rawBody(ordered)]);
    const recoveredLiteral = document(anchor, block(line(3, append('body', '\n[Shown literally](https://example.invalid)'))));
    const literal = new RichAnswerStream().update(rich(recoveredLiteral)[0]!.source, true).nodes.get('body');
    expect(literal?.kind).toBe('text');
    expect(literal?.props.text).toContain('[Shown literally]');
    expect(compactRichAnswer(recoveredLiteral)).not.toEqual(rich(recoveredLiteral)[0]!.source);
  });

  it('preserves exact Markdown and separate healthy scopes while refusing to bridge past a failed block', () => {
    const begin = block(line(1, create('body', 'text', { text: 'First' })));
    const endBroken = block(line(2, append('unknown', 'Unbound')));
    const notAcross = block(line(3, append('body', 'Not elsewhere')));
    const between = '  Keep *Markdown* before the next report.\n\n  Second Markdown line.';
    const newDoc = block(line(1, create('body', 'text', { text: 'Fresh' })));
    const bound = block(line(2, append('body', ' applies')));
    const source = document(begin, endBroken, notAcross, between, newDoc, bound);
    const parts = recoverRichAnswerParts(source, true).filter(part => part.source.trim());
    expect(parts.map(part => part.kind)).toEqual(['rich', 'fallback', 'fallback', 'markdown', 'rich']);
    expect(parts[0]?.source).toContain('First');
    expect(parts[3]?.source).toContain(between);
    const latest = new RichAnswerStream().update(parts[4]!.source, true);
    expect(latest.nodes.get('body')?.props.text).toBe('Fresh applies');
    expect(recoverRichAnswerText(source)).toContain(rawBody(notAcross)! + '\n\n  Keep *Markdown*');
  });


  it.each([1, 3, 99])('does not renumber an explicit reset, gap or invalid continuity (%i)', brokenSeq => {
    const first = block(line(1, create('body', 'text', { text: 'Seed' })));
    const second = block(line(brokenSeq, append('body', ' uncertain')));
    const source = document(first, second);
    expect(rich(source)).toHaveLength(1);
    expect(new RichAnswerStream().update(rich(source)[0]!.source, true).nodes.get('body')?.props.text).toBe('Seed');
    expect(fallback(source).map(part => part.source)).toEqual([rawBody(second)]);
  });

  it('does not invent an absent ordinal without the next adjacent and exact identifying continuation', () => {
    const before = block(line(1, create('body', 'text', { text: 'First' })));
    const missing = block(JSON.stringify(append('body', ' Unknown')));
    const surround = [
      [before, missing],
      [before, missing, 'Unrelated paragraph', block(line(3, append('body', ' Else')))],
      [before, missing, block(line(4, append('body', ' Skips')))],
      [before, missing, block(line(3, append('different', ' Other document')))],
    ];
    for (const sequence of surround) {
      const input = document(...sequence);
      expect(rich(input)).toHaveLength(1);
      expect(fallback(input)[0]?.source).toBe(rawBody(missing));
    }
  });

  it('preserves malformed payload bytes exactly, including CRLF and unclosed document text', () => {
    const raw = '{"op": "append", "id":"body", "text": "Visible but incomplete \r\n   still raw';
    const source = '~~~cindy-ui\r\n' + raw;
    expect(fallback(source)[0]?.source).toBe(raw);
    expect(recoverRichAnswerText(source)).toBe(raw);
    const mixed = '~~~cindy-ui\r\n' + line(1, create('first', 'text', { text: 'First' })) + '\r\n'
      + '{"seq": 2, "text": "Broken\r\n' + line(3, create('last', 'text', { text: 'Last' })) + '\r\n~~~';
    expect(fallback(mixed)[0]?.source).toBe('{"seq": 2, "text": "Broken\r\n');
    expect(recoverRichAnswerText(mixed)).toBe('First\n\nLast\n\n{"seq": 2, "text": "Broken\r\n');
  });

  it('uses read-only data tables and renders linked or interactive columns only as literal fallback text', () => {
    const anchor = block(line(1, create('report', 'stack')));
    const good = block(line(2, create('table1', 'table', {
      label: 'Numbers', columns: [{ key: 'count', label: 'Count' }], rows: [{ count: 42 }],
    }, 'report')));
    const bad = block(line(3, create('table2', 'table', {
      label: 'External column', columns: [{ key: 'label', label: 'Label', link: 'path' }],
      rows: [{ label: 'Read me' }],
    }, 'report')));
    const source = document(anchor, good, bad);
    const result = new RichAnswerStream().update(rich(source)[0]!.source, true);
    expect(result.nodes.get('table1')?.kind).toBe('table');
    expect(result.nodes.get('table2')).toBeUndefined();
    expect(fallback(source).map(part => part.source)).toEqual([rawBody(bad)]);
  });

  it('leaves surrounding Markdown intact if a fenced body exceeds the stream limit', () => {
    const source = document('Start', block(' '.repeat(2_000_001)), 'Finish');
    const parts = recoverRichAnswerParts(source, true);
    expect(parts[0]?.source).toContain('Start');
    expect(parts.at(-1)?.source).toContain('Finish');
    expect(fallback(source)[0]?.source).toBe(rawBody(source));
  });

  it('does not put appended text beyond the create props limit into a single display property', () => {
    const start = '甲'.repeat(40_000);
    const end = '乙'.repeat(35_000);
    const anchor = block(line(1, create('body', 'markdown', { text: start })));
    const source = document(anchor, block(line(2, append('body', end))));
    const parts = rich(source);
    expect(parts).toHaveLength(1);
    const parsed = new RichAnswerStream().update(parts[0]!.source, true);
    expect(parsed.rejectedCount).toBe(0);
    expect(parsed.nodes.get('body')?.props.text).toBe(start + end);
    expect(recoverRichAnswerText(source)).toBe(start + end);
  });

  it('keeps a larger continuation completely literal when the recovery budget would be exceeded', () => {
    const original = '甲'.repeat(62_000);
    const next = '乙'.repeat(68_000);
    const left = block(line(1, create('body', 'text', { text: original })));
    const right = block(line(2, append('body', next)));
    const source = document(left, right);
    expect(rich(source)[0]?.source).toBe(rawBody(left));
    expect(fallback(source)[0]?.source).toBe(rawBody(right));
    expect(recoverRichAnswerText(source)).toBe(original + '\n\n' + rawBody(right));
  });

  it('keeps container append text readable using the real parser implicit node and safe display output', () => {
    const anchor = block(line(1, create('report', 'stack')));
    const source = document(anchor, block(line(2, append('report', 'Paragraph text'))));
    const merged = new RichAnswerStream().update(rich(source)[0]!.source, true);
    expect(merged.issues).toBe(0);
    expect([...merged.nodes.values()].map(node => [node.kind, node.props.text])).toEqual([
      ['stack', undefined], ['text', 'Paragraph text'],
    ]);
  });
});
