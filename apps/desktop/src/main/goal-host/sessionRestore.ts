import type { Session, SessionMeta } from '@cindy/maker-core';

import { getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { markOrcaMcpHydratedIfNeeded } from '../maker-ipc/orcaMcpHydrationCache.js';
import { preparePersistedOrcaSessionStart } from '../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import { wireSessionToIpc } from '../maker-ipc/register.js';
import { isPluginEngineTask } from '../maker-host/engineKind.js';
import { hydrateSessionProvider } from '../maker-host/session-provider-store.js';
import { whenColdCodexMarkerSweepSettled } from '../maker-host/user-prompt-runtime-invalidation.js';
import { readWindowUserPrompt } from '../maker-host/userPromptWindowRead.js';
import type { SessionLike } from './types.js';

/** A live Maker session of any engine (plugin engines included, 2026-11-25). */
type GoalRestoreLiveSession = SessionLike;

interface GoalSessionRestoreMaker {
  getSession(sessionId: string): GoalRestoreLiveSession | undefined;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(opts: MakerSessionCreateOpts): Promise<Session>;
  /** 「读取 userPrompt」与「捕获启动代数」的同边界读取（maker-core）。 */
  readLatestStartupUserPrompt?(
    read: () => string | undefined | Promise<string | undefined>,
  ): Promise<{ userPrompt: string | undefined; generation: number }>;
}

interface GoalSessionRow {
  providerId: string | null;
}

/** Injectable seams keep the dormant-session restore ordering deterministic in tests. */
export interface RestoreGoalSessionDeps {
  maker: GoalSessionRestoreMaker;
  warn(message: string, meta: Record<string, unknown>): void;
  getSessionRow?: (sessionId: string) => Promise<GoalSessionRow | null>;
  hydrateProvider?: (sessionId: string, providerId: string | null) => void;
  prepareOrcaStart?: (sessionId: string, opts: MakerSessionCreateOpts) => Promise<boolean>;
  markOrcaHydrated?: (sessionId: string, opts: MakerSessionCreateOpts) => void;
  wireSession?: (session: Session) => void;
  /** 覆盖启动提示词终读的 seam（测试注入固定读值）；缺省走 maker 同边界读取。 */
  readLatestStartupPrompt?: () => Promise<{ userPrompt: string | undefined; generation: number }>;
}

/**
 * Resume a dormant Goal session with the same persisted Orca context as SEND.
 * Orca options must be reconstructed before Maker's singleflight boundary so a
 * concurrent rehydrate can only join a correctly configured startup.
 */
export async function restoreSessionForGoal(
  sessionId: string,
  deps: RestoreGoalSessionDeps,
): Promise<SessionLike | undefined> {
  const live = deps.maker.getSession(sessionId);
  // A failed close leaves the Session in Maker's live map with status=error.
  // Do not hand that poisoned object back to Goal: Maker.createSession owns the
  // retry-close-then-rebuild boundary for this exact state.
  if (live && live.getStatus?.() !== 'error') {
    // 栅栏/关停门（评审 PRRT_kwDOTgdRUs6_3Rxe）：保存触发的软退役在闲态落定
    // 后落到下方重建路径（maker 等待关停后按 id 重建，重建自带新鲜读值与冷
    // 清扫等待）；已起关停同样重建。'deferred'（后台仍忙）按原运行时快速
    // 返回，回合收口收敛。Goal 直发不经发送事务的预检分支，门在这里闭合。
    const closingNow = live.hasStartedClosing?.()
      ? true
      : live.hasPendingSoftRetirement?.()
        ? (await live.closeAfterCurrentTurn?.({ soft: true })) === 'closed'
        : false;
    if (!closingNow) return live;
  }

  const meta = await deps.maker.getSessionMeta(sessionId).catch(() => null);
  if (!meta) {
    deps.warn('[goal-host] cannot resume session (no meta)', { sessionId });
    return undefined;
  }
  // A plugin-engine task (docs/plans/acp-plugin-bridge.md) resumes on its own engine: the row's
  // providerId names it, and an engine on another computer of the same account stays there.
  const pluginEngine = isPluginEngineTask(meta);

  try {
    const row = await (deps.getSessionRow ?? getSessionRowSnapshot)(sessionId);
    const opts: MakerSessionCreateOpts = {
      id: sessionId,
      agentKind: meta.agentKind,
      workingDir: meta.workDir,
      model: meta.model,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      fastMode: meta.fastMode,
      resumeSessionId: meta.sdkSessionId,
      remoteHostId: meta.remoteHostId,
      ...(pluginEngine && meta.agentDeviceId ? { agentDeviceId: meta.agentDeviceId } : {}),
      ...(pluginEngine ? { fastMode: false } : {}),
      // A persisted null explicitly selects the Cindy default route for Pi;
      // only a missing row has no route value to pass through.
      providerId: row?.providerId,
    };

    await (deps.prepareOrcaStart ?? preparePersistedOrcaSessionStart)(sessionId, opts);
    (deps.hydrateProvider ?? hydrateSessionProvider)(sessionId, row?.providerId ?? null);

    // 自定义提示词「保存即退役」：Goal 恢复绕过 register.ts 的 admit 终读，
    // 这里补同边界的最新读取与代数配对安装；缺读会用存档旧指令恢复（评审
    // PRRT_kwDOTgdRUs6_0rSJ）。仅本机任务；读取失败/不可用时保留存档快照且
    // 不安装代数（PRRT_kwDOTgdRUs6_aF9_ 口径），后续保存仍会栅栏命中。
    const applyFreshStartupPrompt = async (): Promise<void> => {
      const readLatestStartupPrompt = deps.readLatestStartupPrompt
        ?? (deps.maker.readLatestStartupUserPrompt
          ? () => deps.maker.readLatestStartupUserPrompt!(readWindowUserPrompt)
          : undefined);
      if (!readLatestStartupPrompt) return;
      const fresh = await readLatestStartupPrompt();
      if (typeof fresh.userPrompt !== 'string') return; // 保留存档快照，不装代数
      // CreateOpts 的三处 userPrompt 通道均 readonly；仓库惯例用局部投影
      // 解除（register.ts admit 的 mutableCast 先例）。
      const mutable = opts as {
        userPrompt?: string;
        hostStartupPreferences?: { userPrompt?: string };
        startupUserPromptGeneration?: number;
      };
      mutable.userPrompt = fresh.userPrompt;
      mutable.hostStartupPreferences = {
        ...mutable.hostStartupPreferences,
        userPrompt: fresh.userPrompt,
      };
      mutable.startupUserPromptGeneration = fresh.generation;
    };
    const localTask = !pluginEngine && !opts.remoteHostId && !opts.agentDeviceId;
    if (localTask) {
      // 冷 Codex 恢复竞态窗：保存刚推进代数而本轮标记清扫仍在写入时，直接
      // 建会话会读到残留 true 并跳过新 developerInstructions（评审
      // PRRT_kwDOTgdRUs6_2xC3）。等本轮清扫落定再读值/建会话（无清扫在途
      // 时立即返回，与 register admit 同口径）。
      await whenColdCodexMarkerSweepSettled();
      await applyFreshStartupPrompt();
    }

    // 终读与建会话之间落进的保存会让发布点栅栏软关新实例，而目标模式直发
    // 不重建（评审 PRRT_kwDOTgdRUs6_1EYL）。返回前确认实例仍可发：已被关停
    // 则重新终读并重建一次（maker.createSession 等关停后按 id 重建）；重建
    // 实例仍被关停就如实返回，由目标控制器下轮唤醒收敛。
    let session = await deps.maker.createSession(opts);
    if (localTask && session.hasStartedClosing()) {
      await applyFreshStartupPrompt();
      const rebuilt = await deps.maker.createSession(opts);
      if (!rebuilt.hasStartedClosing()) session = rebuilt;
    }
    (deps.markOrcaHydrated ?? markOrcaMcpHydratedIfNeeded)(session.id, opts);
    (deps.wireSession ?? wireSessionToIpc)(session);
    return session;
  } catch (err) {
    deps.warn('[goal-host] ensureSession createSession failed', {
      sessionId,
      error: String(err),
    });
    return undefined;
  }
}
