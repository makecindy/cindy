import { describe, expect, it } from 'vitest';

import {
  buildWebSearchUrl,
  resolveWebSearchUrlTemplate,
  validateWebSearchUrlTemplate,
  WEB_SEARCH_CUSTOM_TEMPLATE_MAX_CHARS,
  WEB_SEARCH_PRESET_TEMPLATES,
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
});
