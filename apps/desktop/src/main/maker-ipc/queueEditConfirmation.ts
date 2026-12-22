export interface QueueEditHolder {
  document: string;
  desktopInstance: string;
  desktopGeneration: number;
  ownerGeneration: number;
  pid: number;
  startedAt: number;
  acquisition: string;
  revision: number;
}

export interface QueueEditConfirmation {
  itemInstance: string;
  revision: number;
  holders: readonly QueueEditHolder[];
}

export interface QueueEditHandle {
  instance: string;
  lease: string;
  itemInstance: string;
  holder: QueueEditHolder;
}

export function sameEditDocument(left: QueueEditHolder, right: QueueEditHolder): boolean {
  return left.document === right.document && left.desktopInstance === right.desktopInstance
    && left.desktopGeneration === right.desktopGeneration && left.ownerGeneration === right.ownerGeneration
    && left.pid === right.pid && left.startedAt === right.startedAt;
}

const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function isQueueEditConfirmation(raw: unknown): raw is QueueEditConfirmation {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Partial<QueueEditConfirmation>;
  const documents = new Set<string>();
  return id(value.itemInstance) && integer(value.revision) && Array.isArray(value.holders)
    && value.holders.length > 0 && value.holders.every((h: QueueEditHolder) => {
      if (!h || !id(h.document) || !id(h.desktopInstance) || !integer(h.pid) || !integer(h.startedAt)
        || !integer(h.desktopGeneration) || !Number.isSafeInteger(h.ownerGeneration) || h.ownerGeneration < 0
        || !id(h.acquisition) || !integer(h.revision) || h.revision > value.revision!) return false;
      const key = JSON.stringify([h.desktopInstance, h.desktopGeneration, h.document]);
      if (documents.has(key)) return false;
      documents.add(key);
      return true;
    });
}
