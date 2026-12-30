import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CallExpression, Identifier, Node, Program, SourceFile, Symbol as Binding } from 'typescript';
import type { PackagedHandover } from './src/main/hostHandoverSwitchCore';
import { checksumPin, embeddedHostExclusions, readReleaseFile, verifyHostRelease, type ReleasePin, type ReleaseTarget } from './src/main/releaseHandoverCore';

export type DesktopMainBundle = {
  entry: Buffer;
  readChunk: (specifier: string) => Buffer;
};

export function desktopTargetVersion(packageVersion: string, override: string | undefined) {
  return { version: override || packageVersion, packager: override ? { appVersion: override } : {} };
}

function resolveMainChunkPath(specifier: string) {
  requirePin(specifier.startsWith('./') && !/[\\\0?#]/.test(specifier) && !specifier.split('/').includes('..'));
  const normalized = path.posix.normalize(path.posix.join('.vite/build', specifier));
  requirePin(normalized.startsWith('.vite/build/') && normalized !== '.vite/build/');
  return path.join(...normalized.split('/'));
}

export function desktopMain(resources: string, extract: typeof import('@electron/asar').extractFile): DesktopMainBundle {
  const archive = path.join(resources, 'app.asar');
  const { main } = JSON.parse(extract(archive, 'package.json').toString('utf8'));
  requirePin(main === '.vite/build/index.js');
  return {
    entry: extract(archive, path.join('.vite', 'build', 'index.js')),
    readChunk: specifier => extract(archive, resolveMainChunkPath(specifier)),
  };
}

const PACKAGED_HANDOVERS: readonly PackagedHandover[] = ['off', 'on', 'stop'];

export function managedHostBuild(raw: string | undefined) {
  if (!raw) return;
  const { root, publicKey, commit, handover = 'off' } = JSON.parse(raw);
  if (!PACKAGED_HANDOVERS.includes(handover)) throw new Error('Unknown managed Host switch default');
  if (!path.isAbsolute(root) || fs.realpathSync.native(root) !== root ||
      !path.isAbsolute(publicKey) || fs.realpathSync.native(publicKey).startsWith(root + path.sep))
    throw new Error('Managed Host requires an independent release verification key');
  const pem = readReleaseFile(fs, publicKey, 4096).toString('ascii');
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected a public release key');
  const key = createPublicKey(pem);
  const sha256 = checksumPin(fs, root);
  const signature = readReleaseFile(fs, root + '.sig', 64);
  if (key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from('cindy-managed-host-v1\n' + sha256 + '\n'), key, signature))
    throw new Error('Invalid managed Host signature');
  return { root: root as string, handover: handover as PackagedHandover, pin: { sha256, commit, modules: process.versions.modules } };
}

export function assertOpenToOtherUsers(root: string) {
  if (process.platform === 'win32') return;
  const blocked: string[] = [];
  const pending = [root];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const needed = stat.isDirectory() || stat.mode & 0o100 ? 0o555 : 0o444;
    if ((stat.mode & needed) !== needed)
      blocked.push(`${path.relative(root, file) || '.'} (${(stat.mode & 0o777).toString(8)})`);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) pending.push(path.join(file, name));
  }
  if (blocked.length) throw new Error(`Other users cannot open ${blocked.length} entries in ${root}: ${blocked.sort().slice(0, 20).join(', ')}`);
}

export async function stageManagedHost(build: ReturnType<typeof managedHostBuild>, resources: string,
  target: ReleaseTarget, mainBundle: () => Buffer | DesktopMainBundle) {
  if (!build) return;
  const { root, pin } = build;
  const output = fs.realpathSync.native(resources);
  const destination = path.join(output, 'cindy-host');
  const metadata = readReleaseFile(fs, path.join(output, 'cindy-source.json'));
  if (JSON.parse(metadata.toString('utf8')).sourceCommit !== pin.commit ||
      destination.startsWith(root + path.sep) ||
      fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Unexpected managed Desktop build');
  await verifyDesktopReleasePin(mainBundle(), pin);
  await verifyHostRelease(fs, root, target, pin);
  const excluded = new Set(embeddedHostExclusions(target.platform).map(name => path.join(root, name)));
  await fs.promises.cp(root, destination, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
    filter: source => !excluded.has(source) });
  assertOpenToOtherUsers(destination);
  await verifyHostRelease(fs, destination, { ...target, embedded: true }, pin);
}

function requirePin(value: unknown): asserts value {
  if (!value) throw new Error('Invalid Desktop release pin');
}

type TypeScriptApi = typeof import('typescript');

function parseJsProgram(ts: TypeScriptApi, fileName: string, bundle: Buffer) {
  const source = ts.createSourceFile(fileName, bundle.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const options = { noResolve: true, noLib: true, allowJs: true, types: [] };
  const program = ts.createProgram([source.fileName], options, {
    getSourceFile: name => name === source.fileName ? source : undefined,
    getDefaultLibFileName: () => '', writeFile: () => {}, getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', fileExists: () => false, readFile: () => undefined,
  });
  requirePin(!program.getSyntacticDiagnostics().length);
  return { source, program };
}

function findLaunchCalls(ts: TypeScriptApi, source: SourceFile) {
  const launches: CallExpression[] = [];
  function find(node: Node) {
    if (ts.isCallExpression(node) && (node.arguments.length === 3 || node.arguments.length === 4)) {
      const launch = node.arguments[2];
      if (ts.isObjectLiteralExpression(launch)) {
        const fields = new Set(launch.properties.map(p => p.name?.getText(source)));
        if (['platform', 'arch', 'region', 'version', 'resources', 'executable', 'packaged',
          'custom', 'reset', 'api', 'unused', 'result'].every(key => fields.has(key))) launches.push(node);
      }
    }
    ts.forEachChild(node, find);
  }
  find(source);
  return launches;
}

function requireShimSpecifiers(ts: TypeScriptApi, source: SourceFile) {
  const specifiers: string[] = [];
  for (let i = 0; i < source.statements.length; i++) {
    const stmt = source.statements[i];
    if (!ts.isExpressionStatement(stmt)) return undefined;
    if (i === 0 && ts.isStringLiteral(stmt.expression) && stmt.expression.text === 'use strict') continue;
    const expr = stmt.expression;
    if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression) || expr.expression.text !== 'require' ||
        expr.arguments.length !== 1 || !ts.isStringLiteral(expr.arguments[0])) return undefined;
    specifiers.push(expr.arguments[0].text);
  }
  return specifiers;
}

function localChunkSpecifiers(specifiers: string[]) {
  const locals = new Set<string>();
  for (const specifier of specifiers) {
    requirePin(specifier.length > 0 && !/[\\\0?#]/.test(specifier) && !specifier.startsWith('/'));
    if (specifier.startsWith('.')) {
      resolveMainChunkPath(specifier);
      locals.add(specifier);
    } else {
      requirePin(!specifier.split('/').includes('..'));
      requirePin(specifier.startsWith('node:') || !specifier.includes(':'));
    }
  }
  return [...locals];
}

export async function verifyDesktopReleasePin(bundle: Buffer | DesktopMainBundle, pin: ReleasePin) {
  const ts = (await import('typescript')).default;
  const entry = Buffer.isBuffer(bundle) ? bundle : bundle.entry;
  let { source, program } = parseJsProgram(ts, 'index.js', entry);
  let launches = findLaunchCalls(ts, source);
  if (!Buffer.isBuffer(bundle) && !launches.length) {
    const specifiers = requireShimSpecifiers(ts, source);
    if (specifiers) {
      const localChunks = localChunkSpecifiers(specifiers);
      requirePin(localChunks.length > 0);
      let selected: { source: SourceFile; program: Program; launches: CallExpression[] } | undefined;
      for (const specifier of localChunks) {
        const parsed = parseJsProgram(ts, specifier.slice(2), bundle.readChunk(specifier));
        const chunkLaunches = findLaunchCalls(ts, parsed.source);
        if (chunkLaunches.length) {
          requirePin(!selected);
          selected = { ...parsed, launches: chunkLaunches };
        } else {
          const shim = requireShimSpecifiers(ts, parsed.source);
          if (shim) requirePin(localChunkSpecifiers(shim).length === 0);
        }
      }
      requirePin(selected);
      source = selected.source;
      program = selected.program;
      launches = selected.launches;
    }
  }
  requirePin(launches.length === 1);
  const checker = program.getTypeChecker();
  const call = launches[0];
  const verifier = checker.getSymbolAtLocation(call.expression);
  const fn = verifier?.valueDeclaration;
  requirePin(fn && ts.isFunctionDeclaration(fn) &&
    (fn.parameters.length === 3 || fn.parameters.length === 4) &&
    call.arguments.length <= fn.parameters.length && fn.body);
  const parameter = checker.getSymbolAtLocation(fn.parameters[1].name);
  function verifiesCommit(node: Node): boolean {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'sourceCommit' &&
        ts.isPropertyAccessExpression(node.right) && node.right.name.text === 'commit' &&
        parameter && checker.getSymbolAtLocation(node.right.expression) === parameter) return true;
    return !!ts.forEachChild(node, child => verifiesCommit(child) || undefined);
  }
  requirePin(verifiesCommit(fn.body));
  const allowedReferences = new Set<Identifier>();
  const bindings = new Set<Binding>();
  let value = call.arguments[1];
  while (ts.isIdentifier(value) || ts.isConditionalExpression(value)) {
    if (ts.isConditionalExpression(value)) {
      const test = value.condition;
      requirePin(ts.isBinaryExpression(test) && ts.isTypeOfExpression(test.left) &&
        ts.isIdentifier(test.left.expression) && ts.isStringLiteral(test.right) &&
        ((test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && test.right.text === 'undefined') ||
          (test.operatorToken.kind === ts.SyntaxKind.GreaterThanToken && test.right.text === 'u')) &&
        value.whenTrue.kind === ts.SyntaxKind.NullKeyword &&
        ts.isIdentifier(value.whenFalse) && test.left.expression.text === value.whenFalse.text);
      allowedReferences.add(test.left.expression);
      value = value.whenFalse;
    }
    requirePin(ts.isIdentifier(value));
    const symbol = checker.getSymbolAtLocation(value);
    requirePin(symbol && !bindings.has(symbol) && symbol.declarations?.length === 1);
    const declaration = symbol.declarations[0];
    requirePin(ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
      declaration.initializer && declaration.end <= value.pos);
    bindings.add(symbol);
    allowedReferences.add(value);
    allowedReferences.add(declaration.name);
    value = declaration.initializer;
  }
  requirePin(ts.isObjectLiteralExpression(value) && value.properties.length === 3);
  const expected = new Map(Object.entries(pin));
  for (const prop of value.properties) {
    requirePin(ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      ts.isStringLiteral(prop.initializer) && expected.get(prop.name.text) === prop.initializer.text);
    expected.delete(prop.name.text);
  }
  requirePin(!expected.size);

  const names = new Set([...allowedReferences].map(arg => arg.text));
  function checkReferences(node: Node) {
    if (ts.isIdentifier(node) && names.has(node.text) && !allowedReferences.has(node)) {
      if ((ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node) return;
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      requirePin(!symbol || !bindings.has(symbol));
    }
    ts.forEachChild(node, checkReferences);
  }
  checkReferences(source);
}
