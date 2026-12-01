import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lifecyclePayloadForPlugin,
  retainedToolResultText,
  shrinkLongestString,
} from '../tool-lifecycle.js';

/**
 * The Pi bridge embeds these functions into a template string by `.toString()`
 * (`cindy-bridge-source.ts`). Inside that template they lose this module's scope:
 * every free identifier they reference must be re-declared beside them under the
 * SAME name, or the extension throws `ReferenceError` on the first path that
 * reaches it. Unit tests here never see it (module scope is intact), so this
 * guard makes the contract mechanical instead of a comment.
 */
const EMBEDDED = { lifecyclePayloadForPlugin, retainedToolResultText, shrinkLongestString };

const JS_GLOBALS = new Set([
  'Array', 'Boolean', 'Date', 'Error', 'Infinity', 'Int32Array', 'JSON', 'Map', 'Math',
  'NaN', 'Number', 'Object', 'Promise', 'RegExp', 'Set', 'String', 'Symbol', 'TypeError',
  'Uint8Array', 'console', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'process',
  'undefined',
]);

/** Identifiers a function references but does not declare itself (value positions only). */
function freeIdentifiers(fn: { toString(): string }): string[] {
  // Type positions vanish in the transpiled output, so what remains is all value references.
  const js = ts.transpileModule(`(${fn.toString()})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const file = ts.createSourceFile('probe.js', js, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const statement = file.statements[0] as ts.ExpressionStatement;
  const body = (statement.expression as ts.ParenthesizedExpression).expression as ts.Node;
  const declared = new Set<string>();
  const referenced = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const parent = node.parent as ts.Node;
      const isDeclarationName =
        (ts.isParameter(parent) || ts.isVariableDeclaration(parent) ||
          ts.isBindingElement(parent) || ts.isFunctionDeclaration(parent)) &&
        (parent as { name?: ts.Node }).name === node;
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) &&
          parent.name === node);
      if (isDeclarationName) declared.add(node.text);
      else if (!isPropertyName) referenced.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return [...referenced].filter((name) => !declared.has(name)).sort();
}

function bridgeSource(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(resolve(here, '../../pi/cindy-bridge-source.ts'), 'utf8');
}

describe('Pi bridge embeds self-contained functions', () => {
  it('every free identifier of an embedded function is declared in the bridge under the same name', () => {
    const source = bridgeSource();
    const declaredInBridge = new Set<string>();
    for (const m of source.matchAll(/\b(?:const|let|function)\s+([A-Za-z_$][\w$]*)/g)) declaredInBridge.add(m[1]);
    for (const m of source.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)\.toString\(\)\s*\}/g)) declaredInBridge.add(m[1]);

    const unresolved: Record<string, string[]> = {};
    for (const [name, fn] of Object.entries(EMBEDDED)) {
      const free = freeIdentifiers(fn).filter(
        (id) => id !== name && !JS_GLOBALS.has(id) && !(id in EMBEDDED),
      );
      const missing = free.filter((id) => !declaredInBridge.has(id));
      if (missing.length > 0) unresolved[name] = missing;
    }
    expect(unresolved).toEqual({});
  });

  it('embeds every function the payload builder calls', () => {
    const source = bridgeSource();
    for (const name of Object.keys(EMBEDDED)) {
      expect(source).toContain(`\${${name}.toString()}`);
    }
  });

  it('a result over budget only through its input still reaches the plugin as a preview', () => {
    const data = {
      sessionId: 's1', toolCallId: 'c1', toolName: 'Write', phase: 'result',
      args: {},
      input: { file_path: '/tmp/big.txt', content: 'x'.repeat(1_200_000) },
      result: { content: [{ type: 'text', text: 'ok' }] },
    };
    const payload = lifecyclePayloadForPlugin(data) as { data: Record<string, unknown>; retained?: unknown };
    expect(JSON.stringify(payload).length).toBeLessThan(8_388_608);
    // A preview reached the plugin: the round-trip is still there, its `input` bounded, the result intact.
    expect(payload.data.toolName).toBe('Write');
    expect(JSON.stringify(payload.data.input).length).toBeLessThan(4_100);
    expect(payload.data.result).toEqual(data.result);
    expect(payload.retained).toBeUndefined();
  });
});
