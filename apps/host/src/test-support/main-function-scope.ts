import fs from 'node:fs';
import ts from 'typescript';

const mainSource = ts.createSourceFile(
  'main.ts', fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true,
);

function findFunction(name: string, node: ts.Node = mainSource): ts.FunctionDeclaration | undefined {
  if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node;
  return ts.forEachChild(node, child => findFunction(name, child));
}

function inert(): unknown {
  const value: unknown = new Proxy(function inertBinding() {}, {
    get: (target, key) => key === 'then' ? undefined
      : key === Symbol.toPrimitive ? () => ''
      : key === 'prototype' ? Reflect.get(target, key) : value,
    set: () => true,
    apply: () => value,
    construct: () => value as object,
  });
  return value;
}

export function runMainFunctions<Exports>(names: readonly string[], state: Record<string, unknown>): Exports {
  const declarations = names.map(name => {
    const found = findFunction(name);
    if (!found) throw new Error(`main.ts no longer declares ${name}`);
    return found.getText(mainSource);
  });
  const { outputText } = ts.transpileModule(declarations.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, alwaysStrict: false },
  });
  const unused = inert();
  const scope = new Proxy(state, {
    has: (_target, key) => typeof key === 'string' && !names.includes(key) && (key in state || !(key in globalThis)),
    get: (target, key) => typeof key !== 'string' ? undefined : key in target ? target[key] : unused,
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  return new Function('scope', `with (scope) {\n${outputText}\nreturn { ${names.join(', ')} };\n}`)(scope) as Exports;
}
