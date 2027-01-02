import type { RemoteActionInvokeResponse } from '@cindy/device-link';
import {
  COMPANION_IMPORT_BOTS_PRIMITIVE, COMPANION_IMPORT_CHUNK_PRIMITIVE, COMPANION_IMPORT_GROK_BOT_PRIMITIVE, type CompanionImportSubmission,
} from '@cindy/maker-shared/companion-import';
import { RemoteResourceRegistryError, type RemoteResourceProvider } from '../device-link/remoteResourceRegistry.js';
import type { readRemoteCompanionImport, submitRemoteCompanionImport } from './companionImportCore.js';
import { CompanionImportError } from './types.js';

export const COMPANION_IMPORT_OPEN_ACTION = { id: 'open-agent-import', label: { fallback: 'Import an Agent', translations: { 'zh-CN': '从其他 Agent 导入', 'zh-TW': '從其他 Agent 匯入', ja: 'Agent からインポート', ko: 'Agent에서 가져오기' , "es":"Importar un Agent","fr":"Importer un Agent","de":"Agent importieren","pt-PT":"Importar um Agent","pt-BR":"Importar um Agent","id":"Impor Agent","zh-Hant-x-lzh":"自他 Agent 納入","zh-Hans-x-lzh":"自他 Agent 纳入"} } };

export const openCompanionImport = (): RemoteActionInvokeResponse => ({
  effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'companion-import', kind: 'import', id: 'sources' } } }],
});

export const createCompanionImportRemoteProvider = (ports: {
  read: typeof readRemoteCompanionImport;
  submit: typeof submitRemoteCompanionImport;
}): RemoteResourceProvider => ({
  collection: { id: 'companion-import', resourceKind: 'import', title: 'Import', placement: 'hidden', icon: { name: 'import', fallbackText: '↓' } },
  async list() { return { collectionId: 'companion-import', revision: '1', items: [] }; },
  async get(context, request) {
    try {
      const id = request.ref.id;
      const data = await ports.read(id, context.controllerDeviceId,
        request.client.primitives.includes(COMPANION_IMPORT_CHUNK_PRIMITIVE),
        request.client.primitives.includes(COMPANION_IMPORT_BOTS_PRIMITIVE),
        request.client.primitives.includes(COMPANION_IMPORT_GROK_BOT_PRIMITIVE));
      return { ref: request.ref, revision: '1', display: { title: 'Import' }, links: [],
        blocks: [{ id: 'import', primitive: 'companion-import', fallbackMarkdown: 'Hermes / OpenClaw / Grok Bot', data }],
        actions: id.startsWith('preview:') ? [{ id: 'import', label: 'Import' }] : [] };
    } catch (error) {
      const code = error instanceof CompanionImportError ? error.code : 'IMPORT_FAILED';
      throw new RemoteResourceRegistryError(code === 'IMPORT_CLIENT_UPGRADE_REQUIRED' ? 'UNSUPPORTED_CAPABILITY' : 'NOT_FOUND', code);
    }
  },
  async invoke(context, request) {
    try {
      if (request.actionId !== 'import' || !request.resourceRef?.id.startsWith('preview:')) throw new CompanionImportError('INVALID_REQUEST');
      const result = await ports.submit(request.input as unknown as CompanionImportSubmission, context.controllerDeviceId);
      if (!result) return { effects: [] };
      return { effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'companion-import', kind: 'import', id: `result:${result.requestId}` } } }] };
    } catch (error) {
      throw new RemoteResourceRegistryError(error instanceof CompanionImportError ? 'INVALID_PARAMS' : 'INTERNAL', error instanceof CompanionImportError ? error.code : 'IMPORT_FAILED');
    }
  },
});
