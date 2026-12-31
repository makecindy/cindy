import { describe, expect, it } from 'vitest';

import { mapJsonStrings, rewriteJson } from '../controller/jsonText';

const SAMPLES = [
  '{}', ' [ ] ', '"a"', ' -0 ', 'null', '[1,[2,{"a":[]}],"]}"]', '{ "a" : "\\"}\\\\" , "b":\t[ 1e400 , 9007199254740993 ] }\r\n',
  '{"__proto__":{"a":1.0},"constructor":0.12345678901234567890,"":"\\u4e2d\\/"}',
];

describe('JSON text changes', () => {
  it.each(SAMPLES)('keep %j when nothing changes', (text) => {
    expect(rewriteJson(text, JSON.parse(text))).toBe(text);
    expect(mapJsonStrings(text, (value) => value)).toBe(text);
  });

  it('replace a string and add a member without touching the rest', () => {
    expect(rewriteJson('{ "a": "x", "n": 9007199254740993 }', { a: 'y"', n: JSON.parse('9007199254740993'), b: null }))
      .toBe('{"b":null, "a": "y\\"", "n": 9007199254740993 }');
    expect(rewriteJson('{ }', { b: null })).toBe('{"b":null }');
  });

  it.each<[string, unknown]>([
    ['{"a":"x","a":"y"}', { a: 'z' }], ['{"a":"x","\\u0061":"x"}', { a: 'x' }], ['[{"b":1,"b":1}]', [{ b: 1 }]],
    ['{"a":1}', { a: 2 }], ['{"a":1}', {}], ['[1]', [1, 2]], ['{"a":[]}', { a: {} }], ['{"a":"x"}', { a: null }],
  ])('refuse %j with other changes', (text, after) => {
    expect(rewriteJson(text, after)).toBeNull();
  });

  it('name each string by its member, including repeated members and list items', () => {
    const seen: string[] = [];
    const text = '{"a":["x",["x"],{"b":"x"}],"a":"x","n":1.0}';
    expect(mapJsonStrings(text, (value, key) => { seen.push(key); return `${value}${key}`; }))
      .toBe('{"a":["xa",["xa"],{"b":"xb"}],"a":"xa","n":1.0}');
    expect(seen).toEqual(['a', 'a', 'b', 'a']);
    expect(mapJsonStrings('["x"]', (_value, key) => JSON.stringify(key))).toBe('["\\"\\""]');
  });

  it('accept very long strings', () => {
    const long = 'A'.repeat(12 * 1024 * 1024);
    expect(mapJsonStrings(`{"data":"${long}","path":"x"}`, (value) => (value === 'x' ? 'y' : value)) === `{"data":"${long}","path":"y"}`).toBe(true);
  });

  it.each(['', '{', '{"a":1,}', 'x'])('refuse the invalid text %j', (text) => {
    expect(() => rewriteJson(text, {})).toThrow();
    expect(() => mapJsonStrings(text, (value) => value)).toThrow();
  });
});
