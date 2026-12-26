import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import ts from 'typescript';

it('keeps worker attention in the session provider when the sidebar unmounts', () => {
  const provider = readFileSync(resolve(__dirname, '../features/cc-agent/SessionNotificationProvider.tsx'), 'utf8');
  const sidebar = readFileSync(resolve(__dirname, '../features/cc-agent/CCAgentSidebarUpper.tsx'), 'utf8');
  const layout = readFileSync(resolve(__dirname, '../components/layout/MainLayout.tsx'), 'utf8');
  expect(provider).toContain('useOrcaWorkerAttentionWatcher(activeSessions.sessions, scope.activeSessionId)');
  expect(sidebar).not.toContain('useOrcaWorkerAttentionWatcher(');
  expect(layout).toMatch(/<SessionNotificationProvider>\s*<MainLayoutContent \/>\s*<\/SessionNotificationProvider>/);
});

it('passes unfiltered local and remote metadata to notification dispatch', () => {
    const filename = resolve(__dirname, '../features/cc-agent/SessionNotificationProvider.tsx');
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let rawRemote: string | undefined;
    const props = new Map<string, string>();
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'remoteProjectSessionsRaw' && !rawRemote) {
        rawRemote = node.initializer?.getText(source);
      }
      if (ts.isPropertyAssignment(node)) {
        props.set(node.name.getText(source), node.initializer.getText(source));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(rawRemote).toContain('useSyncExternalStore');
    expect(rawRemote).toContain('remoteProjectsStore.getMergedRemoteSessions');
    expect(props.get('allSessionsForNotification')).toBe('allSessionsForAttentionRaw');
    expect(props.get('remoteSessionsForNotification')).toBe('remoteProjectSessionsRaw');
  });
