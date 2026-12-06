import { and, eq } from 'drizzle-orm';
import { botInvitationProgress } from '../../../shared/botInvitation.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { missingBotModelError } from '../../../shared/ipc-errors.js';
import { coordinateBotCanonicalReplacement } from '../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { privateBotWorkspace } from '../../maker-ipc/botWorkspaceRuntime.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { getDbClient } from '../client/current.js';
import type { BotsReplaceCanonicalSessionResult } from '../client/tx/types.js';
import { sessionToCamel } from '../mapper.js';
import { botProfiles, botProfileVersions, sessions } from '../schema.js';
import { openSession } from '../sessionOpening.js';
import { botSessionPayload, botSessionRouteFields } from './botSessionCore.js';

export interface CreateBotCanonicalSessionInput {
  botId: string;
  expectedCanonicalSessionId: string | null;
  expectedProfileVersion: number;
  /** Repair a dangling profile pointer only; never renew a task that still exists. */
  recoverMissingOnly?: boolean;
}

export type CreateBotCanonicalSessionResult = {
  created: boolean;
  canonicalSessionId: string;
  session: ReturnType<typeof sessionToCamel>;
  /** True when created via the trusted host-only take-over path without a usable model route yet. */
  missingModel?: boolean;
};

export type CreateBotCanonicalSessionHostOptions = {
  /** Host-only flag for explicit cloud take-over; never accepted from renderer IPC payloads. */
  allowMissingModel?: boolean;
};

type CanonicalLinkReconciliation = {
  status:
    | 'unchanged'
    | 'repaired-mirror'
    | 'migrated'
    | 'missing-pointer'
    | 'missing-session'
    | 'conflict';
  canonicalSessionId: string | null;
};

interface CanonicalPorts {
  captureOwner(): { client: ReturnType<typeof getDbClient>; userDataDir: string; assertCurrent(): void };
  readPrimaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
  reconcileProfileFolder(botId: string, assertCurrent: () => void): Promise<{ from: number; to: number } | null>;
  closeSession(sessionId: string): Promise<unknown>;
  onChanged(botId: string): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

type CanonicalOwner = ReturnType<CanonicalPorts['captureOwner']>;

export async function reconcileBotCanonicalLink(
  botId: string,
  client: ReturnType<typeof getDbClient>,
  warn: CanonicalPorts['warn'],
): Promise<CanonicalLinkReconciliation> {
  try {
    return await client.tx<CanonicalLinkReconciliation>('bots.reconcileCanonicalLink', {
      botId,
      now: Date.now(),
    });
  } catch (error) {
    // A failed reconciliation must never make us guess a Session. Consumers
    // treat this as a closed recovery state and surface health/repair UI.
    warn('canonical link reconciliation failed closed', { botId, error: String(error) });
    return { status: 'conflict', canonicalSessionId: null };
  }
}

function parseJson(value: string, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : fallback;
  } catch {
    return fallback;
  }
}

export function createBotCanonicalSessionCore(ports: CanonicalPorts) {
  const createBotCanonicalSessionUnlocked = async (
    input: CreateBotCanonicalSessionInput,
    owner: CanonicalOwner,
    beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions,
  ): Promise<CreateBotCanonicalSessionResult> => {
    if (typeof input.botId !== 'string') throwIpcError('INVALID_PARAMS', 'botId 必须是字符串');
    const botId = input.botId.trim();
    if (!botId) throwIpcError('INVALID_PARAMS', 'botId 不能为空');
    if (botId.length > 128) throwIpcError('INVALID_PARAMS', 'botId 超过长度上限 128');
    const expectedCanonicalSessionId = input.expectedCanonicalSessionId;
    if (!Number.isInteger(input.expectedProfileVersion) || input.expectedProfileVersion < 1) {
      throwIpcError('INVALID_PARAMS', 'expectedProfileVersion 必须是正整数');
    }
    const expectedProfileVersion = input.expectedProfileVersion;
    owner.assertCurrent();
    const client = owner.client;
    const db = client.drizzle;
    const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
    if (profile.status !== 'active' && profile.status !== 'paused') {
      throwIpcError('PRECONDITION_FAILED', `Bot 当前状态为 ${profile.status}`);
    }
    owner.assertCurrent();
    const canonicalResolution = await reconcileBotCanonicalLink(botId, client, ports.warn);
    const authoritativeCanonicalSessionId = canonicalResolution.canonicalSessionId;
    const recoverableCompatibilityMirror =
      input.recoverMissingOnly === true &&
      canonicalResolution.status === 'missing-session' &&
      profile.canonicalSessionId === expectedCanonicalSessionId;
    if (input.recoverMissingOnly) {
      if (
        !expectedCanonicalSessionId ||
        (authoritativeCanonicalSessionId !== expectedCanonicalSessionId &&
          !recoverableCompatibilityMirror)
      ) {
        throwIpcError('PRECONDITION_FAILED', 'Bot 主任务已变化，请刷新后重试');
      }
      const [existingCanonical] = await db
        .select({ id: sessions.id, status: sessions.status })
        .from(sessions)
        .where(eq(sessions.id, expectedCanonicalSessionId))
        .limit(1);
      if (existingCanonical && existingCanonical.status !== 'deleted') {
        throwIpcError('PRECONDITION_FAILED', 'Bot 主任务仍然存在，不能按丢失任务恢复');
      }
    }
    const [profileVersion] = await db
      .select()
      .from(botProfileVersions)
      .where(
        and(
          eq(botProfileVersions.botId, botId),
          eq(botProfileVersions.version, profile.currentVersion),
        ),
      )
      .limit(1);
    if (!profileVersion) throwIpcError('PRECONDITION_FAILED', 'Bot 当前 Profile 版本不存在');

    // Ensure the Profile-owned workspace before opening the SQLite write
    // transaction. It survives every Session generation and every lost CAS.
    const now = Date.now();
    const sessionId = resolveBusinessSessionId(undefined);
    const config = parseJson(profileVersion.capabilitiesJson);
    const invitation = botInvitationProgress(config.invitation);
    if (invitation && invitation.stage !== 'ready' && invitation.stage !== 'welcome')
      throwIpcError('PRECONDITION_FAILED', '伙伴正在准备见面');
    const primaryRoute = await ports.readPrimaryRoute(config);
    const missingModel = !primaryRoute;
    if (missingModel && !hostOptions?.allowMissingModel) {
      throw missingBotModelError();
    }
    owner.assertCurrent();
    const workspace = await privateBotWorkspace(botId, readBotProjectMode(config), { ownerUserDataPath: () => owner.userDataDir });
    const { value: result } = await openSession({ id: sessionId, now, source: 'bot', assertCurrent: owner.assertCurrent,
      body: { title: profile.displayName, ...workspace, ...botSessionRouteFields(config, primaryRoute) },
    }, async (insertRow, assertCurrent) => {
      await beforeCommit?.();
      assertCurrent();
      return client.tx<BotsReplaceCanonicalSessionResult>('bots.replaceCanonicalSession', {
        botId,
        expectedCanonicalSessionId: recoverableCompatibilityMirror ? null : expectedCanonicalSessionId,
        compatibilityMissingCanonicalSessionId: recoverableCompatibilityMirror ? expectedCanonicalSessionId : null,
        expectedProfileVersion,
        session: botSessionPayload(insertRow),
        now,
      });
    });
    const canonicalSessionId = result.canonicalSessionId;
    const archivedCanonicalSessionId = result.archivedCanonicalSessionId;
    const created = result.created;

    owner.assertCurrent();
    if (!canonicalSessionId) {
      throwIpcError('PRECONDITION_FAILED', 'Bot 主任务创建失败');
    }
    if (archivedCanonicalSessionId) {
      await ports.closeSession(archivedCanonicalSessionId)
        .catch(() => undefined);
      // The Profile workspace survives recovery of a missing/deleted task.
    }
    const [canonical] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, canonicalSessionId))
      .limit(1);
    owner.assertCurrent();
    if (!canonical) throwIpcError('NOT_FOUND', 'Bot 主任务不存在');
    ports.onChanged(botId);
    return {
      created,
      canonicalSessionId,
      ...(missingModel ? { missingModel: true } : {}),
      session: sessionToCamel({
        ...canonical,
        messageCount: 0,
        latestMessageContent: null,
        latestMessageRole: null,
      }),
    };
  };

  const createBotCanonicalSessionPrepared = async (
    input: CreateBotCanonicalSessionInput,
    owner: CanonicalOwner,
    beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions,
  ) => {
    // Bring legacy pointer-only profiles into the link registry before any
    // create/replace CAS. Once a canonical link exists, the worker transaction
    // compares against that link rather than trusting the compatibility mirror.
    owner.assertCurrent();
    await reconcileBotCanonicalLink(input.botId, owner.client, ports.warn);
    owner.assertCurrent();
    const previousSessionId = input.expectedCanonicalSessionId;
    if (!previousSessionId) return createBotCanonicalSessionUnlocked(input, owner, beforeCommit, hostOptions);
    return coordinateBotCanonicalReplacement(previousSessionId, () =>
      createBotCanonicalSessionUnlocked(input, owner, beforeCommit, hostOptions),
    );
  };

  return async (input: CreateBotCanonicalSessionInput, beforeCommit?: () => Promise<void>,
    hostOptions?: CreateBotCanonicalSessionHostOptions): Promise<CreateBotCanonicalSessionResult> => {
    const owner = ports.captureOwner();
    /*
      解析主任务前先把家里的文件收进来。用户拿编辑器改完 SOUL.md、
      或者伙伴自己改完自己的灵魂,都在这一刻变成一个新版本;现有主任务
      的下一轮会按新版本组装，不需要更换任务。

      放在锁外面:它只读文件、按需派生版本,不碰 canonical 指针,与替换协调器
      要保护的东西不重叠。失败已在内部吞掉并记一笔,最坏是这一轮还用旧身份。
    */
    owner.assertCurrent();
    const derived = await ports.reconcileProfileFolder(input.botId, owner.assertCurrent);
    owner.assertCurrent();
    if (!derived) return createBotCanonicalSessionPrepared(input, owner, beforeCommit, hostOptions);
    // The host itself just folded the user's file edit into a new version. A caller
    // that saw the version before it is not racing a concurrent change; any other
    // mismatch still loses the create CAS.
    ports.onChanged(input.botId);
    return createBotCanonicalSessionPrepared(input.expectedProfileVersion === derived.from
      ? { ...input, expectedProfileVersion: derived.to }
      : input, owner, beforeCommit, hostOptions);
  };
}
