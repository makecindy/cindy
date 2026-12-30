import { randomUUID } from 'node:crypto';
import {
  annotatePermissionRequestForAutoReview, resolveAutoReviewDecision,
  type AutoReviewDecision, type AutoReviewDelegate, type InteractionDecision, type InteractionRequest, type Maker,
} from '@cindy/maker-core';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

export type ConfirmImportProbe = (sessionId: string, request: InteractionRequest, signal: AbortSignal) => Promise<InteractionDecision>;

export interface ImportProbePorts {
  maker(): Pick<Maker, 'getSession' | 'getSessionMeta'> | null;
  readStatus(sessionId: string): Promise<string | null | undefined>;
  review: AutoReviewDelegate;
  confirm(): ConfirmImportProbe | undefined;
}

export interface ImportProbeAction {
  connection: string;
  endpoint: string;
  tool: string;
  arguments: Record<string, unknown>;
  untrustedToolDescription?: string;
}

export type WithAuthorizedImportProbe = <T>(
  sessionId: string, action: ImportProbeAction, assertOwner: () => void,
  run: (signal: AbortSignal, assertCurrent: () => Promise<void>) => Promise<T>,
) => Promise<T>;

export const createImportProbeAuthorization = (ports: ImportProbePorts): WithAuthorizedImportProbe => async function withAuthorizedImportProbe<T>(
  sessionId: string, action: ImportProbeAction, assertOwner: () => void,
  run: (signal: AbortSignal, assertCurrent: () => Promise<void>) => Promise<T>,
): Promise<T> {
  assertOwner();
  const maker = ports.maker();
  if (!maker) throw new Error('IMPORT_PROBE_AUTHORIZATION_UNAVAILABLE');
  const readScope = async () => {
    assertOwner();
    if (ports.maker() !== maker) throw new Error('IMPORT_PROBE_AUTHORIZATION_CHANGED');
    const meta = await maker.getSessionMeta(sessionId);
    const status = await ports.readStatus(sessionId);
    assertOwner();
    if (ports.maker() !== maker) throw new Error('IMPORT_PROBE_AUTHORIZATION_CHANGED');
    const live = maker.getSession(sessionId);
    const permission = live?.stablePermissionModeState;
    const plan = live?.stablePlanModeState;
    if (!meta || meta.agentKind === 'acp' || status !== 'active' || live && (!permission || !plan || plan.enabled)) throw new Error('IMPORT_PROBE_AUTHORIZATION_UNAVAILABLE');
    const mode = live ? permission!.mode : meta.permissionMode;
    if (mode === 'plan') throw new Error('IMPORT_PROBE_AUTHORIZATION_UNAVAILABLE');
    return { meta, agentKind: meta.agentKind, mode, live, liveKey: JSON.stringify([permission, plan]) };
  };
  const scope = await readScope();
  let live = scope.live;
  let liveKey = scope.liveKey;
  const controller = new AbortController();
  const assertCurrent = async () => {
    controller.signal.throwIfAborted();
    const current = await readScope();
    if (current.meta.workDir !== scope.meta.workDir || current.meta.permissionMode !== scope.meta.permissionMode || current.mode !== scope.mode
      || live && (current.live !== live || current.liveKey !== liveKey)) throw new Error('IMPORT_PROBE_AUTHORIZATION_CHANGED');
    if (!live && current.live) { live = current.live; liveKey = current.liveKey; }
    controller.signal.throwIfAborted();
  };
  let checking = false;
  const fence = setInterval(() => {
    if (checking) return;
    checking = true;
    void assertCurrent().catch(() => controller.abort()).finally(() => { checking = false; });
  }, 250);
  fence.unref();
  try {
    const input = structuredClone(action);
    const decision: AutoReviewDecision = scope.mode === 'bypassPermissions' ? { verdict: 'allow' as const }
      : scope.mode !== 'auto' ? { verdict: 'ask' as const }
        : await resolveAutoReviewDecision({
          sessionId, agentKind: scope.agentKind, model: scope.meta.model,
          userIntent: 'Import the selected agent and take over the selected automations after verifying their existing data access. Perform read-only checks; this request does not authorize modifying or deleting external data or sending messages during verification.',
          authorizationContext: { requesterAuthority: 'owner', source: 'direct' },
          action: { kind: 'other', requireConsent: true, description: JSON.stringify(input) },
          workspaceRoots: [scope.meta.workDir], writableRoots: [], platform: process.platform,
        }, ports.review);
    await assertCurrent();
    if (decision.verdict === 'block') throw new Error('IMPORT_PROBE_NOT_AUTHORIZED');
    if (decision.verdict === 'ask') {
      const confirmProbe = ports.confirm();
      if (!confirmProbe) throw new Error('IMPORT_PROBE_AUTHORIZATION_UNAVAILABLE');
      const request: Extract<InteractionRequest, { kind: 'permission' }> = {
        kind: 'permission', requestId: randomUUID(), toolName: `mcp__companion_connections__${action.tool}`, input: { ...input },
        suggestions: [],
      };
      const answer = await confirmProbe(sessionId, annotatePermissionRequestForAutoReview(request, decision),
      AbortSignal.any([controller.signal, AbortSignal.timeout(HOST_CONFIRM_TIMEOUT_MS)]));
      await assertCurrent();
      if (answer.kind !== 'permission' || answer.behavior !== 'allow') throw new Error('IMPORT_PROBE_NOT_AUTHORIZED');
    }
    return await run(controller.signal, assertCurrent);
  } finally { clearInterval(fence); controller.abort(); }
};
