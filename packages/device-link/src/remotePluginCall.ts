export const REMOTE_PLUGIN_CALL_PROTOCOL_VERSION = 1;

export const REMOTE_PLUGIN_CATALOG_CHANNEL = 'device-link:remote-plugin:catalog:v1';
export const REMOTE_PLUGIN_RECEIPT_CHANNEL = 'device-link:remote-plugin:receipt:v1';
export const REMOTE_PLUGIN_CALL_INVOKE_CHANNEL = 'maker:remote-plugin:v1';

export const MAX_REMOTE_PLUGIN_CARDS_PER_DEVICE = 100;
export const MAX_REMOTE_PLUGIN_TEXT_CHARS = 240;

export interface RemotePluginCard {
  ghostId: string;
  namespace?: string | null;
  name: string;
  whenToUse?: string;
  description?: string;
  accountHint?: string;
  catalogVersion: string;
  approvalToken: string;
}

export type RemotePluginCatalogPushFrame =
  | {
    version: 1;
    kind: 'authorize';
    nonce: string;
  }
  | {
    version: 1;
    kind: 'authorized';
    nonce: string;
  }
  | {
    version: 1;
    kind: 'snapshot';
    revocationEpoch: number;
    catalogVersion: string;
    deviceName?: string;
    plugins: RemotePluginCard[];
  }
  | {
    version: 1;
    kind: 'revoke';
    revocationEpoch: number;
  };

export interface RemotePluginReceiptPushFrame {
  version: 1;
  callId: string;
  response:
    | {
      ok: true;
      result: unknown;
      images?: Array<{ data: string; mimeType: string }>;
      imagesOmitted?: number;
    }
    | {
      ok: false;
      errorCode: string;
      message: string;
      candidates?: Array<{ ghostId: string; namespace?: string | null }>;
    };
}

export type RemotePluginInvokeRequest =
  | {
    version: 1;
    op: 'catalog-pull';
  }
  | {
    version: 1;
    op: 'info';
    ghostId: string;
    namespace?: string | null;
  }
  | {
    version: 1;
    op: 'manual';
    ghostId: string;
    namespace?: string | null;
    path?: string;
    query?: string;
    section?: string;
    toc?: boolean;
    offset?: number;
    limit?: number;
  }
  | {
    version: 1;
    op: 'call-submit';
    callId: string;
    ghostId: string;
    namespace?: string | null;
    tool: string;
    args?: Record<string, unknown>;
    attachments?: readonly unknown[];
    dir?: unknown;
    saveDir?: unknown;
    grantOnly?: unknown;
    setupPlan?: unknown;
    hop?: number;
    expectedApprovalToken?: string;
  }
  | {
    version: 1;
    op: 'call-status';
    callId: string;
  }
  | {
    version: 1;
    op: 'call-cancel';
    callId: string;
  };

export function sanitizeRemotePluginText(raw: unknown, maxChars = MAX_REMOTE_PLUGIN_TEXT_CHARS): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

export function normalizeRemotePluginCard(raw: unknown): RemotePluginCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const ghostId = sanitizeRemotePluginText(row.ghostId, 128);
  const name = sanitizeRemotePluginText(row.name, 128);
  const catalogVersion = sanitizeRemotePluginText(row.catalogVersion, 128);
  const approvalToken = sanitizeRemotePluginText(row.approvalToken, 256);
  if (!ghostId || !name || !catalogVersion || !approvalToken) return null;
  const namespace =
    row.namespace === null
      ? null
      : typeof row.namespace === 'string'
        ? row.namespace.slice(0, 128)
        : undefined;
  const whenToUse = sanitizeRemotePluginText(row.whenToUse, MAX_REMOTE_PLUGIN_TEXT_CHARS);
  const description = sanitizeRemotePluginText(row.description, MAX_REMOTE_PLUGIN_TEXT_CHARS);
  const accountHint = sanitizeRemotePluginText(row.accountHint, 96);
  return {
    ghostId,
    ...(namespace !== undefined ? { namespace } : {}),
    name,
    ...(whenToUse ? { whenToUse } : {}),
    ...(description ? { description } : {}),
    ...(accountHint ? { accountHint } : {}),
    catalogVersion,
    approvalToken,
  };
}
