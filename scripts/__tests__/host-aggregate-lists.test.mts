import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = (rel: string) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const posixPath = (file: string) => file.replaceAll('\\', '/');

function block(source: string, opens: string[], closes: (line: string, previous: string) => boolean, problems: string[], after = ''): string[] {
  const lines = source.split('\n');
  const from = after ? lines.findIndex(line => line.startsWith(after)) : 0;
  const start = lines.findIndex((line, i) => i >= from && opens.includes(line));
  const end = start < 0 ? -1 : lines.findIndex((line, i) => i > start && closes(line, lines[i - 1]));
  if (end < 0) problems.push(`missing list ${opens.join(' or ')}`);
  return end < 0 ? [] : lines.slice(start + 1, end);
}

function ordered(keys: string[], label: string, problems: string[]) {
  keys.forEach((key, i) => i > 0 && keys[i - 1] >= key && problems.push(`${label} ${key} is out of order or repeated`));
}

function usedTwice(source: string, names: Iterable<string>, problems: string[]) {
  for (const name of names) {
    const uses = source.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
    if (uses !== 2) problems.push(`${name} appears ${uses} times; it belongs on its import and one registration line only`);
  }
}

export function registryProblems(source: string, facade = false): { problems: string[]; families: string[] } {
  const problems: string[] = [];
  const imported = new Set<string>();
  const modules: string[] = [];
  const exported: string[] = [];
  let section = 'imports';
  for (const line of source.split('\n')) {
    if (/^\} from '\.\.?\/hostIpcEntries\//.test(line)) problems.push(`family import or export split over lines: ${line}`);
    const entryImport = /^import \{ ([A-Z0-9_]+_IPC(?:, [A-Z0-9_]+_IPC)*) \} from '\.\.?\/hostIpcEntries\/(\w+)\.js';$/.exec(line);
    const entryExport = /^export \{ [^}]+ \} from '\.\.?\/hostIpcEntries\/(\w+)\.js';$/.exec(line);
    const bareExport = /^export \{ ([^}]*\b[A-Z0-9_]+_IPC\b[^}]*) \};$/.exec(line);
    if (entryImport) {
      if (section !== 'imports') problems.push(`family import ${entryImport[2]} is outside the import block`);
      const names = entryImport[1].split(', ');
      ordered(names, `family import ${entryImport[2]} constant`, problems);
      names.forEach(name => imported.add(name));
      modules.push(entryImport[2]);
    } else if (entryExport) {
      if (section === 'rest') problems.push(`re-export from ${entryExport[1]} is outside the re-export block`);
      section = 'exports';
      exported.push(entryExport[1]);
    } else if (/hostIpcEntries\//.test(line)) {
      problems.push(`unexpected family module reference: ${line}`);
    } else if (bareExport) {
      problems.push(`re-export of ${bareExport[1]} must name its module: export { … } from './hostIpcEntries/<module>.js'`);
    } else if (line !== '' && !(section === 'imports' && /^import .* from '[^']+';$/.test(line))) {
      section = 'rest';
    }
  }
  ordered(modules, 'family import', problems);
  ordered(exported.filter((module, i) => module !== exported[i - 1]), 'family re-export', problems);
  const families: string[] = [];
  if (facade) {
    if (imported.size) problems.push('family contracts belong in a domain');
    return { problems, families };
  }
  for (const line of block(source, ['export const HOST_IPC_FAMILIES: Readonly<Record<string, readonly HostIpcEntry[]>> = {', 'export const families = {'], line => line === '};', problems)) {
    const match = /^ {2}'([a-z0-9-]+)': ([A-Z0-9_]+_IPC),$/.exec(line);
    if (!match) problems.push(`HOST_IPC_FAMILIES has a line that is not a single quoted family registration: ${line}`);
    else if (match[2] !== `${match[1].replace(/-/g, '_').toUpperCase()}_IPC` || !imported.has(match[2])) {
      problems.push(`HOST_IPC_FAMILIES registers ${match[2]} under ${match[1]}`);
    }
    if (match) families.push(match[1]);
  }
  ordered(families, 'HOST_IPC_FAMILIES entry', problems);
  const body = source.split('\n').filter(line => !line.startsWith('export {')).join('\n');
  usedTwice(body, imported, problems);
  return { problems, families };
}

function siblingImports(source: string, problems: string[], familyModules = false): Map<string, string> {
  const owner = new Map<string, string>();
  const modules: string[] = [];
  for (const line of source.split('\n')) {
    if (/^\} from '\.\.?\//.test(line)) problems.push(`family import split over lines: ${line}`);
    const typeOnly = /^import type \{ [^}]+ \} from '\.\.?\/([a-z0-9-]+)\.js';$/.exec(line);
    if (familyModules && typeOnly) problems.push(`family ${typeOnly[1]} imports its types on a separate line; name them with type in its one import line`);
    const match = /^import \{ ([^}]+) \} from '\.\.?\/([a-z0-9-]+)\.js';$/.exec(line);
    if (!match) continue;
    modules.push(match[2]);
    for (const name of match[1].split(',').map(part => part.trim().replace(/^type /, '')).filter(Boolean)) owner.set(name, match[2]);
  }
  ordered(modules, 'family import', problems);
  return owner;
}

function registrations(lines: string[], pattern: RegExp, owner: Map<string, string>, list: string, problems: string[]): string[] {
  const families: string[] = [];
  for (const line of lines) {
    const match = pattern.exec(line);
    const family = match ? owner.get(match[2] ?? match[1]) : undefined;
    if (!match || !family) {
      problems.push(`${list} has a line that is not a single family registration: ${line}`);
      continue;
    }
    if (match[2] && match[1] !== family) problems.push(`${list} registers ${match[2]} under ${match[1]}, not ${family}`);
    families.push(family);
  }
  ordered(families, `${list} entry`, problems);
  return families;
}

export function manifestProblems(source: string, registry: readonly string[], domain = false): { problems: string[]; families: string[] } {
  const problems: string[] = [];
  const owner = siblingImports(source, problems);
  const opens = ['export const families = [', 'export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = [', 'const families = ['];
  const closes = (line: string) => line === '];' || line === '] as const;' || line === '] as const satisfies readonly HostFamilyAssembly[];';
  const families = registrations(block(source, opens, closes, problems), /^ {2}(\w+),$/, owner, 'HOST_FAMILY_ASSEMBLY', problems);
  for (const family of families.filter(name => !registry.includes(name))) problems.push(`HOST_FAMILY_ASSEMBLY module ${family} is not a registered family`);
  if (!domain) checkInlineScopes(source, problems);
  usedTwice(source, owner.keys(), problems);
  return { problems, families };
}

function checkInlineScopes(source: string, problems: string[]) {
  const inline = block(source, ['export const HOST_INLINE_REPLY_SCOPES: readonly HostReplyScopeClaim[] = ['], line => line === '];', problems);
  if (inline.some((line, i) => !/^ {2}[A-Z0-9_]+,$/.test(line) || (i > 0 && inline[i - 1] >= line))) {
    problems.push('HOST_INLINE_REPLY_SCOPES must list one claim per line in sorted order');
  }
}

export function indexProblems(source: string, registry: readonly string[], manifest: readonly string[]): string[] {
  const problems: string[] = [];
  const owner = siblingImports(source, problems, true);
  const inline = registry.filter(family => !manifest.includes(family));
  const imported = [...new Set(owner.values())];
  if (imported.join() !== inline.join()) problems.push(`inline family imports (${imported}) differ from the inline families (${inline})`);
  registrations(block(source, ['const INLINE_HOST_IPC_RESULT_FIELDS: HostIpcResultFields = {'], line => line === '};', problems),
    /^ {2}\.\.\.([A-Z0-9_]+),$/, owner, 'INLINE_HOST_IPC_RESULT_FIELDS', problems);
  const deps = block(source, ['export type HostIpcBindingsDeps ='], (_, previous) => previous.endsWith(';'), problems);
  registrations(deps.map(line => line.replace(/;$/, '')), /^ {2}& (\w+)$/, owner, 'HostIpcBindingsDeps', problems);
  const bound = registrations(block(source, ['  return {'], line => line === '  };', problems, 'export function createHostIpcFamilyBindings('),
    /^ {4}'([a-z0-9-]+)': (\w+)\((?:deps)?\),$/, owner, 'createHostIpcFamilyBindings', problems);
  if (bound.join() !== inline.join()) problems.push(`createHostIpcFamilyBindings binds ${bound}, expected ${inline}`);
  usedTwice(source, owner.keys(), problems);
  for (const family of registry) {
    if (source.split(`'${family}'`).length - 1 > (inline.includes(family) ? 1 : 0)) problems.push(`'${family}' is named outside its registration line`);
  }
  return problems;
}

function scan(registrySource: string, manifestSource: string, indexSource: string): string {
  const registry = registryProblems(registrySource);
  const manifest = manifestProblems(manifestSource, registry.families);
  return [...registry.problems, ...manifest.problems, ...indexProblems(indexSource, registry.families, manifest.families)].join('\n');
}

const REGISTRY = `import { ALPHA_IPC } from './hostIpcEntries/alpha.js';
import { BETA_EXTRA_IPC, BETA_IPC } from './hostIpcEntries/beta.js';
import { GAMMA_IPC } from './hostIpcEntries/gamma.js';
import { HOOK_IPC } from './hostIpcEntries/hook.js';
export { GAMMA_IPC, GAMMA_LIMIT } from './hostIpcEntries/gamma.js';
export type HostIpcEntry = { readonly channel: string };
export const HOST_IPC_FAMILIES: Readonly<Record<string, readonly HostIpcEntry[]>> = {
  'alpha': ALPHA_IPC,
  'beta': BETA_IPC,
  'beta-extra': BETA_EXTRA_IPC,
  'gamma': GAMMA_IPC,
  'hook': HOOK_IPC,
};
`;
const MANIFEST = `import { alphaFamily } from './alpha.js';
import type { HostFamilyAssembly, HostReplyScopeClaim } from './context.js';
import { gammaAssembly } from './gamma.js';
export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = [
  alphaFamily,
  gammaAssembly,
];
export const HOST_INLINE_REPLY_SCOPES: readonly HostReplyScopeClaim[] = [
  A_SCOPE,
  B_SCOPE,
];
`;
const INDEX = `import { BETA_RESULT_FIELDS, betaIpcBindings, type BetaDeps } from './beta.js';
import { BETA_EXTRA_RESULT_FIELDS, betaExtraIpcBindings, type BetaExtraDeps } from './beta-extra.js';
import { HOOK_RESULT_FIELDS, hookIpcBindings } from './hook.js';
const INLINE_HOST_IPC_RESULT_FIELDS: HostIpcResultFields = {
  ...BETA_RESULT_FIELDS,
  ...BETA_EXTRA_RESULT_FIELDS,
  ...HOOK_RESULT_FIELDS,
};
export type HostIpcBindingsDeps =
  & BetaDeps
  & BetaExtraDeps;
export function createHostIpcFamilyBindings(deps: HostIpcBindingsDeps): Record<string, Record<string, HostIpcBinding>> {
  return {
    'beta': betaIpcBindings(deps),
    'beta-extra': betaExtraIpcBindings(deps),
    'hook': hookIpcBindings(),
  };
}
`;
const edit = (source: string, from: string, to: string) => (assert.ok(source.includes(from), `fixture anchor missing: ${from}`), source.replace(from, to));

function domainFiles(directory: string): string[] {
  const files = fs.readdirSync(new URL('../../' + directory + '/', import.meta.url))
    .filter(file => file !== 'index.ts' && file.endsWith('.ts')).sort();
  const exports = files.map(file => {
    const domain = file.slice(0, -3);
    const name = domain.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    return `export { families as ${name} } from './${domain}.js';`;
  });
  assert.equal(read(directory + '/index.ts').trimEnd(), exports.join('\n'));
  return files;
}

test('domain registries and assemblies cover every family exactly once', () => {
  const contracts = 'packages/maker-shared/src/hostIpcDomains';
  const assemblies = 'apps/host/src/assembly/domains';
  const files = domainFiles(contracts);
  assert.deepEqual(domainFiles(assemblies), files);
  const registry = registryProblems(read('packages/maker-shared/src/hostIpcRegistry.ts'), true);
  const manifest = read('apps/host/src/assembly/manifest.ts');
  checkInlineScopes(manifest, registry.problems);
  assert.equal(siblingImports(manifest, registry.problems).size, 0, 'assembly imports belong in a domain');
  const manifestFamilies: string[] = [];
  for (const file of files) {
    const domain = registryProblems(read(contracts + '/' + file));
    const assembly = manifestProblems(read(assemblies + '/' + file), domain.families, true);
    registry.problems.push(...domain.problems, ...assembly.problems);
    registry.families.push(...domain.families);
    manifestFamilies.push(...assembly.families);
  }
  ordered(registry.families.sort(), 'cross-domain contract', registry.problems);
  ordered(manifestFamilies.sort(), 'cross-domain assembly', registry.problems);
  registry.problems.push(...indexProblems(read('apps/host/src/ipc-bindings/index.ts'), registry.families, manifestFamilies));
  assert.deepEqual(registry.problems, []);
});

test('the scan accepts the agreed layouts', () => {
  assert.equal(scan(REGISTRY, MANIFEST, INDEX), '');
  const satisfies = edit(edit(MANIFEST, 'export const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = [', 'const families = ['),
    '  gammaAssembly,\n];', '  gammaAssembly,\n] as const satisfies readonly HostFamilyAssembly[];\n\nexport const HOST_FAMILY_ASSEMBLY: readonly HostFamilyAssembly[] = families;');
  assert.equal(scan(REGISTRY, satisfies, INDEX), '');
  assert.equal(scan(`import { createHash } from 'node:crypto';\n${REGISTRY}`, MANIFEST, edit(INDEX, 'type BetaDeps }', 'type BetaDeps, }')), '');
});

test('the scan reports reordering, split lines, stray uses and single-family logic', () => {
  const alpha = "import { ALPHA_IPC } from './hostIpcEntries/alpha.js';\n";
  const cases: [string, (source: string) => string, RegExp][] = [
    ['registry', s => edit(s, alpha, '').replace('import { HOOK_IPC }', `${alpha}import { HOOK_IPC }`), /family import alpha is out of order/],
    ['registry', s => edit(s, 'import { ALPHA_IPC } from', 'import {\n  ALPHA_IPC,\n} from'), /split over lines/],
    ['registry', s => edit(s, 'BETA_EXTRA_IPC, BETA_IPC', 'BETA_IPC, BETA_EXTRA_IPC'), /constant BETA_EXTRA_IPC is out of order/],
    ['registry', s => edit(s, 'export const HOST_IPC_FAMILIES', `${alpha.replace('import', 'export')}export const HOST_IPC_FAMILIES`), /outside the re-export block/],
    ['registry', s => `${s}export { ALPHA_IPC };\n`, /re-export of ALPHA_IPC must name its module/],
    ['registry', s => edit(s, 'export { GAMMA_IPC', "export { HOOK_LIMIT } from './hostIpcEntries/hook.js';\nexport { GAMMA_IPC"), /family re-export gamma is out of order/],
    ['registry', s => edit(s, "import { ALPHA_IPC } from './hostIpcEntries/alpha.js';", 'import { ALPHA_IPC } from "./hostIpcEntries/alpha.js";'), /unexpected family module reference: import \{ ALPHA_IPC \} from "/],
    ['registry', s => edit(edit(s, "import { HOOK_IPC } from './hostIpcEntries/hook.js';\n", ''), 'export const HOST_IPC_FAMILIES', "import { HOOK_IPC } from './hostIpcEntries/hook.js';\nexport const HOST_IPC_FAMILIES"), /family import hook is outside the import block/],
    ['registry', s => edit(s, 'export const HOST_IPC_FAMILIES: Readonly<', 'export const HOST_IPC_FAMILIES: Partial<'), /missing list export const HOST_IPC_FAMILIES: Readonly</],
    ['registry', s => edit(s, "  'alpha': ALPHA_IPC,", '  alpha: ALPHA_IPC,'), /not a single quoted family registration/],
    ['registry', s => edit(s, "  'alpha': ALPHA_IPC,\n  'beta': BETA_IPC,", "  'beta': BETA_IPC,\n  'alpha': ALPHA_IPC,"), /entry alpha is out of order/],
    ['registry', s => edit(s, "  'gamma': GAMMA_IPC,", "  'gamma': HOOK_IPC,"), /registers HOOK_IPC under gamma/],
    ['registry', s => edit(s, 'export const HOST_IPC_FAMILIES', 'const probe = ALPHA_IPC;\nexport const HOST_IPC_FAMILIES'), /ALPHA_IPC appears 3 times/],
    ['manifest', s => edit(s, '  alphaFamily,\n  gammaAssembly,', '  gammaAssembly,\n  alphaFamily,'), /HOST_FAMILY_ASSEMBLY entry alpha is out of order/],
    ['manifest', s => edit(s, 'export const HOST_INLINE', 'const probe = alphaFamily;\nexport const HOST_INLINE'), /alphaFamily appears 3 times/],
    ['manifest', s => edit(edit(s, 'import { gammaAssembly }', "import { deltaFamily } from './delta.js';\nimport { gammaAssembly }"), '  gammaAssembly,', '  deltaFamily,\n  gammaAssembly,'), /module delta is not a registered family/],
    ['manifest', s => edit(s, '  A_SCOPE,\n  B_SCOPE,', '  B_SCOPE,\n  A_SCOPE,'), /HOST_INLINE_REPLY_SCOPES must list one claim per line/],
    ['index', s => edit(s, 'import { HOOK_RESULT_FIELDS, hookIpcBindings } from', 'import {\n  HOOK_RESULT_FIELDS,\n  hookIpcBindings,\n} from'), /split over lines/],
    ['index', s => edit(s, "import { BETA_RESULT_FIELDS, betaIpcBindings, type BetaDeps } from './beta.js';", "import { BETA_RESULT_FIELDS, betaIpcBindings } from './beta.js';\nimport type { BetaDeps } from './beta.js';"), /family beta imports its types on a separate line/],
    ['index', s => edit(s, '  ...BETA_RESULT_FIELDS,\n  ...BETA_EXTRA_RESULT_FIELDS,', '  ...BETA_EXTRA_RESULT_FIELDS,\n  ...BETA_RESULT_FIELDS,'), /INLINE_HOST_IPC_RESULT_FIELDS entry beta is out of order/],
    ['index', s => edit(s, '  & BetaExtraDeps;', '  & Partial<BetaExtraDeps>;'), /HostIpcBindingsDeps has a line/],
    ['index', s => edit(s, '  & BetaDeps\n', '  & BetaDeps\n\n'), /HostIpcBindingsDeps has a line that is not a single family registration: $/m],
    ['index', s => edit(s, "    'hook': hookIpcBindings(),", "    'hook': { ...hookIpcBindings() },"), /not a single family registration/],
    ['index', s => edit(s, "    'hook': hookIpcBindings(),\n", ''), /binds beta,beta-extra, expected beta,beta-extra,hook/],
    ['index', s => edit(s, "from './hook.js';", 'from "./hook.js";'), /inline family imports \(beta,beta-extra\) differ from the inline families \(beta,beta-extra,hook\)/],
    ['index', s => edit(s, 'export function createHostIpcFamilyBindings(', 'const probe = betaIpcBindings;\nexport function createHostIpcFamilyBindings('), /betaIpcBindings appears 3 times/],
    ['index', s => edit(s, 'export function createHostIpcFamilyBindings(', "const probe = 'alpha';\nexport function createHostIpcFamilyBindings("), /'alpha' is named outside/],
  ];
  for (const [file, mutate, expected] of cases) {
    const pick = (source: string, own: string) => (file === own ? mutate(source) : source);
    assert.match(scan(pick(REGISTRY, 'registry'), pick(MANIFEST, 'manifest'), pick(INDEX, 'index')), expected);
  }
});

test('the plugin delivery chain binds from the plugin domain, never through main.ts, and the runtime owns its slot and target review', () => {
  const host = 'apps/host/src/';
  const main = read(host + 'main.ts');
  assert.doesNotMatch(main, /plugin-invocations|PluginInvocation|pluginInvocations|pluginTargetReview|bindPluginInvocations|provideHostPluginTargetReview/);
  assert.match(main, /\n {4}agentGraph\.autoReview\.setContextResolver\(createHostReviewContextResolver\(\{\n {6}acceptedInput: \(id: string\) => inputQueue\.acceptedInputProvenance\(id\),\n {6}orcaWorkerApproval,\n/);
  assert.equal(main.match(/^const taskWriteAdmission = \{$/gm)?.length, 1);
  const services = main.slice(main.indexOf('const hostWiringServices'));
  assert.match(services, /\btaskWriteAdmission,\n/);
  assert.match(services, /\n {2}get account\(\) \{ return account; \},\n/);
  assert.match(services, /\n {2}get plugins\(\) \{ return plugins; \},\n/);
  assert.match(main, /\nconst pluginMarketRealm = \(\) => account\.realm === 'cn' \|\| account\.realm === 'global' \? account\.realm : resolveHostRegion\(\);\nconst pluginMarketBaseUrl = \(\) => \{\n {2}try \{\n {4}const realm = pluginMarketRealm\(\);\n {4}return readAuthEndpoints\(realm\)\.pluginApiBaseUrl \?\? '';\n {2}\} catch \{ return ''; \}\n\};\n/);

  const wiring = read(host + 'assembly/wave4-wiring.ts');
  assert.match(wiring, /\n {4}bindPluginTaskCreation\(services, input\);\n {4}bindPluginInvocations\(services, \{ plugins: input\.plugins, market: input\.market \}\);\n/);
  assert.deepEqual(['assembly\\wave4-wiring.ts', 'plugins/runtime.ts'].map(posixPath), ['assembly/wave4-wiring.ts', 'plugins/runtime.ts']);
  const sources = fs.readdirSync(new URL(`../../${host}`, import.meta.url), { recursive: true }).map(file => posixPath(String(file)))
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support'));
  const importers = (module: string) => sources.filter(file => read(host + file).includes(module)).sort();
  assert.deepEqual(importers('assembly/plugin-invocations.js'), []);
  assert.deepEqual(importers("from './plugin-invocations.js'"), ['assembly/wave4-wiring.ts']);
  assert.deepEqual(sources.filter(file => /\bprovideHostPluginTargetReview\(/.test(read(host + file))).sort(),
    ['agent/review-context.ts', 'plugins/runtime.ts']);
  assert.deepEqual(sources.filter(file => /\bcreateHostPluginInvocationSlot\(/.test(read(host + file))).sort(),
    ['plugins/pluginInvocationLedgerCore.ts', 'plugins/runtime.ts']);

  const assembly = read(host + 'assembly/plugin-invocations.ts');
  assert.doesNotMatch(assembly, /hostIpcEntries\.js|registerHost\w*\(|setInterval\(|setTimeout\(/);
  assert.match(assembly, /\n {4}return readAuthEndpoints\(account\.realm === 'cn' \|\| account\.realm === 'global' \? account\.realm : resolveHostRegion\(\)\)\n {6}\.pluginApiBaseUrl \?\? '';\n {2}\} catch \{\n {4}return '';\n {2}\}\n/);
  assert.match(assembly, /plugins: \(\) => input\.plugins\(\), writeAdmission: services\.taskWriteAdmission,\n {4}pluginBaseUrl: \(\) => hostPluginMarketBaseUrl\(services\.account\),/);

  const runtime = read(host + 'plugins/runtime.ts');
  assert.doesNotMatch(runtime, /options\.pluginInvocations|pluginInvocations\?:/);
  assert.equal(runtime.match(/createHostPluginInvocationSlot\(\)/g)?.length, 1);
  assert.match(runtime, /\n {4}invocations,\n {4}confirmCompanionAllow:/);
  assert.match(runtime, /\n {6}invocations\.runtimeState\(id, state\);\n/);
  assert.match(runtime, /\n {4}prepareUsage: invocations\.prepareTool,\n/);
  assert.match(runtime, /closed = true;\n {4}options\.cindyVideos\?\.settlement\.stop\(\);\n {4}releaseTargetReview\?\.\(\);\n(?: {4}const (?:errors|finish)\b.+\n){2} {4}const invocationsClosed = finish\(\(\) => invocations\.close\(\)\);\n/);
  assert.match(runtime, /await finish\(\(\) => retiring\);\n {4}await invocationsClosed;\n/);
  assert.match(runtime, /\n {2}const targetReview = \{ attach: \(\) => pipeQueries\.targetReview\.attach\(\) \};\n {2}releaseTargetReview = provideHostPluginTargetReview\(targetReview\);\n {2}options\.cindyVideos\?\.settlement\.start\(\);\n {2}return \{\n/);
  assert.match(runtime, /\n {4}targetReview,\n {4}bindInvocations: \(carrier: HostPluginInvocationRuntimeCarrier\) => current\(\) && invocations\.bind\(carrier\),\n/);
  assert.match(read(host + 'plugins/pluginPipeQueryAssembly.ts'),
    /invocationsCarried: \(\) => deps\.invocations !== undefined && deps\.invocations\.carried\?\.\(\) !== false,/);
});

test('Host plugin usage reporting rides the plugin domain invocation assembly on the signed-in account without main.ts, a desktop hold or session boundary cuts it first, consent file rewrites reset it, and only plugin43 writes feed it', () => {
  const host = 'apps/host/src/';
  const main = read(host + 'main.ts');
  assert.doesNotMatch(main, /usageReporting|UsageReporting|reportRecordedUsage|createHostAnalyticsConsent/);
  const startup = main.slice(main.indexOf('...wave4Wiring.startupSources({'));
  assert.match(startup.slice(0, startup.indexOf('\n    }),\n')), /\n {6}market: pluginMarketApi, /);
  const services = main.slice(main.indexOf('const hostWiringServices'));
  assert.match(services, /\n {2}get accountUser\(\) \{ return accountUser; \},\n/);
  assert.match(services, /\n {2}get currentSessionToken\(\) \{ return currentSessionToken; \},\n/);
  const runtime = read(host + 'plugins/runtime.ts');
  assert.match(runtime, /\n {4}desktopPause = pause;\n {4}options\.cindyVideos\?\.settlement\.stop\(\);\n {4}invocations\.invalidateReporting\(\);\n {4}taskOrigins\.reset\(false\);\n/);
  assert.match(runtime, /\n {4}reportRecordedUsage\(usage: HostPluginRecordedUsage\) \{\n {6}if \(current\(\) && !pausedReason\(\)\) invocations\.reportRecorded\(usage\);\n {4}\},\n/);
  const callers = fs.readdirSync(new URL(`../../${host}`, import.meta.url), { recursive: true }).map(file => posixPath(String(file)))
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
      && /\.reportRecordedUsage\?\.\(/.test(read(host + file)))
    .sort();
  assert.deepEqual(callers, ['agent/wave4/plugin43/taskRoute.ts', 'agent/wave4/plugin43/usage.ts']);
  assert.match(read(host + 'agent/wave4/plugin43/usage.ts'),
    /\n {6}\}\)\.immediate\(\)\);\n {6}if \(recorded\) runtime\.reportRecordedUsage\?\.\(\{ pluginId: instanceId, identity: usage, subjectId: recorded, kind, source: event\.source \}\);\n {6}verify\(\);\n/);
  assert.match(read(host + 'agent/wave4/plugin43/taskRoute.ts'),
    /\n {6}\}\)\.immediate\(\)\);\n {6}runtime\.reportRecordedUsage\?\.\(\{ pluginId: instanceId, identity: usage, subjectId, kind: 'control-point', source: 'user' \}\);\n {6}current\(\);\n/);
  const assembly = read(host + 'assembly/plugin-invocations.ts');
  assert.match(assembly, /\n {6}return createHostPluginUsageReporting\(plugins\.ownerId, \{\n {8}api: source\.api,\n {8}account: source\.account,\n {8}serverRoot: deps\.pluginBaseUrl,\n {8}consent: createHostAnalyticsConsent\(plugins\.profileDir,\n {10}\(\) => isAnalyticsReportingBuild\(hostRuntimeLayout\(\)\.packaged, process\.env\)\),\n {6}\}\);\n/);
  assert.equal(assembly.match(/createHostPluginUsageReporting\(/g)?.length, 1);
  assert.match(assembly, /\n {4}\.\.\.\(input\.market \? \{ usageReporting: \{ api: input\.market, account: \(\) => \(\{\n {6}authenticated: services\.account\.authenticated, userId: services\.accountUser\?\.id \?\? null, realm: services\.account\.realm,\n {6}organizationId: services\.accountUser\?\.orgId \?\? null, token: services\.currentSessionToken,\n {4}\}\) \} \} : \{\}\),\n/);
  assert.match(assembly, /\n {6}\}\);\n {4}\},\n {4}sessionInvalidated: onAppSessionInvalidated,\n {4}deviceName: hostname\(\),\n/);
  assert.equal(assembly.match(/sessionInvalidated: /g)?.length, 1);
  const reporting = read(host + 'plugins/pluginUsageReportingCore.ts');
  assert.match(reporting, /\n {2}const file = join\(profileDir, 'analytics-settings\.json'\);\n {2}const store = createAnalyticsPreferenceStore\(\(\) => file, silent\);\n/);
  assert.match(reporting, /\n {6}return scope === null \|\| consent === null \? null : JSON\.stringify\(\[scope, consent\]\);\n/);
  assert.doesNotMatch(reporting, /setInterval\(|setTimeout\(|readFileSync|keytar|safeStorage/);
});
