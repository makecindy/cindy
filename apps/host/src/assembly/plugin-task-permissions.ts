import { bindColdTaskWriter, type ColdTaskWriter } from '../agent/m7/coldTaskWriterCore.js';
import { createWindowTaskPermissions, type TaskRecoveryOwnerPorts } from '../agent/m7/taskRecoveryOwner.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { PluginTaskOrigins } from '../plugins/pluginTaskOriginCore.js';
import type { RequestDocumentScope } from './request-document.js';

type Origin = NonNullable<ReturnType<PluginTaskOrigins['claimOrigin']>>;

export function createPluginTaskPermissions(ports: Omit<TaskRecoveryOwnerPorts, 'localWindow' | 'confirm' | 'assertOriginCurrent' | 'assertOriginReceipt' | 'coldOrigin'> & {
  origins: Pick<PluginTaskOrigins, 'claimOrigin'>;
  confirmations: Pick<ReturnType<typeof createHostConfirmations>, 'captureDocument' | 'confirmDocument' | 'assertEndorsed'>;
  translate(key: string): string;
  pluginName(plugin: string): string;
}) {
  const claims = new WeakMap<HostIpcHandlerContext, Origin>();
  const coldTasks = new WeakMap<object, Map<string, ColdTaskWriter>>();
  const documents = new WeakMap<HostIpcHandlerContext, RequestDocumentScope>();
  const t = (key: string) => ports.translate(`pluginTaskWriteAccess.${key}`);
  return createWindowTaskPermissions({
    get profileDir() { return ports.profileDir; },
    owner: () => ports.owner(),
    runtime: () => ports.runtime(),
    admission: () => ports.admission(),
    assertWritable: () => ports.assertWritable(),
    profileHoldGeneration: () => ports.profileHoldGeneration(),
    localWindow(ctx) {
      const scope = documents.get(ctx) ?? ports.confirmations.captureDocument(ctx, () => ports.owner(), ports.admission());
      if (!scope) return null;
      ports.confirmations.assertEndorsed(scope.registration);
      documents.set(ctx, scope);
      return { document: scope.registration, signal: scope.signal, assertCurrent: scope.assertCurrent };
    },
    assertOriginCurrent(ctx) {
      const claim = claims.get(ctx);
      if (!claim || claim.origin.lease !== ports.admission()) throw new Error('PERMISSION_DENIED');
      claim.check();
    },
    assertOriginReceipt(ctx, row) {
      const expected = claims.get(ctx)?.receipt;
      if (!expected || expected.id !== row.id || expected.pluginId !== row.pluginId ||
          expected.requestKey !== row.requestKey || expected.fingerprint !== row.fingerprint ||
          expected.createdAt !== row.createdAt || expected.payload !== row.payload ||
          expected.revision !== row.revision || expected.targetId !== row.targetId) throw new Error('PERMISSION_DENIED');
    },
    coldOrigin(ctx, id, initial) {
      const registration = documents.get(ctx)?.registration;
      if (!registration) throw new Error('PERMISSION_DENIED');
      const pending = coldTasks.get(registration);
      if (!initial) return pending?.get(id);
      const origin = claims.get(ctx);
      if (!origin?.cold || origin.receipt.id !== id || origin.origin.scope.registration !== registration)
        throw new Error('PERMISSION_DENIED');
      if (pending?.has(id) || registration.signal.aborted) throw new Error('PERMISSION_DENIED');
      const cold = bindColdTaskWriter(origin.cold);
      origin.lifetime.removeEventListener('abort', origin.cold.invalidate);
      const tasks = pending ?? new Map<string, ColdTaskWriter>();
      origin.cold.ended.addEventListener('abort', () => {
        if (tasks.get(id) === cold) tasks.delete(id);
        registration.signal.removeEventListener('abort', cold.invalidate);
      }, { once: true });
      registration.signal.addEventListener('abort', cold.invalidate, { once: true });
      tasks.set(id, cold);
      coldTasks.set(registration, tasks);
      return cold;
    },
    async confirm(document, plugin, _id, mode, check, ctx) {
      const scope = documents.get(ctx);
      if (!scope || scope.registration !== document) throw new Error('PERMISSION_DENIED');
      const name = ports.pluginName(plugin);
      const prefix = mode === 'acceptEdits' ? '' : mode === 'auto' ? 'auto' : 'full';
      const copy = (key: string) => t(prefix ? prefix + key[0].toUpperCase() + key.slice(1) : key);
      const detail = ports.runtime()?.configuration(plugin) ? 'detail' : 'taskDetail';
      let decision: boolean | undefined;
      check();
      const claim = claims.get(ctx);
      const target = claim ? { ...scope, signal: claim.lifetime, assertCurrent: check } : scope;
      const answer = await ports.confirmations.confirmDocument(target, {
        ghostId: plugin, ghostName: name, title: copy('title'),
        body: [copy('message').replace('{{name}}', () => name), copy(detail)].join('\n\n'),
        confirmText: t('allow'), cancelText: t('cancel'), danger: mode === 'bypassPermissions',
      }, (registration, confirmed) => {
        if (registration === document) decision = confirmed;
      });
      check();
      if (decision !== answer) throw new Error('PERMISSION_DENIED');
      return answer;
    },
  }, (plugin, request) => {
    const claim = ports.origins.claimOrigin(plugin, request.taskId);
    if (!claim) return null;
    if (claim.cold) claim.lifetime.addEventListener('abort', claim.cold.invalidate, { once: true });
    const { request: ctx, scope } = claim.origin;
    ports.confirmations.assertEndorsed(scope.registration);
    if (claims.has(ctx) || documents.has(ctx)) return null;
    claims.set(ctx, claim);
    documents.set(ctx, scope);
    return ctx;
  });
}
