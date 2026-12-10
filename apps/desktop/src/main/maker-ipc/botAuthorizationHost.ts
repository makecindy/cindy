import { getSessionRewindGeneration, withSendToSessionLock } from './sendToSessionLock.js';
import { shell } from 'electron';
import { t } from '../i18n.desktop.js';
import { and, eq, inArray, isNull, ne, or, gt, like, desc } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { botSessionLinks, botProfiles, sessions, messages } from '../localDb/schema.js';
import {
  createMessage,
  patchMessageAgentMeta,
  broadcastMessageAgentMetaUpdate,
  updateMessageContent,
} from '../localDb/ipc/messages.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import {
  getGhostManager,
  getGhostSetupAssessment,
  executeGhostSetupAction,
  executeGhostSetupInlineAction,
  isGhostAvailableForActiveSession,
  acquireGhostMutationLeaseForMcp,
  captureGhostMutationOwnerForMcp,
} from '../cindy-brain/index.js';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';
import { ghostInstallApprovalToken } from '../../shared/ghost.js';
import type { GhostSetupAssessment } from '../../shared/ghost.js';
import { classifyGhostVisibility } from '../cindy-brain/ghostVisibility.desktop.js';
import { installedGhostStoragePart, installedGhostMutationTargetToken } from '../../shared/pluginIdentity.js';
import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';
import {
  getGrokAccessToken,
  hasGrokOAuthLogin,
  runGrokOAuthLogin,
  getGrokOAuthCredentialGeneration,
  cancelGrokOAuthLogin,
} from '../maker-host/grok-oauth-login.desktop.js';
import { toReauthInteractionAssessment } from '../cindy-brain/ghostSetupCoordinator.js';
import { initBotAuthorizationService } from './botAuthorizationService.js';
import { botAuthorizationImChannel, readBotAuthorizationCard } from '../../shared/botAuthorization.js';
import { createBotImAuthorizationAdapter } from './botImAuthorization.js';
import type { BotAuthorizationCard, BotAuthorizationTarget } from '../../shared/botAuthorization.js';
import { sanitizeGhostSetupSnapshotForDesktop } from '../cindy-brain/ghostSetupInteractionBridge.js';
import { createLogger } from '../logger.js';
import type { FeishuLocalHostPort } from '@cindy/mcps/feishu-local';
import { FEISHU_LOCAL_REQUIRED_SCOPES } from '@cindy/mcps/feishu-local';
import { isHeadlessGhostSetupTurn } from '../mcp-integrations/ghostSetupInteractionSurface.js';
const log = createLogger('bot-authorization');

export { isBotAuthorizationSession } from './botAuthorizationIdentity.js';
import { isBotAuthorizationSession, readBotAuthorizationBot } from './botAuthorizationIdentity.js';

export function initializeBotAuthorizationHost(
  resume: (card: BotAuthorizationCard, validate: () => Promise<void>, assertCurrent: () => void) => Promise<void>,
  captureInputGuard: (sessionId: string) => () => void = () => () => {},
  getFeishuLocalPort: () => FeishuLocalHostPort | Promise<FeishuLocalHostPort> = () => {
    throw new Error('Feishu Local CLI port unavailable');
  },
) {
  const ownerScopes = new Map<string, ReturnType<typeof captureDataOwnerBroadcastScope>>();
  let feishuLocalSetupAbort = new AbortController();
  let feishuLocalCredentialGeneration = 0;
  const isLocalDesktopHostCapabilitySession = async (sessionId: string): Promise<boolean> => {
    if (isHeadlessGhostSetupTurn(sessionId)) return false;
    const [row] = await getDbClient()
      .drizzle.select({ id: sessions.id })
      .from(sessions)
      .where(and(
        eq(sessions.id, sessionId),
        isNull(sessions.remoteHostId),
        ne(sessions.status, 'deleted'),
        ne(sessions.status, 'archived'),
      ))
      .limit(1);
    return !!row;
  };
  const assertSession = async (sessionId: string, target?: BotAuthorizationTarget) => {
    const scope = ownerScopes.get(sessionId);
    if (!scope || !isDataOwnerBroadcastScopeCurrent(scope)) {
      throw new Error('Authorization owner or buddy is unavailable');
    }
    const allowed = target?.kind === 'host-capability'
      ? await isLocalDesktopHostCapabilitySession(sessionId)
      : await isBotAuthorizationSession(sessionId);
    if (!allowed || !isDataOwnerBroadcastScopeCurrent(scope)) {
      throw new Error('Authorization owner or buddy is unavailable');
    }
  };
  const service: Parameters<typeof initBotAuthorizationService>[0] = {
    async adapter(sessionId, target) {
      const feishuSetupSignal = feishuLocalSetupAbort.signal;
      const scope = captureDataOwnerBroadcastScope();
      if (!scope) throw new Error('Authorization owner unavailable');
      const known = ownerScopes.get(sessionId);
      if (known && !isDataOwnerBroadcastScopeCurrent(known))
        throw new Error('Authorization owner changed');
      ownerScopes.set(sessionId, scope);
      await assertSession(sessionId, target);
      const bus = getGhostSetupChangeBus();
      const imChannel = target.kind === 'host' ? botAuthorizationImChannel(target.id) : null;
      if (imChannel) {
        const bot = await readBotAuthorizationBot(sessionId);
        if (!bot) throw new Error('Authorization owner or buddy is unavailable');
        return createBotImAuthorizationAdapter({
          channel: imChannel,
          bot,
          assertSession: () => assertSession(sessionId, target),
          currentBotId: async () => (await readBotAuthorizationBot(sessionId))?.id ?? null,
        });
      }
      if (target.kind === 'host') {
        if (target.id !== 'grok') throw new Error('Unsupported Host connection');
        const credentialGeneration = getGrokOAuthCredentialGeneration();
        return {
          identity: { id: 'grok', name: 'Grok' },
          async assess() {
            await assertSession(sessionId, target);
            let ready = false;
            if (
              hasGrokOAuthLogin() &&
              (!target.reauthorize || credentialGeneration !== getGrokOAuthCredentialGeneration())
            ) {
              try {
                await getGrokAccessToken();
                ready = hasGrokOAuthLogin();
              } catch {
              }
            }
            await assertSession(sessionId, target);
            if (target.reauthorize && credentialGeneration === getGrokOAuthCredentialGeneration())
              ready = false;
            return {
              state: ready ? ('ready' as const) : ('required' as const),
              revision: bus.currentRevision('host:grok'),
              groups: ready
                ? []
                : [
                    {
                      id: 'grok-account',
                      mode: 'any_of' as const,
                      items: [
                        {
                          ref: 'grok-account',
                          kind: 'oauth' as const,
                          label: 'Grok',
                          state: 'missing' as const,
                          actions: [{ id: 'connect-grok', kind: 'oauth_connect' as const }],
                        },
                      ],
                    },
                  ],
            };
          },
          subscribe: (wake) => bus.subscribe('host:grok', wake),
          async execute(_action, _sender, _value, onAuthorizationUrl, assertCurrent, beforeCommit) {
            await assertSession(sessionId, target);
            assertCurrent?.();
            const result = await runGrokOAuthLogin({ onAuthorizationUrl, assertCurrent, beforeCommit });
            assertCurrent?.();
            if (result.ok) {
              bus.emit('host:grok', { source: 'oauth' });
              return { ok: true as const };
            }
            return {
              ok: false as const,
              errorCode:
                result.reason === 'timeout' ? ('TIMEOUT' as const) : ('AUTH_FAILED' as const),
            };
          },
        };
      }
      if (target.kind === 'host-capability') {
        if (target.id !== 'feishu-local-cli') throw new Error('Unsupported Host capability');
        const port = await getFeishuLocalPort();
        const credentialGeneration = feishuLocalCredentialGeneration;
        return {
          identity: { id: 'feishu-local-cli', name: 'Feishu Local CLI' },
          async assess(): Promise<GhostSetupAssessment> {
            await assertSession(sessionId, target);
            feishuSetupSignal.throwIfAborted();
            const probe = await port.probeBinary(undefined, feishuSetupSignal);
            const auth = probe.installed && probe.version_supported ? await port.readAuth(undefined, feishuSetupSignal) : null;
            await assertSession(sessionId, target);
            feishuSetupSignal.throwIfAborted();
            const ready = auth?.state === 'ready'
              && FEISHU_LOCAL_REQUIRED_SCOPES.every(scope => auth.scopes.includes(scope))
              && (!target.reauthorize || feishuLocalCredentialGeneration !== credentialGeneration);
            const label = t('remoteDesktop.connect');
            return {
              state: ready ? ('ready' as const) : ('required' as const),
              revision: bus.currentRevision('host-capability:feishu-local-cli'),
              groups: ready ? [] : [{
                id: 'feishu-local-cli-user',
                mode: 'any_of' as const,
                items: [{
                  ref: 'feishu-local-cli-user',
                  kind: 'oauth' as const,
                  label,
                  description: label,
                  state: 'missing' as const,
                  actions: [{ id: 'connect-feishu-local-cli', kind: 'oauth_connect' as const }],
                }],
              }],
            };
          },
          subscribe: (wake) => bus.subscribe('host-capability:feishu-local-cli', wake),
          async execute(_action, _sender, _value, onAuthorizationUrl, assertCurrent, beforeCommit) {
            const { signal } = feishuLocalSetupAbort;
            await assertSession(sessionId, target);
            assertCurrent?.();
            const result = await port.connect({
              signal,
              ...(onAuthorizationUrl ? { onAuthorizationUrl } : {}),
              ...(assertCurrent ? { assertCurrent } : {}),
              ...(beforeCommit ? { beforeCommit } : {}),
            });
            assertCurrent?.();
            if (result.ok) {
              feishuLocalCredentialGeneration += 1;
              bus.emit('host-capability:feishu-local-cli', { source: 'oauth' });
              return { ok: true as const };
            }
            return { ok: false as const, errorCode: 'AUTH_FAILED' as const };
          },
        };
      }
      const [session] = await getDbClient()
        .drizzle.select({ workingDir: sessions.workingDir })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const validate = async (expectedTarget?: string | null) => {
        await assertSession(sessionId, target);
        const result = classifyGhostVisibility(target.id, session?.workingDir ?? null, {
          listGhosts: () => getGhostManager().list(),
          isAvailableForActiveSession: isGhostAvailableForActiveSession,
          isDisabledForWorkdir: isGhostDisabledForWorkdir,
        }, target.namespace);
        if (!result.ok) throw new Error('Plugin is unavailable');
        if (expectedTarget !== undefined && (expectedTarget === null ||
            installedGhostMutationTargetToken(result.ghost, '') !== expectedTarget)) {
          throw new Error('Authorization plugin instance changed');
        }
        return result.ghost;
      };
      const ghost = await validate();
      const expectedTarget = installedGhostMutationTargetToken(ghost, '');
      const instanceId = installedGhostStoragePart(ghost);
      let reconnected = false;
      return {
        pluginApprovalToken: ghostInstallApprovalToken(ghost.approval),
        identity: {
          id: instanceId,
          name: ghost.manifest.name,
          ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        },
        async assess() {
          await validate(expectedTarget);
          const assessment = getGhostSetupAssessment(instanceId);
          if (!target.reauthorize) return assessment;
          const suggested = toReauthInteractionAssessment(assessment);
          if (suggested) return suggested;
          if (reconnected) return assessment;
          if (assessment.state !== 'ready') return assessment;
          const groups = assessment.groups.flatMap((group) => {
            const items = group.items
              .filter(
                (item) =>
                  item.kind === 'oauth' &&
                  item.actions.some((action) => action.kind === 'oauth_connect'),
              )
              .map((item) => ({ ...item, state: 'expired' as const }));
            return items.length ? [{ ...group, items }] : [];
          });
          return groups.length ? { ...assessment, state: 'required' as const, groups } : assessment;
        },
        subscribe: (wake) =>
          bus.subscribe(instanceId, (event) => {
            if (event.source === 'oauth') reconnected = true;
            wake();
          }),
        async execute(action, sender, value, onAuthorizationUrl, assertCurrent, beforeCommit) {
          await validate(expectedTarget);
          assertCurrent?.();
          const release = acquireGhostMutationLeaseForMcp(captureGhostMutationOwnerForMcp());
          try {
            if (action.kind === 'inline_form') {
              if (value === undefined) return { ok: false, errorCode: 'INLINE_UNAVAILABLE' };
              return await executeGhostSetupInlineAction({
                sessionId,
                ghostId: instanceId,
                action,
                value,
              });
            }
            const result = await executeGhostSetupAction({
              sessionId,
              ghostId: instanceId,
              action,
              responseTarget: sender,
              onAuthorizationUrl,
              assertCurrent,
              beforeCommit,
            });
            if (result.ok && action.kind === 'oauth_connect') reconnected = true;
            return result;
          } finally {
            release();
          }
        },
      };
    },
    captureRequestGuard(sessionId) {
      const assertInputCurrent = captureInputGuard(sessionId);
      const generation = getSessionRewindGeneration(sessionId);
      return () => {
        assertInputCurrent();
        if (getSessionRewindGeneration(sessionId) !== generation)
          throw new Error('Authorization request was rewound');
      };
    },
    async save(card, assertCurrent) {
      return withSendToSessionLock(card.sessionId, async () => {
        assertCurrent?.();
        await assertSession(card.sessionId, card.target);
        const [row] = await getDbClient()
          .drizzle.select({ clearedAt: sessions.clearedAt })
          .from(sessions)
          .where(eq(sessions.id, card.sessionId))
          .limit(1);
        if (!row || (row.clearedAt !== null && row.clearedAt >= card.createdAt))
          throw new Error('Authorization card was cleared');
        card = {
          ...card,
          snapshot: {
            ...sanitizeGhostSetupSnapshotForDesktop(card.snapshot),
            ...(card.snapshot.reopenActionId ? { reopenActionId: card.snapshot.reopenActionId } : {}),
          },
        };
        const clientId = `bot-authorization:${card.snapshot.requestId}`;
        const phase = card.snapshot.steps.find((s) => s.phase !== 'satisfied')?.phase ?? 'satisfied';
        const fallback = `${card.snapshot.ghost.name} · ${t(`newChat.pluginSetup.phase.${phase}`)}${card.snapshot.terminal ? '' : ` · ${t('newChat.pluginSetup.completeOnDesktop')}`}`;
        assertCurrent?.();
        await createMessage(
          card.sessionId,
          {
            clientId,
            role: 'assistant',
            content: fallback,
            agentMeta: { botAuthorization: card },
            createdAt: card.createdAt,
          },
          {
            broadcastOwnerScope: ownerScopes.get(card.sessionId),
            expectedClearBoundaryMs: row.clearedAt,
          },
        );
        await assertSession(card.sessionId, card.target);
        await updateMessageContent(card.sessionId, clientId, fallback);
        await patchMessageAgentMeta(card.sessionId, clientId, { botAuthorization: card });
        await broadcastMessageAgentMetaUpdate(
          card.sessionId,
          clientId,
          ownerScopes.get(card.sessionId),
        );
      });
    },
    async load(requestId) {
      const [row] = await getDbClient()
        .drizzle.select({ sessionId: messages.sessionId, meta: messages.agentMeta })
        .from(messages)
        .innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(
          and(
            eq(messages.clientId, `bot-authorization:${requestId}`),
            isNull(messages.rewindAt),
            or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
          ),
        )
        .limit(1);
      if (!row) return null;
      const card = readStoredAuthorization(row);
      return card?.snapshot.requestId === requestId ? card : null;
    },
    async findPending(sessionId, target) {
      await assertSession(sessionId, target);
      const rows = await getDbClient()
        .drizzle.select({ sessionId: messages.sessionId, meta: messages.agentMeta })
        .from(messages)
        .innerJoin(sessions, eq(sessions.id, messages.sessionId))
        .where(
          and(
            eq(messages.sessionId, sessionId),
            like(messages.clientId, 'bot-authorization:%'),
            isNull(messages.rewindAt),
            or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
          ),
        )
        .orderBy(desc(messages.createdAt));
      await assertSession(sessionId, target);
      for (const row of rows) {
        const card = readStoredAuthorization(row);
        if (
          card &&
          !card.snapshot.terminal &&
          card.target.kind === target.kind &&
          card.target.id === target.id &&
          (card.target.kind !== 'plugin' || card.target.namespace === (target.kind === 'plugin' ? target.namespace : undefined)) &&
          !!card.target.reauthorize === !!target.reauthorize
        )
          return card;
      }
      return null;
    },
    async resume(card, assertCurrent) {
      await resume(card, async () => {
        await assertSession(card.sessionId, card.target);
        if (card.target.kind === 'plugin') {
          const adapter = await service.adapter(card.sessionId, { ...card.target, reauthorize: false });
          if ((await adapter.assess()).state !== 'ready') throw new Error('Plugin is not ready');
        }
        const [row] = await getDbClient()
          .drizzle.select({ id: messages.id })
          .from(messages)
          .innerJoin(sessions, eq(sessions.id, messages.sessionId))
          .where(
            and(
              eq(messages.sessionId, card.sessionId),
              eq(messages.clientId, `bot-authorization:${card.snapshot.requestId}`),
              isNull(messages.rewindAt),
              or(isNull(sessions.clearedAt), gt(messages.createdAt, sessions.clearedAt)),
            ),
          )
          .limit(1);
        if (!row) throw new Error('Authorization card is no longer visible');
        await assertSession(card.sessionId, card.target);
      }, assertCurrent);
    },
    onDisposing: () => {
      const previousSetup = feishuLocalSetupAbort;
      feishuLocalSetupAbort = new AbortController();
      previousSetup.abort();
      cancelGrokOAuthLogin();
    },
    onDispose: () => ownerScopes.clear(),
    openExternal: (url) => shell.openExternal(url),
    warn: () => log.warn('Authorization card operation failed'),
  };
  return initBotAuthorizationService(service);
}

function readStoredAuthorization(row: {
  sessionId: string;
  meta: unknown;
}): BotAuthorizationCard | null {
  let meta: unknown;
  try {
    meta = typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta;
  } catch {
    return null;
  }
  const card = readBotAuthorizationCard((meta as Record<string, unknown> | null)?.botAuthorization);
  return card?.sessionId === row.sessionId ? card : null;
}
