import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const motionPreferencePlugin = require('../../../postcss-motion-preference.cjs') as () => postcss.Plugin;

describe('postcss-motion-preference', () => {
  it('gates prefers-reduced-motion reduce blocks and emits data-motion-preference="reduce" overrides', async () => {
    const input = `
      @media (prefers-reduced-motion: reduce) {
        :root { --motion-fast: 0ms; }
        html[data-wallpaper-transition='true'] body::after { animation: none; }
        * { transition: none !important; }
        [class*='animate-spin'] { animation: none !important; }
        .dark .foo { animation: none; }
        body > div { transition: none; }
      }
      @media (min-width: 768px) {
        .keep { opacity: 1; }
      }
    `;

    const { css } = await postcss([motionPreferencePlugin()]).process(input, { from: undefined });

    expect(css).toContain(':root:where(:not([data-motion-preference="always"]))');
    expect(css).toContain(':root:where([data-motion-preference="reduce"])');
    expect(css).toContain('html:where(:not([data-motion-preference="always"]))[data-wallpaper-transition=\'true\'] body::after');
    expect(css).toContain('html:where([data-motion-preference="reduce"])[data-wallpaper-transition=\'true\'] body::after');
    expect(css).toContain(':where(:root:not([data-motion-preference="always"])),:where(:root:not([data-motion-preference="always"])) *');
    expect(css).toContain(':where(:root[data-motion-preference="reduce"]),:where(:root[data-motion-preference="reduce"]) *');
    expect(css).toContain(':where(:root:not([data-motion-preference="always"])) [class*=\'animate-spin\']');
    expect(css).toContain(':where(:root:not([data-motion-preference="always"])).dark .foo');
    expect(css).toContain(':where(:root[data-motion-preference="reduce"]).dark .foo');
    expect(css).toContain(':where(:root:not([data-motion-preference="always"])) body > div');
    expect(css).not.toContain(':where(:root:not([data-motion-preference="always"]))body > div');
    expect(css).toContain('@media (min-width: 768px)');
    expect(css).toContain('.keep');
  });

  it('gates prefers-reduced-motion no-preference blocks and emits data-motion-preference="always" overrides', async () => {
    const input = `
      @media (prefers-reduced-motion: no-preference) {
        .pr-glyph-breath { animation: pr-glyph-breathe 2.4s ease-in-out infinite; }
      }
    `;

    const { css } = await postcss([motionPreferencePlugin()]).process(input, { from: undefined });

    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain(':where(:root:not([data-motion-preference="reduce"])) .pr-glyph-breath');
    expect(css).toContain(':where(:root[data-motion-preference="always"]) .pr-glyph-breath');
  });

  it('rewrites Tailwind motion-reduce and motion-safe utilities after Tailwind expansion', async () => {
    const html = '<span class="animate-spin motion-reduce:animate-none motion-safe:animate-pulse"></span>';
    const { css } = await postcss([
      tailwindcss({ content: [{ raw: html, extension: 'html' }] }),
      motionPreferencePlugin(),
    ]).process('@tailwind utilities;', { from: undefined });

    expect(css).toContain(':where(:root:not([data-motion-preference="always"])) .motion-reduce\\:animate-none');
    expect(css).toContain(':where(:root[data-motion-preference="reduce"]) .motion-reduce\\:animate-none');
    expect(css).toContain(':where(:root:not([data-motion-preference="reduce"])) .motion-safe\\:animate-pulse');
    expect(css).toContain(':where(:root[data-motion-preference="always"]) .motion-safe\\:animate-pulse');
  });

  it('preserves compound self-matching on multiline selector lists, CSS nesting, and @layer blocks', async () => {
    const input = `
      @layer base {
        @media (prefers-reduced-motion: reduce) {
          .first,
          .second,
          [data-state='open'] {
            animation: none;
          }
        }
      }
      @media (prefers-reduced-motion: no-preference) {
        [data-sidebar-icon-motion] .lucide-menu {
          & line { transition: stroke-dashoffset 180ms ease; }
        }
      }
    `;

    const { css } = await postcss([motionPreferencePlugin()]).process(input, { from: undefined });

    expect(css).toContain(':where(:root:not([data-motion-preference="always"])).second');
    expect(css).toContain(':where(:root[data-motion-preference="reduce"]).second');
    expect(css).toContain(':where(:root[data-motion-preference="reduce"])[data-state=\'open\']');
    expect(css).toContain(':where(:root[data-motion-preference="always"]) [data-sidebar-icon-motion] .lucide-menu');
    expect(css).toContain('& line');
  });
});
