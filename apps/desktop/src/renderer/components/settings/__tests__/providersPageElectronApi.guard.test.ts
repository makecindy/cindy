import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = join(__dirname, '..', '..', '..');
const PAGE_SOURCE_IMPORT = /from '[^']*\/providersPage(?:Api|Source)'/;
const SOURCE_CUSTOM_PROVIDER_CALLS = [
  'readCustomProviderKey',
  'updateCustomProvider',
  'deleteCustomProvider',
  'fetchCustomProviderModelsForRefresh',
];
const LOCAL_SOURCE = 'components/settings/providersPageSource.tsx';
const ALLOWED = new Set([
  'components/settings/OllamaProviderDetail.tsx#platform',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === '__tests__' || name === '__mocks__' || name === 'generated' ? [] : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('providers page electronAPI guard', () => {
  it('reaches this computer only through the page source', () => {
    const pageFiles = sourceFiles(RENDERER_ROOT)
      .filter((path) => PAGE_SOURCE_IMPORT.test(readFileSync(path, 'utf8')))
      .map((path) => relative(RENDERER_ROOT, path).split(sep).join('/'));
    expect(pageFiles).toContain('components/settings/ProvidersSection.tsx');

    const uses = pageFiles.flatMap((file) =>
      [...readFileSync(join(RENDERER_ROOT, file), 'utf8').matchAll(/electronAPI(?:\s*\??\.\s*(\w+))?/g)]
        .map((match) => `${file}#${match[1] ?? 'electronAPI'}`),
    );
    expect(uses.filter((use) => !ALLOWED.has(use))).toEqual([]);
    expect(uses).toEqual([...ALLOWED]);

    const customProviderCalls = (file: string) => SOURCE_CUSTOM_PROVIDER_CALLS.filter((name) =>
      new RegExp(`\\b${name}\\b`).test(readFileSync(join(RENDERER_ROOT, file), 'utf8')));
    expect(pageFiles.filter((file) => file !== LOCAL_SOURCE).flatMap((file) =>
      customProviderCalls(file).map((name) => `${file}#${name}`))).toEqual([]);
    expect(customProviderCalls(LOCAL_SOURCE)).toEqual(SOURCE_CUSTOM_PROVIDER_CALLS);
  });
});
