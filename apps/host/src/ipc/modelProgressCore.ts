import type { ServerResponse } from 'node:http';
import type { DocumentRegistration } from '../assembly/request-document.js';
import type { LocalModelPullProgress, LocalRuntimeInstallProgress } from '../../../desktop/src/shared/localModelRuntime.js';

type Progress = LocalModelPullProgress | LocalRuntimeInstallProgress;
type Sender = (operationId: string, kind: 'pull' | 'install', value: Progress) => void;
const destinations = new WeakMap<DocumentRegistration, Sender>();

export function registerModelProgress(response: ServerResponse, stream: {
  id: string; current(owner: DocumentRegistration['owner']): boolean;
}, registration: DocumentRegistration, life: { id: string; assertCurrent(): void }, active: () => boolean) {
  if (registration.signal.aborted || life.id !== registration.document) return;
  destinations.set(registration, (operationId, kind, progress) => {
    try { life.assertCurrent(); } catch { return; }
    if (!active() || registration.signal.aborted || !stream.current(registration.owner) ||
      response.destroyed || response.writableEnded || response.writableNeedDrain) return;
    const json = JSON.stringify({ type: 'host_model_progress', streamId: stream.id,
      documentId: life.id, ownerStamp: registration.owner, operationId, kind, progress });
    if (json.length < 16384) response.write('data: ' + json + '\n\n');
  });
  registration.signal.addEventListener('abort', () => destinations.delete(registration), { once: true });
}

export function modelOperation(channel: string, id: unknown) {
  if ((channel === 'maker:local-model:pull' || channel === 'maker:local-model:install') &&
    typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
    return { modelOperationId: id };
  return {};
}

export function modelProgressSender(registration: DocumentRegistration) {
  return destinations.get(registration);
}
