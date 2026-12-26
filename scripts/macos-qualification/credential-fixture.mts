import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { build } from 'esbuild';

const bindings = {
  'claude-auth': ['readClaudeSubscriptionState'], 'chromium-readiness': ['createHostChromiumProbe'],
  'native-codec': ['createNativeCredentialCodec'], 'snapshot-codec': ['invokeSnapshotCodec'],
  'chromium-proxy': ['createChromiumProxyHelper'], power: ['createHostPowerMonitor'],
  'browser-open': ['openSystemBrowser'], 'linux-keyring': ['readLinuxKeyringSecret'],
} as const;
export type Binding = keyof typeof bindings;
export const requiredBindings = Object.keys(bindings) as Binding[];

function declarations(file: string, names: string[]) {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<string, string>();
  let statements = source.statements;
  function visit(node: ts.Node) {
    if (ts.isBlock(node) && node.statements.some(s => ts.isFunctionDeclaration(s) && s.name?.text === 'performAuthRefresh')) {
      statements = node.statements;
    } else ts.forEachChild(node, visit);
  }
  visit(source);
  for (const node of statements) {
    const name = ts.isFunctionDeclaration(node) ? node.name?.text
      : ts.isVariableStatement(node) ? node.declarationList.declarations[0].name.getText(source) : '';
    if (name && names.includes(name)) found.set(name, node.getText(source).replace(/^export /, ''));
  }
  assert.equal(found.size, names.length);
  return names.map(name => found.get(name)).join('\n');
}

function loadMainAuth(file: string) {
  const main = '../../apps/host/src/main.ts';
  const body = declarations(main, ['authClosed', 'authRefreshFlight', 'authRefreshEpoch', 'refreshTimer', 'invalidation', 'deletionFlight',
    'MAX_TIMER_DELAY_MS', 'DUE_ACCESS_TOKEN_RENEWAL_DELAY_MS', 'refreshAuthSession', 'clearAuthRefreshTimer', 'scheduleAuthRefresh',
    'deferAuthRefresh', 'armAuthRefreshTimer', 'performAuthRefresh', 'invalidateHostSession', 'endAuthRefreshes', 'projectAuthState']);
  const boundary = declarations('../../apps/host/src/agent/owner-boundary.ts', ['recoveryRequired', 'activeOwnerBoundaries', 'localTransitions', 'runOwnerBoundary']);
  const observe = `const originalInvalidate = invalidateHostSession;
    invalidateHostSession = reason => { reasons.push(reason); return originalInvalidate(reason); };`;
  const fixture = readFileSync(file, 'utf8');
  const marker = '  return { request: serverApi';
  assert(fixture.includes(marker));
  return fixture.replace(marker, () => [body, boundary, observe, declarations(main, ['serverApi']), marker].join('\n'));
}

export async function bundleCredentialFixture(outfile: string, omit?: Binding) {
  const required = requiredBindings;
  const seen = new Set<string>();
  const replacements = new Map(required.filter(name => name !== omit).map(name => [name, bindings[name]]));
  const built = await build({ entryPoints: [path.join(import.meta.dirname, 'credential-scenario.mts')], outfile,
    platform: 'node', format: 'esm', target: 'node22', bundle: true, write: false, metafile: true, logLevel: 'silent',
    plugins: [{ name: 'qualification-only', setup(builder) {
      builder.onLoad({ filter: /main-auth-fixture\.mts$/ }, args => ({ contents: loadMainAuth(args.path), loader: 'ts' }));
      builder.onResolve({ filter: /.*/ }, args => {
        if (args.path === './outbound.mjs' && args.importer.endsWith('/server-api.ts')) return { path: 'loopback', namespace: 'transport' };
        if (args.path === 'node:child_process' || args.path === 'child_process') return { path: 'child', namespace: 'no-exec' };
        const name = path.basename(args.path).replace(/\.(ts|m?js)$/, '') as Binding;
        if (!Object.hasOwn(bindings, name)) return;
        if (!replacements.has(name)) return { path: args.path, external: true };
        seen.add(name);
        return { path: name, namespace: 'synthetic-probe' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'transport' }, () => ({ contents: `
        export const hostOutbound = { outboundFetch(url, init, admit) {
          if (new URL(url).hostname !== '127.0.0.1') throw new Error('Loopback required');
          admit(); return fetch(url, init);
        } };` }));
      builder.onLoad({ filter: /.*/, namespace: 'no-exec' }, () => ({
        contents: 'export function execFile(){throw new Error("Child process forbidden")}\nexport function spawnSync(){throw new Error("Child process forbidden")}',
      }));
      builder.onLoad({ filter: /.*/, namespace: 'synthetic-probe' }, args => ({
        contents: bindings[args.path as Binding].map(key =>
          'export function ' + key + '(){throw new Error("qualification port: ' + key + '")}').join('\n'),
      }));
    } }] });
  for (const name of required) assert(seen.has(name), 'Unbound startup port: ' + name);
  const external = Object.values(built.metafile.outputs).flatMap(output => output.imports).filter(dep => dep.external);
  for (const { path: name } of external) assert(/^node:(assert\/strict|async_hooks|buffer|crypto|string_decoder|events|fs(\/promises)?|http|module|os|path|url|util|zlib|sqlite)$/.test(name),
    'Unapproved fixture dependency: ' + name);
  return built.outputFiles[0].contents;
}
