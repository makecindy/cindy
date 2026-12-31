import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { parseProviderSharePeer, sharedTaskHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_PUSH } from '../../../shared/deviceLinkIpc';
import { createSharedTaskHostSessionNotifier } from '../sharedTaskHostSession';

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const found = new Map<string, string>();
function visit(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'noteSharedTaskHostSession') found.set('note', node.initializer!.getText(source));
  if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'onSessionClosed') found.set('closed', node.initializer.getText(source));
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useAgentNetSessions') found.set('config', node.arguments[0]!.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
const compiled = ts.transpileModule(
  `const noteSharedTaskHostSession = ${found.get('note')}; const closed = ${found.get('closed')}; const config = ${found.get('config')};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

it('pushes the host session state to windows when the desktop session closes and becomes ready', async () => {
  const peer = sharedTaskHostPeer('share', 'host-device');
  let available = false;
  const broadcast = vi.fn();
  const handlers = {};
  const dependencies = {
    createSharedTaskHostSessionNotifier, DEVICE_LINK_PUSH, broadcast, parseProviderSharePeer,
    sessionLinks: { available: () => available, handlers: () => handlers, ownsOutbound: () => false },
    linkTornDown: false, linkedShareUpgrade: null, notifyRemoteInputPeerReady: null,
    stopFilePeerStreams: () => undefined, linkedProviderShareSessionSocket: () => null,
    agentNetSession: () => null, agentNetSessionLane: () => 'normal',
  };
  const { closed, config } = new Function(...Object.keys(dependencies), `${compiled}; return { closed, config };`)(...Object.values(dependencies));

  closed(peer);
  await Promise.resolve();
  expect(broadcast).toHaveBeenCalledExactlyOnceWith(DEVICE_LINK_PUSH.SHARED_TASK_HOST_SESSION, { deviceId: peer, connected: false });

  available = true;
  expect(config.handlers(peer)).toBe(handlers);
  await Promise.resolve();
  expect(broadcast).toHaveBeenCalledTimes(2);
  expect(broadcast).toHaveBeenLastCalledWith(DEVICE_LINK_PUSH.SHARED_TASK_HOST_SESSION, { deviceId: peer, connected: true });
});
