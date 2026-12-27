import { describe, expect, it } from 'vitest';

import { parseLocalThemeDocument } from '../local-themes';
import { isThemeColorValue } from '../themeColorValue';

describe('theme color values', () => {
  it.each([
    '#fff', '#ffff', '#A1b2C3', '#a1b2c3d4', 'white', 'RebeccaPurple', 'transparent', 'currentColor',
    ' #ffffff ',
    'rgb(0 0 0 / 0.08)', 'rgb(0,0,0)', 'rgba(236, 236, 234, .55)', 'rgb(10% 20% 30% / 50%)', 'RGBA(0, 0, 0, 0.5)',
    'hsl(220, 10%, 20%)', 'hsl(220deg 10% 20% / 0.5)', 'hsl(var(--background))', 'hsl(var(--background) / 0.4)',
    'hwb(194 0% 0%)', 'lab(52.2% 40.1 59.9)', 'lch(52.2% 72.2 50)', 'oklab(59% 0.1 -0.1)', 'oklch(60% 0.15 none)',
    'color(display-p3 1 0.5 0 / 0.8)', 'light-dark(#fff, rgb(0 0 0))',
    'color-mix(in srgb, var(--surface-chip) 92%, var(--text-primary))',
    'color-mix(in oklch longer hue, hsl(var(--accent)) 40%, transparent)',
    'oklch(from var(--accent-hover) calc(l - 0.04) c h)',
    'oklch(from hsl(var(--destructive)) calc(sign(max(0, l - 0.25)) * (l - 0.045) + (1 - sign(max(0, l - 0.25))) * 0.27) c h)',
    'var(--surface)', 'var( --surface )', 'var(--surface, #fff)', 'var(--surface, var(--background, rgb(0 0 0 / 0.5)))',
    '60 12.5% 97%', '0.0 0.0% 0.0% / 0.05', '220, 10%, 20%', 'var(--surface-hsl) / 0.5',
    '0.5turn 100% 50%', '3.14rad 100% 50% / 50%', '200grad, 100%, 50%', 'none 0% 50%', 'calc(180 + 20) 100% 50%', 'var(--h) 100% var(--l) / var(--a)',
    'rgb(0 0 0 / var(--opacity, calc(.1 + .2)))', 'rgb(var(--channels, 0 0 0) / 0.5)', 'hsl(var(--h, 0.5turn) 100% 50%)',
    'oklch(from var(--surface) var(--l, l) c h)', 'color-mix(in srgb, red var(--share, calc(10% * 2)), blue)', 'calc(0.1 + 0.2)',
    'hsl(calc(pi * 1rad) 100% 50%)', 'hsl(calc(180 / PI) 100% 50%)', 'oklch(from red calc(pow(l, e) / 2) c h)',
    'oklch(from red round(nearest, l, 0.1) hypot(a, b) atan2(b, a))', 'rgb(clamp(0, sqrt(r) * 16, 255) mod(g, 9) 0)', 'hsl(0 0% min(infinity, 50%))',
    'none', '0 1px 2px rgba(0, 0, 0, 0.12)', 'inset 0 0 0 1px var(--border-default)',
    '0 1px 3px rgb(0 0 0 / 0.18),\n  0 2px 6px rgb(0 0 0 / 0.08)', '0 -8px 24px -4px #0003', 'var(--shadow-menu), 0 1px 2px #000',
    '0.3', '0.5rem', '400ms', '0.4s', 'cubic-bezier(0.4, 0, 1, 1)', 'ease-out', 'inherit',
  ])('accepts %j', (value) => {
    expect(isThemeColorValue(value)).toBe(true);
  });

  it.each([
    '', ' ', '#', '#ff', '#fffff', '#ggg', 'notacolor', 'red blue',
    '#fff;', '#fff}', '{#fff}', '#fff;--a:1', '#fff !important', '@media', '<style>',
    '"red"', "'red'", '`red`', 'url(a.png)', 'URL(a.png)', 'url("a.png")', 'image-set("a.png" 1x)', 'src("a.png")',
    'image(a.png)', 'cross-fade(red, blue)', 'element(#a)', 'paint(a)', 'attr(title)', 'env(a)', 'expression(1)',
    'linear-gradient(red, blue)', 'radial-gradient(red, blue)', 'conic-gradient(red, blue)',
    'red/ **/', 'red / * /', 'r\\65 d', '\\72 ed', 'u\\72l(a.png)', '#fff\\', 're\\\nd',
    'red/**/', '/* red', 'rgb(0 0 0 /* a */)', '<!--red', 're\nd', '#ff\nf', 'red\u0000', 'red\u000b', '\u00a0red', '\uff52ed', 'blac\u212a', '#ff\u200bf',
    'rgb(0 0 0', 'rgb 0 0 0)', 'rgb(0 0 0))', ')red(', 'rgb (0 0 0)', 'rgb(0 0 0)red', 'rgb()', 'notafunctionnamergb(0 0 0)', '(((', 'rgb(url(a) 0 0)', 'rgb(0 0 0 0 0 0)',
    'var(surface)', 'var(--)', 'var(--a;)', 'var(--a,)', 'var(--a, url(b))', 'var(--a, var(--b, attr(c)))', 'var(--a)(--b)',
    'rgb(0 0 0 / var(--a, url(b)))', 'rgb(0 0 0 / var(--a, 1;))', 'hsl(var(--h, attr(a)) 0% 0%)', '1turn 2px 3%', '0.5turn 100%', 'calc(url(a))',
    'pi', 'rgb(pi 0 0)', 'pi 0% 50%', 'calc(tau * 2)', 'hsl(random(1, 2) 0% 0%)',
    'color-mix(in srgb, red, url(a))', 'color-mix(in srgb, red)', 'light-dark(red)', 'calc(1px + 2px)', '(red)',
    '0 0 0 9999px #000', '0 0 200px #000', '99999ms', '600s', '1000px 1000px',
    '<color>', '<var>', 'oklch(from <color> l c h)',
  ])('rejects %j', (value) => {
    expect(isThemeColorValue(value)).toBe(false);
  });

  it('rejects values longer than the limit, however simple they are', () => {
    const layers = (count: number) => Array.from({ length: count }, () => '0 1px 2px #000').join(',');
    expect(isThemeColorValue(layers(8))).toBe(true);
    expect(isThemeColorValue(layers(60))).toBe(false);
    expect(isThemeColorValue(`#fff${' '.repeat(600)}`)).toBe(false);
    expect(isThemeColorValue('('.repeat(400) + ')'.repeat(400))).toBe(false);
  });

  it('keeps usable colors, leaves out the others and names them', () => {
    const base = { id: 'mist', name: 'Mist', type: 'light' };
    const parsed = parseLocalThemeDocument({ ...base, colors: { surface: '#fafafa', 'text-primary': '#fff;', 'future-token': 'red' } });
    expect(parsed.colors).toEqual({ surface: '#fafafa', 'future-token': 'red' });
    expect(parsed.ignoredColors).toEqual(['text-primary']);
    expect(parseLocalThemeDocument({ ...base, colors: { surface: '#fafafa' } })).toEqual({ ...base, colors: { surface: '#fafafa' } });
  });
});
