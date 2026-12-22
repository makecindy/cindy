import { readBotAuthorizationCard } from '../../shared/botAuthorization.js';
import { isGhostSetupErrorCode } from '../../shared/ghost.js';
import type { GhostGrantConfirmInteractionSnapshot, GhostGrantFileItem } from './ghostGrantConfirmBridge.js';
import type { GhostSetupInteractionSnapshot } from './ghostSetupInteractionBridge.js';
import { isDesktopOnlyConfirmationRequestId, projectDesktopOnlyConfirmationRequestId } from './desktopOnlyConfirmationProjection.js';

const REMOTE_GHOST_GRANT_PREVIEW_MAX_ITEM_BYTES = 64 * 1024;
const REMOTE_GHOST_GRANT_PREVIEW_MAX_TOTAL_BYTES = 256 * 1024;

interface RemoteGhostGrantPreviewBudget {
  remainingBytes: number;
}

function sanitizeGhostGrantSnapshotForRemote(
  raw: Record<string, unknown>,
  budget: RemoteGhostGrantPreviewBudget = {
    remainingBytes: REMOTE_GHOST_GRANT_PREVIEW_MAX_TOTAL_BYTES,
  },
): GhostGrantConfirmInteractionSnapshot | null {
  if (
    typeof raw.requestId !== 'string' ||
    raw.requestId.length === 0 ||
    typeof raw.ghostId !== 'string' ||
    typeof raw.ghostName !== 'string' ||
    typeof raw.lane !== 'string' ||
    !Array.isArray(raw.items)
  ) {
    return null;
  }
  const items: GhostGrantFileItem[] = [];
  for (const entry of raw.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.name !== 'string' ||
      typeof item.absPath !== 'string' ||
      typeof item.size !== 'number'
    ) {
      continue;
    }
    let previewDataUrl: string | undefined;
    if (typeof item.previewDataUrl === 'string' && item.previewDataUrl.startsWith('data:image/')) {
      const bytes = Buffer.byteLength(item.previewDataUrl, 'utf8');
      if (
        bytes <= REMOTE_GHOST_GRANT_PREVIEW_MAX_ITEM_BYTES &&
        bytes <= budget.remainingBytes
      ) {
        previewDataUrl = item.previewDataUrl;
        budget.remainingBytes -= bytes;
      }
    }
    items.push({
      name: item.name,
      absPath: item.absPath,
      size: item.size,
      ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}),
      ...(previewDataUrl ? { previewDataUrl } : {}),
      ...(item.isDirectory === true ? { isDirectory: true } : {}),
      ...(typeof item.fileCount === 'number' ? { fileCount: item.fileCount } : {}),
    });
  }
  return {
    kind: 'ghost_grant_confirm',
    remoteConfirmSupported: true,
    requestId: raw.requestId,
    ghostId: raw.ghostId,
    ghostName: raw.ghostName,
    lane: raw.lane as GhostGrantConfirmInteractionSnapshot['lane'],
    ...(typeof raw.sourceTool === 'string' ? { sourceTool: raw.sourceTool } : {}),
    ...(raw.operation === 'read' || raw.operation === 'write'
      ? { operation: raw.operation }
      : {}),
    items,
  };
}

export function createInteractionProjection(supportsRemotePluginOauth: () => boolean) {
function sanitizeGhostSetupSnapshotForDesktop(
  snapshot: GhostSetupInteractionSnapshot,
): GhostSetupInteractionSnapshot {
  const safe = sanitizeGhostSetupSnapshotForRemote(snapshot);
  safe.steps.forEach((step, index) => {
    const source = snapshot.steps[index].action;
    if (step.action?.kind !== 'inline_form' || source?.kind !== 'inline_form') return;
    const url = source.form.fields[0].externalLink?.url;
    if (!url || url.length > 200) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password)
        step.action.form.fields[0].externalLink = { url };
    } catch { }
  });
  return safe;
}

function sanitizeBotAuthorizationMetaForRemote(meta: Record<string, unknown>): Record<string, unknown> {
  if (!('botAuthorization' in meta)) return meta;
  const { botAuthorization: raw, ...rest } = meta;
  const card = readBotAuthorizationCard(raw);
  return card ? {
    ...rest,
    botAuthorization: { ...card, snapshot: sanitizeGhostSetupSnapshotForRemote(card.snapshot) },
  } : rest;
}

function sanitizeGhostSetupSnapshotForRemote(
  snapshot: GhostSetupInteractionSnapshot,
): GhostSetupInteractionSnapshot {
  return {
    kind: snapshot.kind,
    ...(supportsRemotePluginOauth() ? { remoteOauth: true as const } : {}),
    ...(supportsRemotePluginOauth() && snapshot.remoteSecret ? { remoteSecret: true as const } : {}),
    ...(supportsRemotePluginOauth() && snapshot.remoteConnection ? { remoteConnection: true as const } : {}),
    requestId: snapshot.requestId,
    revision: snapshot.revision,
    ...(snapshot.terminal ? { terminal: true as const } : {}),
    ghost: {
      id: snapshot.ghost.id,
      name: snapshot.ghost.name,
      ...(snapshot.ghost.iconDataUrl ? { iconDataUrl: snapshot.ghost.iconDataUrl } : {}),
    },
    ...(snapshot.intro !== undefined ? { intro: snapshot.intro } : {}),
    steps: snapshot.steps.map((step) => ({
      id: step.id,
      groupId: step.groupId,
      groupMode: step.groupMode,
      title: step.title,
      description: step.description,
      phase: step.phase,
      ...(isGhostSetupErrorCode(step.errorCode) ? { errorCode: step.errorCode } : {}),
      ...(step.action
        ? {
            action:
              step.action.kind === 'inline_form'
                ? {
                    id: step.action.id,
                    kind: step.action.kind,
                    form: {
                      fields: [
                        {
                          id: step.action.form.fields[0].id,
                          type: step.action.form.fields[0].type,
                          label: step.action.form.fields[0].label,
                          ...(step.action.form.fields[0].description !== undefined
                            ? { description: step.action.form.fields[0].description }
                            : {}),
                          ...(step.action.form.fields[0].placeholder !== undefined
                            ? { placeholder: step.action.form.fields[0].placeholder }
                            : {}),
                          required: step.action.form.fields[0].required,
                          maxLength: step.action.form.fields[0].maxLength,
                        },
                      ],
                    },
                  }
                : {
                    id: step.action.id,
                    kind: step.action.kind,
                  },
          }
        : {}),
    })),
  };
}

function sanitizeGhostSetupRequestForRemote<T>(request: T): T {
  if (
    !request ||
    typeof request !== 'object' ||
    (request as { kind?: unknown }).kind !== 'plugin_setup'
  ) {
    return request;
  }
  return sanitizeGhostSetupSnapshotForRemote(
    request as unknown as GhostSetupInteractionSnapshot,
  ) as T;
}

function isDesktopOnlyConfirmationRequest(request: unknown): boolean {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
  const kind = (request as { kind?: unknown }).kind;
  const remoteConfirmSupported = (request as Record<string, unknown>).remoteConfirmSupported === true;
  return (
    kind === 'mcp_setup' ||
    (kind === 'issue_confirm' && !remoteConfirmSupported) ||
    (kind === 'ghost_grant_confirm' && !remoteConfirmSupported) ||
    kind === 'rename_sessions_confirm'
  );
}

function projectDesktopOnlyConfirmation(request: Record<string, unknown>): Record<string, unknown> | null {
  const requestId = request.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  return { kind: request.kind === 'mcp_setup' ? 'ghost_grant_confirm' : request.kind, requestId: projectDesktopOnlyConfirmationRequestId(requestId) };
}

function projectInteractionRequestWithBudget<T>(
  request: T,
  grantPreviewBudget: RemoteGhostGrantPreviewBudget,
): T | null {
  if (isDesktopOnlyConfirmationRequest(request)) {
    return projectDesktopOnlyConfirmation(request as Record<string, unknown>) as T | null;
  }
  if (
    request &&
    typeof request === 'object' &&
    !Array.isArray(request) &&
    (request as { kind?: unknown }).kind === 'ghost_grant_confirm'
  ) {
    return sanitizeGhostGrantSnapshotForRemote(
      request as Record<string, unknown>,
      grantPreviewBudget,
    ) as T | null;
  }
  return sanitizeGhostSetupRequestForRemote(request);
}

function projectInteractionRequestForRemote<T>(request: T): T | null {
  return projectInteractionRequestWithBudget(request, {
    remainingBytes: REMOTE_GHOST_GRANT_PREVIEW_MAX_TOTAL_BYTES,
  });
}

function projectPendingInteractionsForRemote<T extends { request: unknown }>(
  pending: T[],
  remote: boolean,
  options?: { includeGhostGrantPreviews?: boolean },
): T[] {
  if (!remote) return pending;
  const grantPreviewBudget: RemoteGhostGrantPreviewBudget = {
    remainingBytes:
      options?.includeGhostGrantPreviews === false ? 0 : REMOTE_GHOST_GRANT_PREVIEW_MAX_TOTAL_BYTES,
  };
  return pending.flatMap((entry) => {
    const request = projectInteractionRequestWithBudget(entry.request, grantPreviewBudget);
    if (request === null) return [];
    const projectedRequestId =
      request && typeof request === 'object' && 'requestId' in request && typeof (request as { requestId?: unknown }).requestId === 'string'
        ? (request as { requestId: string }).requestId
        : undefined;
    return [
      {
        ...entry,
        ...('requestId' in entry && projectedRequestId !== undefined ? { requestId: projectedRequestId } : {}),
        request,
      },
    ];
  });
}


return { sanitizeGhostSetupSnapshotForDesktop, sanitizeBotAuthorizationMetaForRemote, sanitizeGhostSetupSnapshotForRemote, sanitizeGhostSetupRequestForRemote, projectInteractionRequestForRemote, projectPendingInteractionsForRemote };
}

export function stripGhostGrantPreviewsForRemote<T>(request: T): T {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    (request as { kind?: unknown }).kind !== 'ghost_grant_confirm' ||
    !Array.isArray((request as { items?: unknown }).items)
  ) {
    return request;
  }
  const items = (request as unknown as { items: Array<Record<string, unknown>> }).items;
  if (!items.some((item) => item && typeof item === 'object' && 'previewDataUrl' in item)) {
    return request;
  }
  return {
    ...(request as Record<string, unknown>),
    items: items.map((item) => {
      if (!item || typeof item !== 'object' || !('previewDataUrl' in item)) return item;
      const { previewDataUrl: _omitted, ...rest } = item;
      return rest;
    }),
  } as T;
}

export function projectInteractionDismissedForRemote<T>(payload: T): T {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const requestId = (payload as { requestId?: unknown }).requestId;
  if (typeof requestId !== 'string') return payload;
  if (!isDesktopOnlyConfirmationRequestId(requestId)) return payload;
  return {
    ...(payload as Record<string, unknown>),
    requestId: projectDesktopOnlyConfirmationRequestId(requestId),
  } as T;
}

