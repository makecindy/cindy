import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import ts from 'typescript';

it('owns worker attention in the sidebar root across collapsed-view unmounts', () => {
  const source = readFileSync(resolve(__dirname, '../features/cc-agent/CCAgentSidebarUpper.tsx'), 'utf8');
  const start = source.indexOf('export function CCAgentSidebarUpper()');
  const end = source.indexOf('function ExpandedView(', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(source.slice(start, end)).toContain('useOrcaWorkerAttentionWatcher(sessionsHook.sessions, activeSessionId);');
  expect(source.slice(end)).not.toContain('useOrcaWorkerAttentionWatcher(');
});

it('passes unfiltered local and remote metadata to notification dispatch', () => {
    const filename = resolve(__dirname, '../features/cc-agent/SessionNotificationProvider.tsx');
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const metadataSources: string[] = [];
    const props = new Map<string, string>();
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'findSessionNotificationSession'
        && ts.isArrayLiteralExpression(node.arguments[1])) {
        metadataSources.push(...node.arguments[1].elements.map(element => element.getText(source)));
      }
      if (ts.isPropertyAssignment(node)) {
        props.set(node.name.getText(source), node.initializer.getText(source));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(props.get('allSessionsForNotification')).toBe('allSessionsForAttentionRaw');
    expect(metadataSources).toContain('allSessionsForNotificationRef.current');
    expect(metadataSources).toContain('remoteProjectsStore.getMergedRemoteSessions()');
  });
