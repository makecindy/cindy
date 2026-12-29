export const MODEL_PAGE = 'plugin-market:official-model-plugins';
export const CANCEL_MODEL_PAGE = 'plugin-market:cancel-official-model-plugins';
export const MODEL_DOCUMENT_CONTROL = '/control/official-model-document';
export const MODEL_DOCUMENT_LIMIT = 128;
export const MODEL_CONNECTION_HEADER = 'x-cindy-model-connection';
export const MODEL_CLIENT_VERSION_HEADER = 'x-cindy-model-client-version';
export const MODEL_SEQUENCE_HEADER = 'x-cindy-model-sequence';
export const isModelPageChannel = (channel: string) => channel === MODEL_PAGE || channel === CANCEL_MODEL_PAGE;

export interface ModelPageConnection {
  id: string;
  instance: string;
  owner: { dataOwnerId: string | null; ownerGeneration: number };
  signal: AbortSignal;
}
