import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSessionShareImport } from './wiring/session-share-import.js';

type Service = ReturnType<typeof wireSessionShareImport>['sessionShareImport'];
type Exporter = ReturnType<typeof wireSessionShareImport>['sessionShareExport'];

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly sessionShareImport?: Service;
    readonly sessionShareExport?: Exporter;
  }
}

export const sessionShareImport = {
  family: 'session-share-import',
  ports: { sessionShareImport: 'lazy', sessionShareExport: 'lazy' },
  resultFields: {
    'local-db:session-share:export': {
      'result|0': { ticket: 'required', fileName: 'required' },
      'result|1': { status: 'required', unpackedBytes: 'required', filePath: 'required', fidelity: 'required',
        missingTranscripts: 'required', mediaMissing: 'required', mediaDropped: 'required', orcaWorkers: 'required' },
      'result|2': { status: 'required', totalBytes: 'required', mediaBytes: 'required', limitBytes: 'required', messagesBytes: 'required',
        transcriptBytes: 'required', transcriptFileBytes: 'required', externalTranscriptBytes: 'required' },
    },
    'local-db:session-share:inspect': {
      'result|0': { ticket: 'required' },
      'result|1': { draftId: 'required', encrypted: 'required', preview: 'optional' },
    },
    'local-db:session-share:cancel': { result: { ok: 'required' } },
    'local-db:session-share:commit': {
      result: { sessionId: 'required', fidelity: 'required', notes: 'required', orcaWorkers: 'required' },
    },
  },
  bind(ctx) {
    const service = () => ctx.sessionShareImport ?? throwIpcError('PRECONDITION_FAILED', 'Original share import unavailable');
    const exporter = () => ctx.sessionShareExport ?? throwIpcError('PRECONDITION_FAILED', 'Task export unavailable');
    return {
      'local-db:session-share:export': ([input], request) => exporter().export(request, input as Parameters<Exporter['export']>[1]),
      'local-db:session-share:inspect': ([input], request) => service().inspect(request, input as Parameters<Service['inspect']>[1]),
      'local-db:session-share:unlock': ([input], request) => service().unlock(request, input as Parameters<Service['unlock']>[1]),
      'local-db:session-share:cancel': ([input], request) => service().cancel(request, input as Parameters<Service['cancel']>[1]),
      'local-db:session-share:commit': ([input], request) => service().commit(request, input as Parameters<Service['commit']>[1]),
    };
  },
} satisfies HostFamilyAssembly;
