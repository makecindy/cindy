import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  classifyColor,
  classifySnapshot,
  PROTECTED_IDS,
  SEMANTIC_EXEMPTION_IDS,
  stableStringify,
  type ClassificationCategory,
} from '../classify.ts';
import { buildProductionFiles } from '../generate.ts';
import {
  assertClassificationCoversSnapshot,
  assertProtectedNotSemantic,
  assertSemanticExemptionsRegistered,
} from '../guards.ts';
import { RUNTIME_DERIVED_BUTTON_STATE_IDS } from '../component-roles.ts';
import {
  classificationPath,
  findRepoRoot,
} from '../paths.ts';
import { readSnapshot } from '../snapshot.ts';

describe('DS-3 · 分类登记', () => {
  const repoRoot = findRepoRoot();
  const snapshot = readSnapshot(repoRoot);
  const generated = classifySnapshot(snapshot.colors, snapshot.source);
  const onDisk = JSON.parse(readFileSync(classificationPath(repoRoot), 'utf8'));

  it('覆盖冻结快照全部 id，计数等于 fixture.count，四类互斥完备', () => {
    expect(snapshot.colors.length).toBe(snapshot.count);
    assertClassificationCoversSnapshot(generated, snapshot);
    expect(generated.snapshotCount).toBe(snapshot.count);
    const sum = Object.values(generated.categories).reduce((a, b) => a + b, 0);
    expect(sum).toBe(snapshot.count);
  });

  it('两次生成字节一致', () => {
    const first = stableStringify(classifySnapshot(snapshot.colors, snapshot.source));
    const second = stableStringify(classifySnapshot(snapshot.colors, snapshot.source));
    expect(first).toBe(second);
    expect(stableStringify(onDisk)).toBe(first);
  });

  it('生产生成结果与磁盘字节一致；fixture 仅用于独立分类预期', async () => {
    const files = await buildProductionFiles(repoRoot);
    const colorsPath = join(repoRoot, 'apps/desktop/src/renderer/themes/colors.ts');
    expect(files.some(file => file.path === colorsPath)).toBe(true);
    for (const file of files) expect(readFileSync(file.path, 'utf8')).toBe(file.body);
  }, 30_000);

  it('源 JSON 与全部生产生成物检出行尾固定 LF，Windows autocrlf 不会转 CRLF', async () => {
    for (const relPath of [
      'packages/design-tokens/src/classification.json',
      'packages/design-tokens/src/reference/color.json',
      'packages/design-tokens/src/semantic/color.json',
      'packages/design-tokens/src/component/color.json',
      ...(await buildProductionFiles(repoRoot)).map(file =>
        relative(repoRoot, file.path).replaceAll('\\', '/'),
      ),
    ]) {
      const attrs = execFileSync(
        'git',
        ['check-attr', 'eol', '--', relPath],
        { cwd: repoRoot, encoding: 'utf8' },
      ).trim();
      expect(attrs, `${relPath} 应被 .gitattributes 钉 eol=lf，实际: ${attrs}`).toBe(
        `${relPath}: eol: lf`,
      );
    }
  }, 30_000);

  it('DS-4 运行期派生的 Button 状态值只登记不建模（治理合同 §3.4）', () => {
    for (const id of RUNTIME_DERIVED_BUTTON_STATE_IDS) {
      const entry = generated.entries.find((item) => item.id === id);
      expect(entry, `${id} 未出现在分类登记`).toBeTruthy();
      expect(entry?.category, id).toBe('runtime-derived-or-protected');
      expect(entry?.destination, id).toBe('register-only');
      expect(entry?.modeledAsSemantic, id).toBe(false);
    }
  });

  it('加严保护值标记 protected，Tier-1 照常建模、Tier-3 只登记', () => {
    assertProtectedNotSemantic(generated);
    for (const id of Object.keys(PROTECTED_IDS)) {
      const entry = generated.entries.find((item) => item.id === id);
      expect(entry?.protected).toBeTruthy();
      if (PROTECTED_IDS[id].mode === 'register-only') {
        expect(entry?.category).toBe('runtime-derived-or-protected');
        expect(entry?.modeledAsSemantic).toBe(false);
      } else {
        expect(entry?.modeledAsSemantic).toBe(true);
        expect(entry?.category).not.toBe('runtime-derived-or-protected');
      }
    }
  });

  it('语义豁免色照常建模并携带 exemption 元数据（review P2 补洞）', () => {
    assertSemanticExemptionsRegistered(generated);
    for (const id of Object.keys(SEMANTIC_EXEMPTION_IDS)) {
      const entry = generated.entries.find((item) => item.id === id);
      expect(entry?.modeledAsSemantic, `${id} 应保持 semantic 建模`).toBe(true);
      expect(entry?.exemption?.family, `${id} 应带 exemption 元数据`).toBe(
        'semantic-exemption',
      );
      expect(entry?.protected, `${id} 不应同时是 protected（那是「只登记不建模」）`).toBeFalsy();
    }
    const surface = generated.entries.find((item) => item.id === 'surface');
    expect(surface?.exemption).toBeUndefined();
  });

  it('独立 oracle：分类类别必须与快照值实际形态语义一致，不能只看 id 后缀', () => {
    const TRIPLET_VALUE_RE = /^-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/;
    const ALIAS_VALUE_RE = /^(?:hsl\()?var\(--[a-z0-9-]+\)\)?$/;
    const HEX_VALUE_RE = /^#([0-9a-fA-F]{3,8})$/;
    const RGB_VALUE_RE = /^rgba?\(/;
    const HSL_FN_VALUE_RE = /^hsla?\(/;

    const isAlias = (value: string | null) =>
      value != null && ALIAS_VALUE_RE.test(value.trim());
    const isTriplet = (value: string | null) =>
      value != null && TRIPLET_VALUE_RE.test(value.trim());
    const isLiteral = (value: string | null) => {
      if (value == null) return false;
      const text = value.trim();
      return (
        HEX_VALUE_RE.test(text) ||
        RGB_VALUE_RE.test(text) ||
        HSL_FN_VALUE_RE.test(text) ||
        text === 'transparent' ||
        isTriplet(value)
      );
    };

    const expected = new Map<string, ClassificationCategory>();
    for (const color of snapshot.colors) {
      let category: ClassificationCategory;
      const protectedRule = PROTECTED_IDS[color.id];
      if (protectedRule && protectedRule.mode === 'register-only') {
        category = 'runtime-derived-or-protected';
      } else if (
        color.id.endsWith('-hsl') &&
        isTriplet(color.light) &&
        isTriplet(color.dark)
      ) {
        category = 'hsl-triplet';
      } else if (isAlias(color.light) && isAlias(color.dark)) {
        category = 'alias';
      } else if (isLiteral(color.light) && isLiteral(color.dark)) {
        category = 'literal';
      } else {
        category = 'runtime-derived-or-protected';
      }
      expected.set(color.id, category);
    }
    for (const entry of generated.entries) {
      expect(
        entry.category,
        `id=${entry.id} category=${entry.category} 与独立判定 ${expected.get(entry.id)} 不一致`,
      ).toBe(expected.get(entry.id));
    }
  });

  it('反证：-hsl 后缀但值非 triplet 的合成条目不许被分进 hsl-triplet', () => {
    const hslSuffixedButLiteral = classifyColor({
      id: 'something-hsl',
      light: '#000000',
      dark: '#ffffff',
    });
    expect(hslSuffixedButLiteral.category).toBe('literal');
    const hslSuffixedButAlias = classifyColor({
      id: 'something-hsl',
      light: 'var(--surface)',
      dark: 'var(--surface)',
    });
    expect(hslSuffixedButAlias.category).toBe('alias');
    const hslSuffixedButSingleMode = classifyColor({
      id: 'something-hsl',
      light: '60 12.5% 97%',
      dark: '#ffffff',
    });
    expect(hslSuffixedButSingleMode.category).toBe('literal');
    const realHslIds = snapshot.colors.filter((color) => color.id.endsWith('-hsl'));
    expect(realHslIds.length).toBeGreaterThan(0);
    for (const color of realHslIds) {
      expect(color.light).toMatch(/^-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/);
      expect(color.dark).toMatch(/^-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/);
    }
  });
});
