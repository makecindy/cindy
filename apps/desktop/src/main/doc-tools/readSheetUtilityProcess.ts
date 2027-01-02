import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { parseXlsxArchive } from '@cindy/mcps/cindy-docs/read-xlsx-archive';

import {
  parseReadSheetProcessRequest,
  readSheetProcessRequestId,
  type ReadSheetProcessFailure,
  type ReadSheetProcessResponse,
} from './readSheetProcessProtocol.js';

const invalidRequestError: ReadSheetProcessFailure = {
  code: 'INTERNAL',
  message: '读取工作簿请求不合法',
};

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

function runtimeRequire(): NodeRequire {
  const filename = typeof __filename === 'string' ? __filename : undefined;
  return createRequire(filename ? pathToFileURL(filename) : import.meta.url);
}

export async function respondToReadSheetProcessRequest(
  value: unknown,
): Promise<ReadSheetProcessResponse | null> {
  const request = parseReadSheetProcessRequest(value);
  if (!request) {
    const id = readSheetProcessRequestId(value);
    return id === null ? null : { id, ok: false, error: invalidRequestError };
  }
  try {
    const requireFromHere = runtimeRequire();
    const result = await parseXlsxArchive(request, {
      JSZip: requireFromHere(request.jszipPath),
      ExcelJS: requireFromHere(request.exceljsPath),
    });
    if (result.ok) return { id: request.id, ok: true, result: result.value };
    return { id: request.id, ok: false, error: result.error };
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown; hint?: unknown; available?: unknown } | null;
    return {
      id: request.id,
      ok: false,
      error: {
        code: typeof record?.code === 'string' ? record.code : undefined,
        message: String((record && record.message) || error),
        hint: typeof record?.hint === 'string' ? record.hint : undefined,
        available: Array.isArray(record?.available) ? record.available.map(String) : undefined,
      },
    };
  }
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
const ipcPort: ParentPortLike | undefined = parentPort ?? (
  process.env.CINDY_READ_SHEET_NODE_IPC === '1' && typeof process.send === 'function'
    ? {
        postMessage: (message) => { process.send?.(message); },
        on: (_event, listener) => { process.on('message', (data) => listener({ data })); },
      }
    : undefined
);

if (ipcPort) {
  let handled = false;
  ipcPort.on('message', (event) => {
    if (handled) return;
    handled = true;
    void respondToReadSheetProcessRequest(event.data).then((response) => {
      ipcPort.postMessage(
        response ?? { id: -1, ok: false, error: invalidRequestError },
      );
    });
  });
}
