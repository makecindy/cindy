import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const babel = require('@babel/core') as typeof import('@babel/core');
const {
  createLucideBarrelRewritePlugin,
  getCacheKey,
  loadLucideExportMap,
} = require('../../babel-transformer.js') as {
  loadLucideExportMap: () => Map<string, string>;
  getCacheKey: (options?: unknown) => string;
  createLucideBarrelRewritePlugin: (map?: Map<string, string>) => import('@babel/core').PluginItem;
};

function rewrite(source: string): string {
  const result = babel.transformSync(source, {
    filename: 'sample.tsx',
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
    plugins: [createLucideBarrelRewritePlugin()],
  });
  return result?.code ?? '';
}

describe('lucide-react-native Metro barrel rewrite', () => {
  it('loads aliases and runtime helpers from the installed package barrel', () => {
    const map = loadLucideExportMap();
    expect(map.get('AlertCircle')).toBe('lucide-react-native/dist/esm/icons/circle-alert.js');
    expect(map.get('CheckCircle2')).toBe('lucide-react-native/dist/esm/icons/circle-check.js');
    expect(map.get('AlertTriangle')).toBe('lucide-react-native/dist/esm/icons/triangle-alert.js');
    expect(map.get('MoreHorizontal')).toBe('lucide-react-native/dist/esm/icons/ellipsis.js');
    expect(map.get('createLucideIcon')).toBe('lucide-react-native/dist/esm/createLucideIcon.js');
    expect(map.get('Icon')).toBe('lucide-react-native/dist/esm/Icon.js');
  });

  it('rewrites icons, aliases, local renames, and preserves type imports', () => {
    const out = rewrite(`
      import {
        AlertCircle,
        File as FileIcon,
        Icon as LucideNodeIcon,
        createLucideIcon,
        type LucideIcon,
      } from 'lucide-react-native';
      export const x = [AlertCircle, FileIcon, LucideNodeIcon, createLucideIcon];
      export type T = LucideIcon;
    `);
    expect(out).toContain(`import AlertCircle from "lucide-react-native/dist/esm/icons/circle-alert.js";`);
    expect(out).toContain(`import FileIcon from "lucide-react-native/dist/esm/icons/file.js";`);
    expect(out).toContain(`import LucideNodeIcon from "lucide-react-native/dist/esm/Icon.js";`);
    expect(out).toContain(`import createLucideIcon from "lucide-react-native/dist/esm/createLucideIcon.js";`);
    expect(out).toContain(`import { type LucideIcon } from "lucide-react-native";`);
  });

  it('keeps pure type-only imports untouched', () => {
    const out = rewrite(`import type { LucideProps } from 'lucide-react-native'; export type P = LucideProps;`);
    expect(out).toContain(`import type { LucideProps } from 'lucide-react-native';`);
  });

  it('rewrites named re-exports and string-literal import specifiers', () => {
    const out = rewrite(`
      import { "AlertCircle" as AlertIcon } from 'lucide-react-native';
      export { CheckCircle2, File as FileIcon, type LucideIcon } from 'lucide-react-native';
      export const x = AlertIcon;
    `);
    expect(out).toContain(`import AlertIcon from "lucide-react-native/dist/esm/icons/circle-alert.js";`);
    expect(out).toContain(`export { default as CheckCircle2 } from "lucide-react-native/dist/esm/icons/circle-check.js";`);
    expect(out).toContain(`export { default as FileIcon } from "lucide-react-native/dist/esm/icons/file.js";`);
    expect(out).toContain(`export { type LucideIcon } from "lucide-react-native";`);
  });

  it('salts the Metro transform cache key with the resolved lucide barrel hash', () => {
    const key = getCacheKey({});
    expect(key).toMatch(/:cindy-lucide-subpath-v2:[0-9a-f]{16}$/);
  });
});
