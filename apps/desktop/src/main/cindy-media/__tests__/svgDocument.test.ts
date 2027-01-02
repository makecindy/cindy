import { describe, expect, it } from 'vitest';
import { isSvg } from '../svgDocument.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const utf16 = (text: string, endian: 'le' | 'be') => {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = endian === 'le' ? 0xff : 0xfe;
  out[1] = endian === 'le' ? 0xfe : 0xff;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const offset = 2 + i * 2;
    out[offset] = endian === 'le' ? code & 0xff : code >> 8;
    out[offset + 1] = endian === 'le' ? code >> 8 : code & 0xff;
  }
  return out;
};
const RED_SQUARE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" fill="#f00"/></svg>';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('SVG documents', () => {
  it.each([
    ['a bare root', RED_SQUARE],
    ['a self-closing root', '<svg/>'],
    ['an XML declaration', `<?xml version="1.0" encoding="UTF-8"?>\n${RED_SQUARE}`],
    ['a doctype and comments', `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd"><!-- a > b --> ${RED_SQUARE}`],
    ['a byte order mark', `\uFEFF${RED_SQUARE}`],
  ])('recognizes %s', (_label, text) => {
    expect(isSvg(bytes(text))).toBe(true);
  });

  it.each([
    ['HTML that contains an SVG', `<!DOCTYPE html><html><body>${RED_SQUARE}</body></html>`],
    ['another element name', '<svgfoo></svgfoo>'],
    ['an unterminated comment', '<!-- <svg></svg>'],
    ['JSON', '{"svg":"<svg/>"}'],
    ['nothing', ''],
  ])('does not mistake %s for an SVG', (_label, text) => {
    expect(isSvg(bytes(text))).toBe(false);
  });

  it.each([
    ['a prefixed root', '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>'],
    ['a Unicode prefixed root', '<图:svg xmlns:图="http://www.w3.org/2000/svg"/>'],
    ['a doctype with entities', `<!DOCTYPE svg [<!ENTITY ns "http://www.w3.org/2000/svg">]>${RED_SQUARE}`],
    ['a doctype subset with commented markup', `<!DOCTYPE svg [<!-- it's a "quote" ] > --><!ENTITY ns "http://www.w3.org/2000/svg">]>${RED_SQUARE}`],
    ['a long leading comment', `<!--${' '.repeat(5000)}-->${RED_SQUARE}`],
  ])('accepts %s when the provider declares an SVG', (_label, text) => {
    expect(isSvg(bytes(text), 'image/svg+xml')).toBe(true);
    expect(isSvg(bytes(text), 'text/plain')).toBe(false);
  });

  it.each([
    ['an HTML error page', '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'],
    ['an HTML page without a doctype', '<html><body>Forbidden</body></html>'],
    ['a JSON error', '{"error":{"message":"quota exceeded"}}'],
    ['plain text', 'Internal Server Error'],
    ['an XML document that is not an SVG', '<?xml version="1.0"?><error><code>500</code></error>'],
    ['a Unicode prefixed non-SVG root', '<图:error xmlns:图="http://example.com"/>'],
    ['a Unicode prefixed non-SVG local name starting with svg', '<图:svgfoo xmlns:图="http://www.w3.org/2000/svg"/>'],
    ['an empty body', ''],
  ])('does not accept %s just because the provider declared an SVG', (_label, text) => {
    expect(isSvg(bytes(text), 'image/svg+xml')).toBe(false);
  });

  it('believes the bytes of other media over a declared SVG type', () => {
    expect(isSvg(PNG, 'image/svg+xml')).toBe(false);
  });

  it.each([
    ['UTF-16LE', utf16(`<?xml version="1.0" encoding="UTF-16"?>\n${RED_SQUARE}`, 'le')],
    ['UTF-16LE with leading space', utf16(` ${RED_SQUARE}`, 'le')],
    ['UTF-16BE', utf16(`<?xml version="1.0" encoding="UTF-16"?>\n${RED_SQUARE}`, 'be')],
    ['UTF-16BE prefixed root', utf16('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>', 'be')],
  ])('accepts a %s SVG when the provider declares an SVG', (_label, payload) => {
    expect(isSvg(payload, 'image/svg+xml')).toBe(true);
    expect(isSvg(payload, 'text/plain')).toBe(false);
  });

  it.each([
    ['UTF-16LE non-SVG XML', utf16('<?xml version="1.0" encoding="UTF-16"?><error><code>500</code></error>', 'le')],
    ['UTF-16BE non-SVG XML', utf16('<?xml version="1.0" encoding="UTF-16"?><error><code>500</code></error>', 'be')],
    ['UTF-16LE HTML', utf16(' <!DOCTYPE html><html><body>502</body></html>', 'le')],
    ['UTF-16BE HTML', utf16('<!DOCTYPE html><html><body>502</body></html>', 'be')],
  ])('rejects %s even when the provider declares an SVG', (_label, payload) => {
    expect(isSvg(payload, 'image/svg+xml')).toBe(false);
  });
});
