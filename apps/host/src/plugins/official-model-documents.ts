import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { MODEL_DOCUMENT_LIMIT } from '../../../desktop/src/shared/officialModelPaging.js';

interface Document { sequence: number; page?: AbortController }
interface Connection { owner: HostIpcOwnerStamp; sequence: number; documents: Map<string, Document> }
const invalid = () => throwIpcError('CONNECTION_CANCELLED', 'The model picker is no longer active');

export function createOfficialModelDocuments() {
  const connections = new Map<string, Connection>();
  function remove(id: string, connection: Connection) {
    if (connections.get(id) !== connection) return;
    connections.delete(id);
    for (const document of connection.documents.values()) document.page?.abort();
    connection.documents.clear();
  }
  return {
    connect(id: string, owner: HostIpcOwnerStamp) {
      if (connections.has(id) || connections.size >= 64) return;
      const connection = { owner, sequence: 0, documents: new Map<string, Document>() };
      connections.set(id, connection);
      return () => remove(id, connection);
    },
    control(id: string, document: string, sequence: number, open: boolean) {
      const connection = connections.get(id);
      if (!connection || sequence <= connection.sequence) return false;
      if (sequence !== connection.sequence + 1) { remove(id, connection); return false; }
      connection.sequence = sequence;
      const previous = connection.documents.get(document);
      if (open) {
        if (previous || connection.documents.size >= MODEL_DOCUMENT_LIMIT) return false;
        connection.documents.set(document, { sequence: 0 });
      } else {
        previous?.page?.abort();
        connection.documents.delete(document);
      }
      return true;
    },
    admit(id: string, documentId: string, sequence: number, owner: HostIpcOwnerStamp, cancel: boolean) {
      const connection = connections.get(id);
      const document = connection?.documents.get(documentId);
      if (!connection || !document || !matchesHostIpcOwnerStamp(owner, connection.owner)) return invalid();
      if (sequence <= document.sequence) {
        if (cancel) return;
        return invalid();
      }
      document.sequence = sequence;
      document.page?.abort();
      document.page = cancel ? undefined : new AbortController();
      return document.page?.signal;
    },
  };
}
