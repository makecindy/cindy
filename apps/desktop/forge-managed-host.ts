import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CallExpression, Identifier, Node, Symbol as Binding } from 'typescript';
import { checksumPin, readReleaseFile, verifyHostRelease, type ReleasePin, type ReleaseTarget } from './src/main/releaseHandoverCore';

export function desktopTargetVersion(packageVersion: string, override: string | undefined) {
  return { version: override || packageVersion, packager: override ? { appVersion: override } : {} };
}

export function desktopMain(resources: string, extract: typeof import('@electron/asar').extractFile) {
  const archive = path.join(resources, 'app.asar');
  const { main } = JSON.parse(extract(archive, 'package.json').toString('utf8'));
  requirePin(main === '.vite/build/index.js');
  const entry = extract(archive, path.join('.vite', 'build', 'index.js'));
  // Vite can emit a facade containing only side-effect imports. Follow its
  // unique main chunk, never a matching filename found by scanning the ASAR.
  const code = entry.toString('utf8').trim();
  if (!/^(?:"use strict";|'use strict';)?\s*(?:require\((["'])[\w./:@-]+\1\);\s*)+$/.test(code)) return entry;
  const chunks = [...code.matchAll(/require\(["']\.\/(index-[\w-]+\.js)["']\)/g)];
  requirePin(chunks.length === 1);
  return extract(archive, path.join('.vite', 'build', chunks[0][1]));
}

export function managedHostBuild(raw: string | undefined) {
  if (!raw) return;
  const { root, publicKey, commit } = JSON.parse(raw);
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
  return { root: root as string, pin: { sha256, commit, modules: process.versions.modules } };
}

export async function stageManagedHost(build: ReturnType<typeof managedHostBuild>, resources: string,
  target: ReleaseTarget, mainBundle: () => Buffer) {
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
  await fs.promises.cp(root, destination, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  await verifyHostRelease(fs, destination, target, pin);
}

function requirePin(value: unknown): asserts value {
  if (!value) throw new Error('Invalid Desktop release pin');
}

export async function verifyDesktopReleasePin(bundle: Buffer, pin: ReleasePin) {
  const ts = (await import('typescript')).default;
  const source = ts.createSourceFile('index.js', bundle.toString('utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const options = { noResolve: true, noLib: true, allowJs: true, types: [] };
  const program = ts.createProgram([source.fileName], options, {
    getSourceFile: name => name === source.fileName ? source : undefined,
    getDefaultLibFileName: () => '', writeFile: () => {}, getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', fileExists: () => false, readFile: () => undefined,
  });
  requirePin(!program.getSyntacticDiagnostics().length);
  const checker = program.getTypeChecker();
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
  requirePin(launches.length === 1);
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
