import { describe, expect, it } from 'vitest';
import { parseFrontmatterDocument, stringifyFrontmatterDocument } from '../index.js';

describe('frontmatter is parsed as plain data only', () => {
  it.each(['', 'yaml', 'yml', ' YAML '])('reads a YAML header (%j)', (language) => {
    const parsed = parseFrontmatterDocument(`---${language}\nname: demo\ntags: [a, b]\n---\nBody\n`);
    expect(parsed.data).toEqual({ name: 'demo', tags: ['a', 'b'] });
    expect(parsed.content).toBe('Body\n');
  });

  it('reads a JSON header, a BOM and CRLF line endings', () => {
    expect(parseFrontmatterDocument('---json\n{ "name": "demo" }\n---\nBody').data).toEqual({ name: 'demo' });
    const parsed = parseFrontmatterDocument(`${String.fromCharCode(0xfeff)}---\r\nname: demo\r\n---\r\nBody`);
    expect([parsed.data, parsed.content]).toEqual([{ name: 'demo' }, 'Body']);
  });

  it.each(['', 'Body only\n', '# Title\n\n---\n\nText\n', '-----\nText\n'])('keeps a document without a header (%j)', (raw) => {
    const parsed = parseFrontmatterDocument(raw);
    expect([parsed.data, parsed.content]).toEqual([{}, raw]);
  });

  it('reports a malformed YAML header', () => {
    expect(() => parseFrontmatterDocument('---\nname: [unclosed\n---\nBody')).toThrow();
  });

  it.each(['js', 'javascript', 'JavaScript', ' js ', 'coffee', 'toml', 'constructor', '__proto__'])(
    'treats an unsupported header language as invalid every time (%j)',
    (language) => {
      const raw = `---${language}\n{ "name": "demo" }\n---\nBody`;
      for (const text of [raw, raw, `${String.fromCharCode(0xfeff)}${raw}`, raw.replaceAll('\n', '\r\n')]) {
        expect(() => parseFrontmatterDocument(text)).toThrow('Unsupported frontmatter language');
        expect(() => parseFrontmatterDocument(text, { language: 'yaml' })).toThrow('Unsupported frontmatter language');
      }
    },
  );

  it('round-trips a rewritten header', () => {
    const parsed = parseFrontmatterDocument('---\nname: demo\nversion: 1.0.0\n---\nBody\n');
    expect(stringifyFrontmatterDocument(parsed.content, { ...parsed.data, version: '1.0.1' }))
      .toBe('---\nname: demo\nversion: 1.0.1\n---\nBody\n');
  });

  it('keeps a body that starts with an unsupported header verbatim', () => {
    const body = '---js\n{ "name": "other" }\n---\nText\n';
    const expected = `---\nname: demo\n---\n${body}`;
    expect(stringifyFrontmatterDocument(body, { name: 'demo' })).toBe(expected);
    expect(stringifyFrontmatterDocument({ content: body }, { name: 'demo' })).toBe(expected);
    expect(parseFrontmatterDocument(expected).content).toBe(body);
  });
});
