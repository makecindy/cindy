import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

const source = ts.createSourceFile('screen.tsx', readFileSync('app/devices/[deviceId].tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let hookOptions: ts.ObjectLiteralExpression | undefined;
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useSessionListActions'
    && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
    hookOptions = node.arguments[0];
  }
  ts.forEachChild(node, visit);
}
visit(source);

it('feeds the device page schedule index into the mark-read menu eligibility', () => {
  const reader = hookOptions?.properties.find((property) => ts.isPropertyAssignment(property)
    && property.name.getText(source) === 'getCachedUnreadRunIds') as ts.PropertyAssignment | undefined;
  expect(reader, 'the device page passes getCachedUnreadRunIds to useSessionListActions').toBeDefined();
  const scheduleIndex = new Map([['task-with-run', { scheduleId: 'schedule', unreadRunIds: ['run-1'] }]]);
  const transpiled = ts.transpile(`(${reader!.initializer.getText(source)})`).replace(/^"use strict";\s*/, '').trim();
  const read = new Function('scheduleIndex', `return ${transpiled}`)(scheduleIndex) as (sessionId: string) => readonly string[];
  expect(read('task-with-run')).toEqual(['run-1']);
  expect(read('task-without-run')).toEqual([]);
});
