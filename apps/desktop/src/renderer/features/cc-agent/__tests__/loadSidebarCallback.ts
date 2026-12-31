import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { capturePreviewDeletion, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { beginBulkSessionAction } from '../lib/bulkSessionAction';

const isUnlandedCreationPreview = (session: { id: string; deviceLinkDeviceId?: string | null }) => {
  const deviceId = session.deviceLinkDeviceId;
  if (!deviceId) return false;
  const preview = remoteProjectsStore.getCreationPreview(session.id);
  if (!preview || preview.handedOff || preview.row.deviceLinkDeviceId !== deviceId) return false;
  return !remoteProjectsStore.getDeviceSessions(deviceId).some(row => row.id === session.id);
};

export function callbacksFromSessionModule(file: string) {
  const source = ts.createSourceFile(file, readFileSync(
    resolve('src/renderer/features/cc-agent', file), 'utf8',
  ), ts.ScriptTarget.Latest, true);
  return (name: string, bindings: Record<string, unknown>) => {
    let expression: ts.Node | undefined;
    const visit = (node: ts.Node) => {
      if (!expression && ts.isVariableDeclaration(node) && node.name.getText(source) === name &&
        node.initializer) {
        expression = ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!expression) throw new Error('Missing callback ' + name + ' in ' + file);
    const js = ts.transpileModule('const callback = ' + expression.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return new Function(...Object.keys(bindings), js + '; return callback;')(...Object.values(bindings));
  };
}

const load = callbacksFromSessionModule('CCAgentSidebarUpper.tsx');
export const loadSidebarCallback = (name: string, bindings: Record<string, unknown>) =>
  load(name, { beginBulkSessionAction, capturePreviewDeletion, isUnlandedCreationPreview, ...bindings });
