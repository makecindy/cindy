import { describe, expect, it, vi } from 'vitest';
import type { SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import {
  createContextOverflowRollover,
  persistedUserContentToWireMessage,
  type ContextOverflowRolloverDeps,
  type OverflowSourceMessage,
} from '../contextOverflowRollover';
import { replayContextRecoveryWithPorts, type ReplayContextRecoveryPorts } from '../contextRecoveryAssembly';
import { acceptedAttachmentReplay } from '../attachmentReplay';
import {
  createMakerSendTransaction,
  type MakerSendTransactionDeps,
  type MakerSendTransactionSession,
} from '../makerSendTransaction';
import {
  assertSharedGuestMemoryAllowed,
  isSharedGuestMemoryBlocked,
} from '../../maker-host/sharedGuestMemoryGuard.js';
import { isSharedGuestTurnActive } from '../../maker-host/sharedGuestTurnRegistry.js';

function msg(
  role: string,
  content: unknown,
  clientId: string,
  createdAt: number,
): OverflowSourceMessage {
  return { role, content, clientId, createdAt };
}

function createGuestSession(
  id: string,
  mode: 'ask' | 'bypassPermissions',
  onSend: (options: SessionSendOptions) => void,
): MakerSendTransactionSession {
  return {
    id,
    instanceId: `inst-${id}`,
    agentKind: 'codex',
    workDir: '/fixture',
    remoteHostId: null,
    capabilities: {
      turnPermissionPolicy: {
        supported: { supported: true },
        unsupportedPermissionModes: ['bypassPermissions'],
      },
    } as MakerSendTransactionSession['capabilities'],
    stablePermissionModeState: { mode, generation: 0 },
    stablePlanModeState: { enabled: false, generation: 0 },
    getStatus: () => 'active',
    isTurnRunning: vi.fn(() => false),
    send: vi.fn(async (_message: UserMessage | string, options?: SessionSendOptions) => {
      await options?.afterTurnReserved?.();
      onSend(options ?? {});
      return { accepted: true } satisfies SessionSendResult;
    }),
  };
}

function createSendDeps(session: MakerSendTransactionSession): MakerSendTransactionDeps {
  return {
    planOrcaRosterNote: async () => null,
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'plain',
    readMcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
    readScheduledPermissions: async () => ({ permissionMode: 'ask', planModeEnabled: false }),
    getSession: (sessionId: string) => (sessionId === session.id ? session : undefined),
    closeSession: async () => {},
    closeSessionIfCurrent: async () => {},
    preflightBotRuntimeResources: async () => {},
    getSessionMeta: async () => ({ title: 'shared task' }),
    ensureRemoteReadyForSessionStart: async () => {},
    checkWorkDirExists: async () => true,
    statDirectory: async () => ({ isDirectory: () => false }),
    isOrcaMcpHydrated: () => true,
    buildCreateOptsWithStderr: opts => opts,
    synthesizeOrcaVendorOptionsFromDb: async () => false,
    readSessionExtraDirsFromDb: async () => [],
    readSessionWorkingDirFromDb: async () => null,
    readSessionWorkingDirState: async () => ({ exists: false, workingDir: null }),
    readWorkingDirectoryRecoveryCreateOpts: async () => ({
      agentKind: 'codex', workingDir: '/fixture', model: 'gpt-5.4',
    }),
    withRehydrateCloseSuppressed: async (_sessionId, fn) => await fn(),
    bootstrapSession: async () => ({
      session: createGuestSession('unused', 'ask', () => {}),
      didInjectOrcaInstructions: false,
      didInjectProjectContext: false,
    }),
    markOrcaRoleIfNeeded: async () => {},
    broadcastSessionCreated: () => {},
    prepareSendUserMessage: async (_sessionId, message) => message as UserMessage | string,
    createDbMessage: async () => {},
    linkPiUserEntry: async () => true,
    previewUserPrompt: () => {},
    dispatchUserPromptPreview: () => {},
    commitUserPromptPreview: () => {},
    rollbackUserPromptPreview: () => {},
    isSessionRunningError: () => false,
    log: { info: () => {}, warn: () => {} },
  } as MakerSendTransactionDeps;
}

function createRolloverDeps(source: OverflowSourceMessage[]): ContextOverflowRolloverDeps & {
  replayUserMessage: ReturnType<typeof vi.fn<ContextOverflowRolloverDeps['replayUserMessage']>>;
  getLiveSession: ReturnType<typeof vi.fn>;
  closeSession: ReturnType<typeof vi.fn>;
  commitRebuild: ReturnType<typeof vi.fn>;
  setPendingHandoff: ReturnType<typeof vi.fn>;
  onRebuilt: ReturnType<typeof vi.fn>;
} {
  return {
    getSessionRow: vi.fn(async () => ({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 0,
      contextWindow: 200_000,
      model: 'gpt-5.4',
      providerId: 'openai',
      workingDir: '/fixture',
    })),
    listMessages: vi.fn(async () => source),
    findLatestUser: vi.fn(async () => null),
    findLatestRebuildMeta: vi.fn(async () => null),
    getLiveSession: vi.fn(() => ({ instanceId: 'inst-live', getTurnGeneration: () => 1, isTurnRunning: () => false })),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(async () => undefined),
    closeSession: vi.fn(async () => undefined),
    resolveVerifiedWindow: vi.fn(() => null),
    drainPersistQueue: vi.fn(async () => undefined),
    commitRebuild: vi.fn(async () => undefined),
    setPendingHandoff: vi.fn(),
    readPendingHandoffGeneration: vi.fn(() => 1),
    replayUserMessage: vi.fn<ContextOverflowRolloverDeps['replayUserMessage']>(async () => ({ accepted: true })),
    hasExternalRecoveryOwner: vi.fn(() => false),
    onRebuilt: vi.fn(),
    withCloseSuppressed: async <T>(_sessionId: string, fn: () => Promise<T>) => fn(),
    log: { info: vi.fn(), warn: vi.fn() },
  };
}

describe('shared guest memory guard on context-overflow replay', () => {
  it.each(['ask', 'bypassPermissions'] as const)(
    'keeps the shared member turn guarded when the guest message is replayed after context overflow (%s)',
    async mode => {
      const sessionId = `shared-guest-overflow-${mode}`;
      const guestAuthor = {
        memberId: 'm-1',
        displayName: '张三',
        accountId: 'acc',
        sharedTaskId: 'st',
        sessionId,
      };
      const source: OverflowSourceMessage[] = [
        msg('user', '先做 A', 'u1', 1),
        msg('assistant', '做完 A', 'a1', 2),
        { ...msg('user', '再做 B', 'u2', 3), agentMeta: { sharedTaskAuthor: guestAuthor } },
      ];
      let observed: {
        guestTurn: boolean;
        memoryBlocked: boolean;
        requesterAuthority?: string;
        memoryNeedsOwnerConfirmation?: boolean;
      } | undefined;
      const session = createGuestSession(sessionId, mode, options => {
        observed = {
          guestTurn: isSharedGuestTurnActive(sessionId),
          memoryBlocked: isSharedGuestMemoryBlocked(sessionId),
          requesterAuthority: options.turnPermissionPolicy?.autoReviewContext?.requesterAuthority,
          memoryNeedsOwnerConfirmation: options.turnPermissionPolicy
            ?.forceConfirmToolCall('mcp__cindy_memory__call_tool', { name: 'memory_read' }) === true,
        };
      });
      const transaction = createMakerSendTransaction(createSendDeps(session));
      const replayPorts = {
        getDbClient: () => ({
          drizzle: {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: async () => [{ workingDir: '/fixture', agentKind: 'codex', permissionMode: mode }],
                }),
              }),
            }),
          },
        }),
        sessions: {},
        eq: vi.fn(),
        dbToMakerAgentKind: () => 'codex',
        buildCreateOptsWithStderr: () => ({ extraDirs: [], writableDirs: [] }),
        withCindyMakeProjectUse: (_home: string, _dir: string, run: () => Promise<unknown>) => run(),
        app: { getPath: () => '/fixture' },
        persistedUserContentToWireMessage,
        readAutoReviewHistory: vi.fn(async () => []),
        restoreAutoReviewUserIntent: vi.fn(() => ''),
        readContextRecoverySession: async () => ({ status: 'active' }),
        canContinueContextRecovery: () => true,
        isHeadlessGhostSetupTurn: () => false,
        bindingStore: { findByTarget: () => null },
        PI_CACHE_RECOVERY_EXPECTATION: Symbol(),
        INHERITED_CAPABILITY_SELECTION: Symbol(),
        AUTO_REVIEW_SOURCE_CONTENT: Symbol(),
        AUTO_REVIEW_USER_INTENT: Symbol(),
        readAutoReviewUserText: () => '',
        sendToAgentAcceptedUnlocked: (
          id: string,
          wire: Parameters<typeof persistedUserContentToWireMessage>[0],
          createOpts: Parameters<typeof transaction.sendToAgentAccepted>[2],
          sendOpts: Parameters<typeof transaction.sendToAgentAccepted>[3],
        ) => {
          expect(acceptedAttachmentReplay(sendOpts)).toBeDefined();
          return transaction.sendToAgentAccepted(id, wire as never, createOpts, sendOpts);
        },
      } as unknown as ReplayContextRecoveryPorts;
      const deps = createRolloverDeps(source);
      deps.replayUserMessage.mockImplementation(async (id, content, wire, recovery) =>
        replayContextRecoveryWithPorts(replayPorts, id, content, wire, recovery));
      const rollover = createContextOverflowRollover(deps);
      rollover.claim(sessionId);

      await expect(
        rollover.tryRecover(sessionId, { reason: 'context-overflow', message: 'prompt too long' }),
      ).resolves.toBe(true);

      expect(session.send).toHaveBeenCalledOnce();
      expect(observed?.guestTurn).toBe(true);
      if (mode === 'bypassPermissions') {
        expect(observed?.memoryBlocked).toBe(true);
        expect(() => assertSharedGuestMemoryAllowed(sessionId)).toThrow(/owner confirmation/i);
      } else {
        expect(observed?.memoryBlocked).toBe(false);
        expect(observed?.requesterAuthority).toBe('guest');
        expect(observed?.memoryNeedsOwnerConfirmation).toBe(true);
      }
    },
  );
});
