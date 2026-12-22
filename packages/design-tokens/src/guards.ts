import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { posix } from 'node:path';

const { dirname: posixDirname, join: posixJoin, normalize: posixNormalize } = posix;

import { resolvedSemanticValues, type BuiltLayers } from './build-layers.ts';
import {
  CLASSIFICATION_CATEGORIES,
  type ClassificationCategory,
  type ClassificationDocument,
  PROTECTED_IDS,
  SEMANTIC_EXEMPTION_IDS,
} from './classify.ts';
import {
  collectLeaves,
  isDtcgLeaf,
  parseAliasPath,
  resolveAlias,
  toDtcgColorObject,
  TOKEN_NAME_RE,
  type DtcgColorObject,
  type DtcgFile,
} from './dtcg.ts';
import {
  SNAPSHOT_RELATIVE_PATH,
} from './paths.ts';
import { SEMANTIC_ROLE_IDS } from './semantic-roles.ts';
import type { ColorDefaultsSnapshot } from './snapshot.ts';

export function snapshotMismatch(what: string): string {
  return [
    `${what} 与 DS-2b 冻结快照不一致。`,
    '红灯不是禁令。有意改值的合法路径 = 修改 DTCG 源并生成生产输出 + 同一 PR 显式更新独立快照 + 按治理合同 §6 交证据 + 设计师批准。',
    `更新方式：把实时提取结果写回 ${SNAPSHOT_RELATIVE_PATH}，生产生成不可反向读取它；历史分类与导入 oracle 另行维护。`,
    '保护值（CINDY 皮肤族 DESIGN.md §15、CINDY 文字墨水阶梯（原 U2 二级信息色）、annotation-accent）另有比「改快照 + 设计师批准」更严的门槛，不能只更新本文件。',
    '禁止为绿灯加豁免或绕加载路径。',
  ].join('\n');
}

export function assertClassificationCoversSnapshot(
  classification: ClassificationDocument,
  snapshot: ColorDefaultsSnapshot,
): void {
  if (classification.entries.length !== snapshot.count) {
    throw new Error(
      snapshotMismatch(
        `classification.entries.length=${classification.entries.length} vs snapshot.count=${snapshot.count}`,
      ),
    );
  }
  if (classification.entries.length !== snapshot.colors.length) {
    throw new Error(snapshotMismatch('classification 条目数与快照 colors.length'));
  }

  const snapshotIds = snapshot.colors.map((entry) => entry.id);
  const classIds = classification.entries.map((entry) => entry.id);
  if (JSON.stringify(classIds) !== JSON.stringify(snapshotIds)) {
    throw new Error(snapshotMismatch('classification 的 id 顺序/集合'));
  }

  const seen = new Set<string>();
  const tallies: Record<ClassificationCategory, number> = {
    literal: 0,
    alias: 0,
    'hsl-triplet': 0,
    'runtime-derived-or-protected': 0,
  };
  for (const entry of classification.entries) {
    if (seen.has(entry.id)) {
      throw new Error(`分类登记重复 id: ${entry.id}`);
    }
    seen.add(entry.id);
    if (!CLASSIFICATION_CATEGORIES.includes(entry.category)) {
      throw new Error(`未知分类 ${entry.category}（id=${entry.id}）`);
    }
    tallies[entry.category] += 1;
  }
  for (const category of CLASSIFICATION_CATEGORIES) {
    if (tallies[category] !== classification.categories[category]) {
      throw new Error(
        `分类计数不一致：${category} tally=${tallies[category]} header=${classification.categories[category]}`,
      );
    }
  }
  const sum = CLASSIFICATION_CATEGORIES.reduce(
    (total, category) => total + classification.categories[category],
    0,
  );
  if (sum !== snapshot.count) {
    throw new Error(
      `四类计数之和 ${sum} ≠ snapshot.count ${snapshot.count}（分类必须互斥完备）`,
    );
  }
}

export function assertProtectedNotSemantic(
  classification: ClassificationDocument,
): void {
  for (const [id, rule] of Object.entries(PROTECTED_IDS)) {
    const entry = classification.entries.find((item) => item.id === id);
    if (!entry) {
      throw new Error(`保护值 ${id} 未出现在分类登记`);
    }
    if (entry.protected?.family !== rule.family) {
      throw new Error(`保护值 ${id} 的 family 标记错误`);
    }
    if (rule.mode === 'register-only') {
      if (entry.category !== 'runtime-derived-or-protected') {
        throw new Error(
          `保护值 ${id} 分类应为 runtime-derived-or-protected，实际 ${entry.category}`,
        );
      }
      if (entry.modeledAsSemantic) {
        throw new Error(`保护值 ${id}（register-only）不得进入 semantic 映射`);
      }
      if (SEMANTIC_ROLE_IDS.has(id)) {
        throw new Error(`保护值 ${id}（register-only）出现在 SEMANTIC_ROLES`);
      }
    } else {
      if (!entry.modeledAsSemantic) {
        throw new Error(
          `保护值 ${id}（semantic-modeled）必须进入 semantic 映射——DS-8 依赖新真相源生成它`,
        );
      }
      if (!SEMANTIC_ROLE_IDS.has(id)) {
        throw new Error(
          `保护值 ${id}（semantic-modeled）未出现在 SEMANTIC_ROLES`,
        );
      }
    }
  }
}

export function assertSemanticExemptionsRegistered(
  classification: ClassificationDocument,
): void {
  for (const [id, rule] of Object.entries(SEMANTIC_EXEMPTION_IDS)) {
    const entry = classification.entries.find((item) => item.id === id);
    if (!entry) {
      throw new Error(`豁免色 ${id} 未出现在分类登记`);
    }
    if (!SEMANTIC_ROLE_IDS.has(id)) {
      throw new Error(
        `豁免色 ${id} 未进 semantic 建模——豁免登记的前提是已建模（否则等建模后再登记）`,
      );
    }
    if (entry.modeledAsSemantic !== true) {
      throw new Error(`豁免色 ${id} modeledAsSemantic 应为 true，实际 false`);
    }
    if (!entry.exemption) {
      throw new Error(
        `豁免色 ${id} 已建模但分类登记缺少 exemption 元数据（外部主题不覆盖的语义豁免族）`,
      );
    }
    if (entry.exemption.family !== rule.family) {
      throw new Error(`豁免色 ${id} 的 family 标记错误`);
    }
    if (entry.protected) {
      throw new Error(
        `豁免色 ${id} 同时带 protected 与 exemption——豁免色照常建模，不属加严保护值（只登记不建模）`,
      );
    }
  }
}

export function assertSemanticMatchesSnapshot(
  layers: BuiltLayers,
  snapshot: ColorDefaultsSnapshot,
): void {
  const byId = new Map(snapshot.colors.map((entry) => [entry.id, entry]));
  const resolved = resolvedSemanticValues(layers);
  if (resolved.size !== SEMANTIC_ROLE_IDS.size) {
    throw new Error(
      `semantic 角色数 ${resolved.size} ≠ SEMANTIC_ROLES ${SEMANTIC_ROLE_IDS.size}`,
    );
  }
  for (const [id, value] of resolved) {
    const frozen = byId.get(id);
    if (!frozen) {
      throw new Error(snapshotMismatch(`semantic 角色 ${id} 不在冻结快照中`));
    }
    for (const mode of ['light', 'dark'] as const) {
      const shadowValue = value[mode];
      const frozenValue = frozen[mode];
      if (shadowValue == null || frozenValue == null) {
        throw new Error(
          snapshotMismatch(`semantic.${id} ${mode} 缺值（影子层/快照）`),
        );
      }
      let shadowObj: DtcgColorObject;
      let frozenObj: DtcgColorObject;
      try {
        shadowObj =
          typeof shadowValue === 'string'
            ? toDtcgColorObject(shadowValue)
            : shadowValue;
      } catch {
        throw new Error(
          snapshotMismatch(`semantic.${id} ${mode} 影子层值无法解析: ${String(shadowValue)}`),
        );
      }
      try {
        frozenObj = toDtcgColorObject(frozenValue);
      } catch {
        throw new Error(
          snapshotMismatch(`semantic.${id} ${mode} 快照值无法解析: ${frozenValue}`),
        );
      }
      if (
        shadowObj.colorSpace !== frozenObj.colorSpace ||
        JSON.stringify(shadowObj.components) !== JSON.stringify(frozenObj.components) ||
        shadowObj.alpha !== frozenObj.alpha
      ) {
        throw new Error(
          snapshotMismatch(
            `semantic.${id} ${mode}（影子层 ${JSON.stringify(shadowObj)} vs 快照 ${frozenValue}）`,
          ),
        );
      }
    }
  }
}

export interface StructureIssue {
  code:
    | 'invalid-syntax'
    | 'missing-mode'
    | 'alias-cycle'
    | 'alias-unresolved'
    | 'alias-direction';
  message: string;
}

const COLOR_SPACES = ['srgb', 'hsl'] as const;

const COLOR_SPACE_RANGES: Record<
  (typeof COLOR_SPACES)[number],
  Array<{ min: number; max: number; maxInclusive: boolean }>
> = {
  srgb: [
    { min: 0, max: 1, maxInclusive: true },
    { min: 0, max: 1, maxInclusive: true },
    { min: 0, max: 1, maxInclusive: true },
  ],
  hsl: [
    { min: 0, max: 360, maxInclusive: false },
    { min: 0, max: 100, maxInclusive: true },
    { min: 0, max: 100, maxInclusive: true },
  ],
};

function isValidDtcgColorObject(value: unknown): value is DtcgColorObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!COLOR_SPACES.includes(record.colorSpace as (typeof COLOR_SPACES)[number])) {
    return false;
  }
  if (!Array.isArray(record.components) || record.components.length !== 3) {
    return false;
  }
  const space = record.colorSpace as (typeof COLOR_SPACES)[number];
  const inRange = record.components.every((c, i) => {
    if (typeof c !== 'number' || !Number.isFinite(c)) return false;
    const { min, max, maxInclusive } = COLOR_SPACE_RANGES[space][i];
    return c >= min && (maxInclusive ? c <= max : c < max);
  });
  if (!inRange) return false;
  if (
    record.alpha != null &&
    (typeof record.alpha !== 'number' || record.alpha < 0 || record.alpha > 1)
  ) {
    return false;
  }
  return true;
}

function fileLeaves(file: DtcgFile) {
  return collectLeaves(file);
}

export function validateDtcgSyntax(file: DtcgFile, fileName: string): StructureIssue[] {
  const issues: StructureIssue[] = [];
  try {
    const leaves = fileLeaves(file);
    if (leaves.length === 0) {
      issues.push({
        code: 'invalid-syntax',
        message: `${fileName} 没有任何 $value 叶子`,
      });
    }
    for (const { path, leaf } of leaves) {
      if (path.some((segment) => !TOKEN_NAME_RE.test(segment))) {
        issues.push({
          code: 'invalid-syntax',
          message: `${fileName} 路径 ${path.join('.')} 含非法 token 名`,
        });
      }
      if (leaf.$type !== 'color') {
        issues.push({
          code: 'invalid-syntax',
          message: `${fileName} ${path.join('.')} 的 $type 非法: ${leaf.$type}`,
        });
      }
      if (typeof leaf.$value === 'string') {
        if (leaf.$value.length === 0) {
          issues.push({
            code: 'invalid-syntax',
            message: `${fileName} ${path.join('.')} 缺少 $value`,
          });
        }
        if (!parseAliasPath(leaf.$value)) {
          issues.push({
            code: 'invalid-syntax',
            message: `${fileName} ${path.join('.')} 的 $value 必须是 alias 或标准颜色对象，不能是裸字符串色值`,
          });
        }
      } else if (!isValidDtcgColorObject(leaf.$value)) {
        issues.push({
          code: 'invalid-syntax',
          message: `${fileName} ${path.join('.')} 的 $value 不是合法标准 DTCG 颜色对象`,
        });
      }
    }
  } catch (error) {
    issues.push({
      code: 'invalid-syntax',
      message: `${fileName} DTCG 语法无法遍历: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return issues;
}

export function validateDualModes(semantic: DtcgFile): StructureIssue[] {
  const issues: StructureIssue[] = [];
  for (const [groupName, group] of Object.entries(semantic)) {
    if (groupName.startsWith('$') || !group || typeof group === 'string' || isDtcgLeaf(group)) {
      continue;
    }
    for (const [roleId, modes] of Object.entries(group as DtcgFile)) {
      if (roleId.startsWith('$') || !modes || typeof modes === 'string') continue;
      if (isDtcgLeaf(modes)) {
        issues.push({
          code: 'missing-mode',
          message: `semantic.${groupName}.${roleId} 不是 light/dark 分组`,
        });
        continue;
      }
      const record = modes as DtcgFile;
      for (const mode of ['light', 'dark'] as const) {
        if (!isDtcgLeaf(record[mode])) {
          issues.push({
            code: 'missing-mode',
            message: `semantic.${groupName}.${roleId} 缺少 ${mode}`,
          });
        }
      }
    }
  }
  return issues;
}

export function validateAliasDirection(layers: BuiltLayers): StructureIssue[] {
  const issues: StructureIssue[] = [];
  const files = {
    reference: layers.reference,
    semantic: layers.semantic,
    component: layers.component,
  };

  for (const { path, leaf } of fileLeaves(layers.reference)) {
    if (typeof leaf.$value === 'string' && parseAliasPath(leaf.$value)) {
      issues.push({
        code: 'alias-direction',
        message: `reference.${path.join('.')} 不得使用 alias（reference 只能持有字面量）`,
      });
    }
  }

  for (const { path, leaf } of fileLeaves(layers.semantic)) {
    if (typeof leaf.$value !== 'string') {
      issues.push({
        code: 'alias-direction',
        message: `semantic.${path.join('.')} 必须 alias 到 reference，不能写字面量`,
      });
      continue;
    }
    const alias = parseAliasPath(leaf.$value);
    if (!alias) {
      issues.push({
        code: 'alias-direction',
        message: `semantic.${path.join('.')} 必须 alias 到 reference，不能写字面量`,
      });
      continue;
    }
    const resolved = resolveAlias(files, 'semantic', leaf.$value);
    if (!resolved) {
      issues.push({
        code: 'alias-unresolved',
        message: `semantic.${path.join('.')} 无法解析 ${leaf.$value}`,
      });
      continue;
    }
    if (resolved.file !== 'reference') {
      issues.push({
        code: 'alias-direction',
        message: `semantic.${path.join('.')} 必须落在 reference，实际 ${resolved.file}`,
      });
    }
    if (
      typeof resolved.leaf.$value === 'string' &&
      parseAliasPath(resolved.leaf.$value)
    ) {
      issues.push({
        code: 'alias-cycle',
        message: `semantic.${path.join('.')} 指向的 reference 仍是 alias`,
      });
    }
  }

  for (const { path, leaf } of fileLeaves(layers.component)) {
    if (typeof leaf.$value !== 'string') {
      issues.push({
        code: 'alias-direction',
        message: `component.${path.join('.')} 必须 alias 到 semantic 或 reference，不能写字面量`,
      });
      continue;
    }
    if (!parseAliasPath(leaf.$value)) {
      issues.push({
        code: 'alias-direction',
        message: `component.${path.join('.')} 必须 alias 到 semantic 或 reference，不能写字面量`,
      });
      continue;
    }
    const resolved = resolveAlias(files, 'component', leaf.$value);
    if (!resolved) {
      issues.push({
        code: 'alias-unresolved',
        message: `component.${path.join('.')} 无法解析 ${leaf.$value}`,
      });
      continue;
    }
    if (resolved.file === 'component') {
      issues.push({
        code: 'alias-direction',
        message: `component.${path.join('.')} 解析回 component，违反单向依赖`,
      });
    }
  }
  return issues;
}

export function validateStructure(layers: BuiltLayers): StructureIssue[] {
  return [
    ...validateDtcgSyntax(layers.reference, 'reference'),
    ...validateDtcgSyntax(layers.semantic, 'semantic'),
    ...(fileLeaves(layers.component).length ? validateDtcgSyntax(layers.component, 'component') : []),
    ...validateDualModes(layers.semantic),
    ...validateDualModes(layers.component),
    ...validateAliasDirection(layers),
  ];
}

const RUNTIME_PACKAGE_DIRS = ['apps/desktop', 'apps/mobile', 'packages'];

export const DESIGN_TOKENS_MODULE_ID = '@cindy/design-tokens';

function dependencyHits(pkgJson: Record<string, unknown>, rel: string): string[] {
  const hits: string[] = [];
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkgJson[field];
    if (deps && typeof deps === 'object' && DESIGN_TOKENS_MODULE_ID in deps) {
      hits.push(`${rel}#${field}`);
    }
  }
  return hits;
}

const IMPORT_ENTRY_PATTERNS: readonly RegExp[] = [
  /from\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /(?<![\w$])import\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /(?<![\w$])import\s*\(\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /(?<![\w$])import\.meta\.resolve\s*\(\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /(?<![\w$])require\s*\(\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /(?<![\w$])require\s*\.\s*resolve\s*\(\s*['"`]@cindy\/design-tokens(?:\/[^'"`\s]*)?['"`]/,
  /packages\/design-tokens\/(?:src|dist|build)\//,
];

const SPECIFIER_CONTEXT_RE =
  /(?:\bfrom\s*|(?<![\w$])import\s*\(\s*|(?<![\w$])require\s*\(\s*|(?<![\w$])require\s*\.\s*resolve\s*\(\s*|\bimport\.meta\.resolve\s*\(\s*|\bimport\.meta\.glob\s*\(\s*|\bnew\s+URL\s*\(\s*|(?<![\w$])import\s*(?=['"`]))['"`]([^'"`]+)['"`]/g;

const FS_API_PATH_CONTEXT_RE =
  /(?<![\w$])(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|existsSync|statSync|openSync|open|copyFileSync|renameSync|rmSync|unlinkSync|createReadStream)\s*\(\s*['"`]([^'"`]+)['"`]/g;

const PATH_CONSTRUCTOR_CALL_RE =
  /\b(?:resolve|join)\s*\(([^()]*)\)/g;
const STATIC_STRING_ARG_RE = /['"`]([^'"`]+)['"`]/g;

const SPECIFIER_PREFIX_RE =
  /(?:\bfrom|\bimport\s*\(|\brequire\s*\(|\brequire\s*\.\s*resolve\s*\(|\bimport\.meta\.resolve\s*\(|\bimport\.meta\.glob\s*\(|\bnew\s+URL\s*\(|\bimport|(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|existsSync|statSync|openSync|open|copyFileSync|renameSync|rmSync|unlinkSync|createReadStream)\s*\(|\b(?:resolve|join)\s*\([^()]*$)$/;

export function stripCommentsAndDataStrings(source: string): string {
  const chunks: string[] = [];
  let i = 0;
  const n = source.length;
  let plainStart = 0;
  let lastCodeContext = '';
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      const text = source.slice(plainStart, end);
      chunks.push(text);
      lastCodeContext = (lastCodeContext + text.replace(/\s+/g, ' ')).slice(-256);
    }
  };
  while (i < n) {
    const c = source[i];
    const c2 = source[i + 1];
    if (c === '/' && c2 === '/') {
      flushPlain(i);
      const start = i;
      while (i < n && source[i] !== '\n') i++;
      chunks.push(' '.repeat(i - start));
      plainStart = i;
      continue;
    }
    if (c === '/' && c2 === '*') {
      flushPlain(i);
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(i + 2, n);
      chunks.push(' '.repeat(i - start));
      plainStart = i;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      flushPlain(i);
      const quote = c;
      const open = i;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
      i = Math.min(i + 1, n);
      const str = source.slice(open, i);
      if (SPECIFIER_PREFIX_RE.test(lastCodeContext.trimEnd())) {
        chunks.push(str);
      } else {
        chunks.push(quote + ' '.repeat(Math.max(0, str.length - 2)) + quote);
      }
      plainStart = i;
      continue;
    }
    i++;
  }
  flushPlain(n);
  return chunks.join('');
}

export function relativeSpecifierHitsDesignTokens(
  text: string,
  fileRel: string,
): boolean {
  const dir = posixDirname(fileRel);
  if (
    !text.includes('import') &&
    !text.includes('require') &&
    !text.includes('from') &&
    !text.includes('File') &&
    !text.includes('Sync') &&
    !text.includes('open') &&
    !text.includes('resolve') &&
    !text.includes('join')
  ) {
    return false;
  }
  const codeOnly = stripCommentsAndDataStrings(text);
  const specs: string[] = [];
  for (const match of codeOnly.matchAll(SPECIFIER_CONTEXT_RE)) {
    specs.push(match[1]);
  }
  for (const match of codeOnly.matchAll(FS_API_PATH_CONTEXT_RE)) {
    specs.push(match[1]);
  }
  for (const call of codeOnly.matchAll(PATH_CONSTRUCTOR_CALL_RE)) {
    const args = call[1];
    const statics: string[] = [];
    for (const arg of args.matchAll(STATIC_STRING_ARG_RE)) {
      statics.push(arg[1]);
    }
    if (statics.length > 0) {
      specs.push(statics.join('/'));
    }
  }
  for (const spec of specs) {
    const normalized = spec.replace(/\\+/g, '/');
    if (!normalized.startsWith('.')) continue;
    const resolved = posixNormalize(posixJoin(dir, normalized));
    if (resolved === 'packages/design-tokens' || resolved.startsWith('packages/design-tokens/')) {
      return true;
    }
  }
  return false;
}

export function containsRuntimeImportOfDesignTokens(text: string): boolean {
  if (
    !text.includes('import') &&
    !text.includes('require') &&
    !text.includes('from')
  ) {
    return false;
  }
  const codeOnly = stripCommentsAndDataStrings(text);
  return IMPORT_ENTRY_PATTERNS.some((pattern) => pattern.test(codeOnly));
}

export function findRuntimeImportsOfDesignTokens(repoRoot: string): string[] {
  const hits: string[] = [];
  const skip = new Set(['node_modules', 'dist', 'build', 'coverage', '.git']);

  const visit = (abs: string, rel: string) => {
    const entries = readdirSync(abs, { withFileTypes: true });
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (childRel === 'packages/design-tokens') continue;
        visit(childAbs, childRel);
        continue;
      }
      if (entry.name === 'package.json') {
        const pkg = JSON.parse(readFileSync(childAbs, 'utf8')) as Record<string, unknown>;
        hits.push(...dependencyHits(pkg, childRel));
        continue;
      }
      if (!/\.(ts|tsx|js|mjs|cjs|mts|cts)$/.test(entry.name)) continue;
      const text = readFileSync(childAbs, 'utf8');
      if (
        containsRuntimeImportOfDesignTokens(text) ||
        relativeSpecifierHitsDesignTokens(text, childRel)
      ) {
        hits.push(childRel);
      }
    }
  };

  for (const dir of RUNTIME_PACKAGE_DIRS) {
    visit(join(repoRoot, dir), dir);
  }
  return hits;
}
