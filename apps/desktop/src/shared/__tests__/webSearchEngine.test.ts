import { describe, expect, it } from 'vitest';

import {
  buildWebSearchUrl,
  redactWebSearchUrlTemplate,
  resolveWebSearchUrlTemplate,
  validateWebSearchUrlTemplate,
  WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS,
  WEB_SEARCH_PRESET_TEMPLATES,
  WEB_SEARCH_URL_MAX_CHARS,
} from '../webSearchEngine';

describe('validateWebSearchUrlTemplate', () => {
  it('accepts http and https templates and trims surrounding space', () => {
    expect(validateWebSearchUrlTemplate('  https://www.google.com/search?q=%s ')).toEqual({
      ok: true, template: 'https://www.google.com/search?q=%s',
    });
    expect(validateWebSearchUrlTemplate('http://intranet.local:8080/s?q=%s')).toMatchObject({ ok: true });
    expect(validateWebSearchUrlTemplate('https://search.example/%s')).toMatchObject({ ok: true });
  });

  it.each([
    [undefined, 'empty'],
    ['', 'empty'],
    ['   ', 'empty'],
    ['https://www.google.com/search?q=', 'missing-placeholder'],
    ['not a url %s', 'invalid-url'],
    ['https://exa mple.com/?q=%s', 'invalid-url'],
    ['https://example.com/\t?q=%s', 'invalid-url'],
    ['javascript:alert(1)//%s', 'unsupported-protocol'],
    ['JavaScript:alert(1)//%s', 'unsupported-protocol'],
    ['file:///etc/passwd?%s', 'unsupported-protocol'],
    ['data:text/html,%s', 'unsupported-protocol'],
    ['cindy://open?q=%s', 'unsupported-protocol'],
    ['ms-settings:%s', 'unsupported-protocol'],
    ['https://user:secret@example.com/?q=%s', 'credentials'],
    ['https://user@example.com/?q=%s', 'credentials'],
    ['https://%s.example.com/search', 'placeholder-in-host'],
    ['https://search-%s.example.com/?q=%s', 'placeholder-in-host'],
    [`https://example.com/?q=%s&pad=${'x'.repeat(WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS)}`, 'too-long'],
  ])('rejects %j as %s', (raw, error) => {
    expect(validateWebSearchUrlTemplate(raw)).toEqual({ ok: false, error });
  });

  it('accepts every built-in preset', () => {
    for (const template of Object.values(WEB_SEARCH_PRESET_TEMPLATES)) {
      expect(validateWebSearchUrlTemplate(template)).toEqual({ ok: true, template });
    }
  });
});

describe('resolveWebSearchUrlTemplate', () => {
  it('defaults to Bing, matching the menu before this setting existed', () => {
    expect(resolveWebSearchUrlTemplate(undefined)).toBe('https://www.bing.com/search?q=%s');
    expect(resolveWebSearchUrlTemplate({})).toBe('https://www.bing.com/search?q=%s');
  });

  it('maps presets and valid custom templates', () => {
    expect(resolveWebSearchUrlTemplate({ engine: 'google' })).toBe('https://www.google.com/search?q=%s');
    expect(resolveWebSearchUrlTemplate({ engine: 'duckduckgo' })).toBe('https://duckduckgo.com/?q=%s');
    expect(resolveWebSearchUrlTemplate({ engine: 'baidu' })).toBe('https://www.baidu.com/s?wd=%s');
    expect(resolveWebSearchUrlTemplate({ engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s' }))
      .toBe('https://s.example/?q=%s');
  });

  it('ignores a saved custom template unless custom is selected', () => {
    expect(resolveWebSearchUrlTemplate({ engine: 'google', customUrlTemplate: 'https://s.example/?q=%s' }))
      .toBe('https://www.google.com/search?q=%s');
  });

  it('falls back to Bing for an unknown engine or a broken custom template', () => {
    expect(resolveWebSearchUrlTemplate({ engine: 'yahoo' as never })).toBe('https://www.bing.com/search?q=%s');
    expect(resolveWebSearchUrlTemplate({ engine: 'custom', customUrlTemplate: 'javascript:%s' }))
      .toBe('https://www.bing.com/search?q=%s');
    expect(resolveWebSearchUrlTemplate({ engine: 'custom', customUrlTemplate: '' }))
      .toBe('https://www.bing.com/search?q=%s');
  });
});

describe('buildWebSearchUrl', () => {
  it('URL-encodes the query, including characters that could break out of the parameter', () => {
    expect(buildWebSearchUrl('https://www.google.com/search?q=%s', 'a&b=c #d/$&'))
      .toBe('https://www.google.com/search?q=a%26b%3Dc%20%23d%2F%24%26');
  });

  it('opens the default engine when handed an unsafe template', () => {
    expect(buildWebSearchUrl('javascript:alert(%s)', 'x')).toBe('https://www.bing.com/search?q=x');
  });

  it('keeps a single-placeholder search byte-identical for a full-length selection', () => {
    const query = '搜'.repeat(2000);
    expect(buildWebSearchUrl('https://www.bing.com/search?q=%s', query))
      .toBe(`https://www.bing.com/search?q=${encodeURIComponent(query)}`);
  });

  it('caps the expanded URL when a template repeats the placeholder many times', () => {
    const template = `https://s.example/?q=${'%s'.repeat(1000)}`;
    expect(validateWebSearchUrlTemplate(template)).toMatchObject({ ok: true });
    const url = buildWebSearchUrl(template, '搜'.repeat(2000));
    expect(url.length).toBeLessThanOrEqual(WEB_SEARCH_URL_MAX_CHARS);
    expect(url.startsWith('https://s.example/?q=%E6%90%9C')).toBe(true);
  });
});

describe('redactWebSearchUrlTemplate', () => {
  it('keeps the search address but hides other query values and the fragment', () => {
    expect(redactWebSearchUrlTemplate('https://internal.example/search?token=abc123&q=%s#key=xyz'))
      .toBe('https://internal.example/search?token=REDACTED&q=%s');
  });

  it('leaves presets unchanged and passes an empty template through', () => {
    expect(redactWebSearchUrlTemplate(WEB_SEARCH_PRESET_TEMPLATES.google)).toBe(WEB_SEARCH_PRESET_TEMPLATES.google);
    expect(redactWebSearchUrlTemplate('')).toBe('');
  });
});
