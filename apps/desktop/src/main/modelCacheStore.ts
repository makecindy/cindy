import { app } from 'electron';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { createReservedMediaResolver, RESERVED_MODEL_MIME_BY_EXT, reservedModelHosts } from './reservedMediaUrlCore.js';

const SCHEME = 'xdt-model';

const RESERVED_HOSTS = reservedModelHosts(() => resolveBusinessUserDataDir(app.getPath('userData')));

const MIME_BY_EXT = RESERVED_MODEL_MIME_BY_EXT;

const resolveReserved = createReservedMediaResolver(SCHEME, RESERVED_HOSTS, MIME_BY_EXT);

export function resolveSafe(url: string): { absPath: string; mimeType: string } {
  return resolveReserved(url);
}

export async function readFile(url: string): Promise<{
  buffer: Buffer;
  mimeType: string;
}> {
  const { absPath, mimeType } = resolveSafe(url);
  const buffer = await fsp.readFile(absPath);
  return { buffer, mimeType };
}

export function getModelsDir(): string {
  return RESERVED_HOSTS['mivo-3d-cache']();
}

export function buildModelUrl(filename: string): string {
  return `${SCHEME}://mivo-3d-cache/${encodeURIComponent(filename)}`;
}
