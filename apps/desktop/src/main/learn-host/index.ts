import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Effort, Maker } from '@cindy/maker-core';
import { createPluginEngineLearnSession, type LearnPluginEngineAdmission } from './pluginEngineLearnSession';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';

import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { getDataOwnerLifetime, isAppSessionBoundaryPending } from '../appSessionState.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createLogger } from '../logger.js';
import { getCurrentDataOwnerId } from '../authManager';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { getDbClient } from '../localDb/client/current';
import { and, desc, eq, isNull, inArray } from 'drizzle-orm';
import { messages as messagesTable, sessions as sessionsTable } from '../localDb/schema';
import { PluginEngineUnsupportedError } from '../maker-host/engineKind.js';
import { getSessionProvider, setSessionProvider } from '../maker-host/session-provider-store.js';
import {
  resolveLenientSessionRoute,
  resolveNewTaskDefaultModelRoute,
} from '../maker-host/model-route-guard-live.js';
import { agentHandoffPending } from '../maker-ipc/agentHandoffPendingSingleton.js';
import { readMemorySettings } from '../maker-host/memory-settings-store.js';
import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure';
import { searchChatHistoryHybrid } from '../localDb/chatHistorySearch';
import { backfillSessionMeta } from '../scheduler-host/runners/_shared';
import { computeTwoDirDiff } from '../skillhub/snapshot';
import type { LearnEventPayload } from '../../shared/learnTypes';
import { LearnController, type LearnSessionLike } from './controller';
import { computeExcludedOldSideRemovals } from './diff';
import { LearnRunStore } from './runStore';
import { applyProposal, resolveInstalledSkillDir } from './apply';
import { buildMemoryScopeKey } from '@cindy/maker-core';
import { collectUserProfile } from './profile';
import { formatSkillsIndexBlock, listInstalledSkills } from './skillsIndex';
import {
  CONVERSATION_MESSAGE_LIMIT,
  formatConversationBlock,
  isBareLearnInvocationText,
} from './evidence.pure';
import { redactSensitive } from './redaction';
import {
  cleanupStaging,
  collectProposalFiles,
  computeTargetDirFingerprint,
  createStagingDir,
  freezeProposal,
  renameProposalDir,
  scanStaging,
  stagingDirForRun,
  sweepOrphans,
  unfreezeProposal,
  writeReferenceFiles,
} from './staging';

export interface StartLearnHostDeps {
  maker: Maker;
  broadcast: (payload: LearnEventPayload) => void;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
  admitPluginEngine?: LearnPluginEngineAdmission;
  fetchHubSkill?: (slug: string, catalogScope?: 'market' | 'team') => Promise<{
    name: string;
    description: string;
    content: string;
    files?: Array<{ path: string; content: string }>;
    omittedFiles?: Array<{ path: string; reason: string }>;
  } | null>;
}

let _controller: LearnController | null = null;
let _offMakerEvents: (() => void) | null = null;

export function startLearnHost(deps: StartLearnHostDeps): LearnController {
  if (_controller) return _controller;
  const logger = createLogger('learn-host');
  const store = new LearnRunStore();
  let startupReady: Promise<void> = Promise.resolve();

  const controller = new LearnController({
    createSession: async (opts): Promise<LearnSessionLike> => {
      const owner = getDataOwnerLifetime();
      const originMeta = opts.originSessionId
        ? await deps.maker.getSessionMeta(opts.originSessionId).catch(() => null)
        : null;
      let inheritedProviderId: string | null = null;
      if (opts.originSessionId) {
        inheritedProviderId = getSessionProvider(opts.originSessionId);
        if (!inheritedProviderId) {
          try {
            const rows = await getDbClient()
              .drizzle.select({ providerId: sessionsTable.providerId })
              .from(sessionsTable)
              .where(eq(sessionsTable.id, opts.originSessionId))
              .limit(1);
            inheritedProviderId = rows[0]?.providerId ?? null;
          } catch {
            inheritedProviderId = null;
          }
        }
      }
      if (originMeta?.agentKind === 'acp') {
        if (!deps.admitPluginEngine || !inheritedProviderId) throw new PluginEngineUnsupportedError('Learn');
        const session = await createPluginEngineLearnSession({
          maker: deps.maker, admitPluginEngine: deps.admitPluginEngine, setSessionProvider,
          assertCurrent() {
            if (owner !== getDataOwnerLifetime() || isAppSessionBoundaryPending()) {
              throwIpcError('PERMISSION_DENIED', 'The account changed while creating the Learn session');
            }
          },
        }, opts, originMeta, inheritedProviderId);
        wireSessionToIpc(session);
        return session;
      }
      const agentKind = originMeta?.agentKind ?? 'claude-code';
      const newTaskDefault = await resolveNewTaskDefaultModelRoute(agentKind).catch(() => null);
      const desiredModel = originMeta?.model ?? newTaskDefault?.model;
      const route = await resolveLenientSessionRoute(
        agentKind,
        desiredModel,
        originMeta?.model ? inheritedProviderId : (newTaskDefault?.providerId ?? null),
        {
          fallbackModel: newTaskDefault?.model,
          desiredEffort: originMeta?.effort,
          desiredFastMode: originMeta?.fastMode ?? false,
        },
      );
      if (route.degraded) {
        logger.warn('learn session inherited route degraded (disabled in settings)', {
          originSessionId: opts.originSessionId,
          model: originMeta?.model,
          providerId: inheritedProviderId,
        });
      }
      const routeModel = route.model;
      if (!routeModel) {
        throw new Error('learn session has no enabled chat model (all models disabled in settings)');
      }
      if (route.providerId) setSessionProvider(opts.id, route.providerId);
      const routeEffort =
        routeModel === desiredModel ? originMeta?.effort : (route.effort as Effort | undefined);
      const session = await deps.maker.createSession({
        id: opts.id,
        agentKind,
        workingDir: opts.workingDir,
        model: routeModel,
        providerId: route.providerId,
        ...(routeEffort ? { effort: routeEffort } : {}),
        ...((route.fastMode ?? originMeta?.fastMode) != null
          ? { fastMode: route.fastMode ?? originMeta?.fastMode }
          : {}),
        permissionMode: 'acceptEdits',
        title: opts.title,
        consumesStartupUserPrompt: false,
      });
      wireSessionToIpc(session);
      return session;
    },
    isTerminalErrorEvent: (ev) => isTerminalAgentErrorEvent(ev as Parameters<typeof isTerminalAgentErrorEvent>[0]),
    beforeDispatchUserTurn: deps.beforeDispatchUserTurn,
    onUndispatchedUserTurn: deps.onUndispatchedUserTurn,
    peekPendingHandoff: (sessionId) => agentHandoffPending.peek(sessionId),
    consumePendingHandoff: (sessionId) => agentHandoffPending.consume(sessionId),
    getAppLocale: () => getResolvedMainLocale(),
    getCurrentDataOwnerId,
    waitForStartupSweep: () => startupReady,
    collectProfile: (originWorkdir) =>
      readMemorySettings().maker
        ? collectUserProfile(originWorkdir)
        : Promise.resolve({ block: '', used: false }),
    getSessionWorkdir: async (sessionId) => {
      const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
      return meta?.workDir ? buildMemoryScopeKey(meta.workDir, meta.remoteHostId) : null;
    },
    getConversationBlock: async (sessionId) => {
      const db = getDbClient().drizzle;
      const rows = await db
        .select({
          role: messagesTable.role,
          content: messagesTable.content,
          createdAt: messagesTable.createdAt,
        })
        .from(messagesTable)
        .where(
          and(
            eq(messagesTable.sessionId, sessionId),
            isNull(messagesTable.rewindAt),
            inArray(messagesTable.role, ['user', 'assistant']),
          ),
        )
        .orderBy(desc(messagesTable.createdAt))
        .limit(CONVERSATION_MESSAGE_LIMIT);
      const items: Array<{ role: string; text: string }> = [];
      const chronologicalRows = rows.reverse();
      for (const r of chronologicalRows) {
        const text = visibleMessageTextForConversationSearch(r.role, r.content);
        if (!text) continue;
        if (r.role === 'user' && isBareLearnInvocationText(text)) {
          continue;
        }
        items.push({ role: r.role, text: redactSensitive(text).text });
      }
      return formatConversationBlock(items);
    },
    getInstalledSkillsIndex: async () => {
      const { entries, truncatedCount } = await listInstalledSkills();
      return formatSkillsIndexBlock(entries, truncatedCount);
    },
    search: (args) => searchChatHistoryHybrid(args),
    store,
    broadcast: deps.broadcast,
    staging: {
      create: createStagingDir,
      scan: scanStaging,
      cleanup: cleanupStaging,
      renameProposalDir,
      freezeProposal,
      collectProposal: collectProposalFiles,
      unfreezeProposal,
      dirForRun: stagingDirForRun,
      writeReferenceFiles,
    },
    applyProposal,
    computeDiff: computeTwoDirDiff,
    computeExcludedOldSideRemovals,
    computeTargetFingerprint: computeTargetDirFingerprint,
    resolveInstalledSkillDir,
    resolveInstalledSkillDirs: (name) => [
      resolveInstalledSkillDir(name),
      path.join(os.homedir(), '.claude', 'skills', name),
      path.join(os.homedir(), '.codex', 'skills', name),
    ],
    dirExists: async (dir) => {
      try {
        return (await fs.promises.stat(dir)).isDirectory();
      } catch {
        return false;
      }
    },
    readFileText: async (filePath) => {
      try {
        return await fs.promises.readFile(filePath, 'utf8');
      } catch {
        return null;
      }
    },
    persistUserMessage: async (sessionId, content) => {
      await createMessage(sessionId, { clientId: randomUUID(), role: 'user', content });
    },
    backfillSessionMeta: async (sessionId) => {
      const inheritedProviderId = getSessionProvider(sessionId);
      await backfillSessionMeta(
        getDbClient().drizzle,
        sessionId,
        {
          source: 'learn',
          workspaceKind: 'dialogue',
          permissionMode: 'acceptEdits',
          ...(inheritedProviderId ? { providerId: inheritedProviderId } : {}),
        },
        logger,
      );
      emitSessionCreated(sessionId);
    },
    ...(deps.fetchHubSkill ? { fetchHubSkill: deps.fetchHubSkill } : {}),
    logger,
  });

  _controller = controller;
  _offMakerEvents = deps.maker.on((event) => {
    if (event.type === 'session:created') controller.notifySessionAlive(event.session);
  });
  logger.info('[learn-host] started');
  startupReady = controller
    .resume()
    .then((keep) => sweepOrphans(keep))
    .catch((err) => {
      logger.warn('[learn-host] resume/sweep failed (non-fatal)', { error: String(err) });
    });
  void startupReady;
  return controller;
}

export function getLearnController(): LearnController | null {
  return _controller;
}

export async function resetLearnController(): Promise<void> {
  _offMakerEvents?.();
  _offMakerEvents = null;
  const controller = _controller;
  _controller = null;
  if (controller) await controller.dispose();
}
