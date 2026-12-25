import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_PREFIX_PATTERN } from '@cindy/plugin-protocol';

const STORE_VERSION = 1 as const;

export type OrganizationPrefixLookup =
  | { kind: 'known'; pluginPrefix: string | null }
  | { kind: 'absent' }
  | { kind: 'unavailable' };

export interface OrganizationPrefixStore {
  lookup(orgId: string): OrganizationPrefixLookup;
  remember(orgId: string, pluginPrefix: string | null): void;
}

interface OrganizationPrefixDocument {
  version: typeof STORE_VERSION;
  organizations: Record<string, unknown>;
}

type DocumentRead =
  | { kind: 'empty' }
  | { kind: 'ok'; document: OrganizationPrefixDocument }
  | { kind: 'corrupt' }
  | { kind: 'unreadable' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidPluginPrefix(value: string | null): boolean {
  return value === null || PLUGIN_PREFIX_PATTERN.test(value);
}

function parseDocument(text: string): OrganizationPrefixDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== STORE_VERSION) return null;
  if (!isPlainObject(parsed.organizations)) return null;
  return { version: STORE_VERSION, organizations: parsed.organizations };
}

function parseEntry(value: unknown): { pluginPrefix: string | null } | null {
  if (!isPlainObject(value)) return null;
  if (!Object.prototype.hasOwnProperty.call(value, 'pluginPrefix')) return null;
  const pluginPrefix = value.pluginPrefix;
  if (pluginPrefix === null) return { pluginPrefix: null };
  if (typeof pluginPrefix === 'string' && PLUGIN_PREFIX_PATTERN.test(pluginPrefix)) {
    return { pluginPrefix };
  }
  return null;
}

function writeDocumentAtomically(filePath: string, document: OrganizationPrefixDocument): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
    }
    throw error;
  }
}

export function createOrganizationPrefixStore(filePath: string): OrganizationPrefixStore {
  const readDocument = (): DocumentRead => {
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'empty' };
      return { kind: 'unreadable' };
    }
    const document = parseDocument(text);
    if (!document) return { kind: 'corrupt' };
    return { kind: 'ok', document };
  };

  return {
    lookup(orgId: string): OrganizationPrefixLookup {
      if (orgId.trim() === '') return { kind: 'unavailable' };
      const read = readDocument();
      if (read.kind === 'empty') return { kind: 'absent' };
      if (read.kind === 'corrupt' || read.kind === 'unreadable') return { kind: 'unavailable' };
      if (!Object.prototype.hasOwnProperty.call(read.document.organizations, orgId)) {
        return { kind: 'absent' };
      }
      const entry = parseEntry(read.document.organizations[orgId]);
      if (!entry) return { kind: 'unavailable' };
      return { kind: 'known', pluginPrefix: entry.pluginPrefix };
    },

    remember(orgId: string, pluginPrefix: string | null): void {
      if (orgId.trim() === '') return;
      if (!isValidPluginPrefix(pluginPrefix)) return;
      const read = readDocument();
      if (read.kind === 'unreadable') return;
      const organizations = read.kind === 'ok' ? { ...read.document.organizations } : {};
      organizations[orgId] = { pluginPrefix };
      writeDocumentAtomically(filePath, { version: STORE_VERSION, organizations });
    },
  };
}
