import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');

function parse(rel) {
  const file = path.join(root, rel);
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
}

function interfaceMembers(rel, name) {
  const members = new Set();
  const visit = node => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
      for (const member of node.members) if (member.name) members.add(member.name.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(rel));
  assert.ok(members.size > 0, `${name} not found in ${rel}`);
  return members;
}

function constructorBag(node) {
  const argument = node.arguments?.[0];
  if (argument && ts.isCallExpression(argument) && ts.isIdentifier(argument.expression)
    && argument.expression.text === 'explicitPorts' && argument.arguments.length === 1) return argument.arguments[0];
  return argument;
}

function constructorKeys(sf, ctor) {
  const found = [];
  const visit = node => {
    const bag = ts.isNewExpression(node) ? constructorBag(node) : undefined;
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === ctor
      && bag && ts.isObjectLiteralExpression(bag)) {
      const keys = [];
      const spreads = [];
      const collect = (object) => {
        for (const property of object.properties) {
          if (!ts.isSpreadAssignment(property)) { keys.push(property.name.getText(sf)); continue; }
          let expression = property.expression;
          while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
          if (ts.isConditionalExpression(expression)) {
            for (const branch of [expression.whenTrue, expression.whenFalse]) {
              if (ts.isObjectLiteralExpression(branch)) collect(branch);
              else spreads.push(branch.getText(sf));
            }
          } else {
            spreads.push(expression.getText(sf));
          }
        }
      };
      collect(bag);
      found.push({ keys, spreads });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.equal(found.length, 1, `expected one new ${ctor}({...}) in runtime.ts`);
  return found[0];
}

const TYPED_SPREADS = new Set(['options.mcpRuntime.codexDeps', 'options.codexRuntime?.deps', 'options.mcpRuntime.piDeps',
  'claudeModelResolvers', 'codexModelResolvers', 'piModelResolvers',
  'PORTS_ONLY_CODEX_READS', 'PORTS_ONLY_PI_READS', 'PORTS_ONLY_CLAUDE_READS',
  'PORTS_ONLY_CLAUDE_AND_PI_READ', 'PORTS_ONLY_CLAUDE_AND_CODEX_READ', 'codexRuntimePorts']);

test('every key the Host hands an engine or Maker exists in the maker-core dependency types', () => {
  const runtime = parse('apps/host/src/agent/runtime.ts');
  const agentDeps = interfaceMembers('packages/maker-core/src/agents/base-agent.ts', 'AgentDeps');
  const makerDeps = interfaceMembers('packages/maker-core/src/maker.ts', 'MakerDeps');
  for (const [ctor, allowed] of [['ClaudeCodeAgent', agentDeps], ['CodexAgent', agentDeps], ['PiAgent', agentDeps], ['Maker', makerDeps]]) {
    const { keys, spreads } = constructorKeys(runtime, ctor);
    assert.deepEqual(keys.filter(key => !allowed.has(key)), [], `${ctor} receives keys maker-core never reads`);
    assert.deepEqual(spreads.filter(spread => !TYPED_SPREADS.has(spread)), [], `${ctor} spreads an untyped bundle`);
  }
});

