import { randomUUID } from 'node:crypto';

import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';

import {
  AGENT_APP_AUTO_UPDATE_TOOL_NAME,
  AGENT_APP_UPDATE_HOST_CONFIRMATION,
  AGENT_APP_UPDATE_TOOL_NAME,
} from './constants.js';

export interface AgentAppUpdateCaller {
  sessionId: string;
  sessionInstanceId: string;
}

export interface AgentAppUpdateCheck {
  status: string;
  currentVersion: string;
  targetVersion?: string;
  reason?: string;
}

export type AgentAppUpdateApplyResult =
  | { status: 'relaunching'; targetVersion?: string }
  | { status: 'failed'; reason: string; errorCode?: string; stagedVersion?: string };

const FAILURE_REASON_KEYS: Record<string, string> = {
  download_failed: 'downloadFailed',
  manifest_failed: 'manifestFailed',
  manual_download: 'manualDownload',
  idle: 'noUpdate',
  version_changed: 'versionChanged',
  relaunch_cancelled: 'notRestarted',
  not_ready: 'notReady',
  relaunch_not_started: 'updaterNotStarted',
  relaunch_in_progress: 'relaunchInProgress',
  updater_spawn_failed: 'updaterNotStarted',
  unsupported: 'unsupported',
  linux_installation_unsupported: 'unsupported',
  windows_vc_runtime_missing: 'unsupported',
};

export interface AgentAppUpdateMarker {
  requestId: string;
  sessionId: string;
  fromVersion: string;
  targetVersion?: string;
  requestedAt: number;
  pid: number;
}

type PermissionRequest = Extract<InteractionRequest, { kind: 'permission' }>;

export interface AgentAppUpdateOwner {
  readonly ownerId: string;
}

export type AgentAppUpdateNotifyOutcome = 'written' | 'task-missing';

export interface AgentAppUpdateDeps {
  appVersion(): string;
  platform: NodeJS.Platform;
  supportsUnattendedInstall(): boolean;
  pid: number;
  now(): number;
  check(options?: { refreshChannel?: boolean }): Promise<AgentAppUpdateCheck>;
  apply(options: {
    expectedVersion?: string;
    beforeRelaunch: () => Promise<boolean>;
    beforeSpawn?: () => boolean;
  }): Promise<AgentAppUpdateApplyResult>;
  readAutoUpdate(): boolean;
  writeAutoUpdate(enabled: boolean): boolean;
  resolveCaller(caller: AgentAppUpdateCaller): 'owner' | 'not-owner' | 'unavailable';
  countOtherRunningTasks(callerSessionId: string): number;
  hasBackgroundWork(): Promise<boolean>;
  requestHostPermission(
    sessionId: string,
    sessionInstanceId: string,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<InteractionDecision | null>;
  waitForCallerTurnToEnd(caller: AgentAppUpdateCaller): Promise<void>;
  captureOwner(): AgentAppUpdateOwner | null;
  isOwnerCurrent(owner: AgentAppUpdateOwner): boolean;
  marker: {
    list(owner: AgentAppUpdateOwner): AgentAppUpdateMarker[];
    add(owner: AgentAppUpdateOwner, record: AgentAppUpdateMarker): void;
    remove(owner: AgentAppUpdateOwner, requestId: string): void;
  };
  notify(
    owner: AgentAppUpdateOwner,
    sessionId: string,
    clientId: string,
    text: string,
  ): Promise<AgentAppUpdateNotifyOutcome>;
  compareVersions(candidate: string | undefined, current: string): string;
  translate(key: string): string;
  logger?: { info?(msg: string, meta?: unknown): void; warn?(msg: string, meta?: unknown): void };
}

type ToolResult = Record<string, unknown>;

const UNDELIVERED_REASONS = new Set([
  'no_interaction_route',
  'interaction_handler_failed',
  'duplicate_request_id',
]);
const MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface PendingNotice {
  ownerId: string;
  sessionId: string;
  clientId: string;
  message: string;
}
const UPDATABLE_STATUSES = new Set(['available', 'ready', 'downloading']);
const HINT_SESSION_LIMIT = 500;

function interpolate(template: string, args: Record<string, string | number>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : match,
  );
}

function ownerTurnRequired(): ToolResult {
  return {
    ok: false,
    errorCode: 'OWNER_TURN_REQUIRED',
    message:
      '只有当前 Cindy 用户本人在本机、手机远程或私聊中发起的请求才能更新 Cindy；自动化、其他任务、群成员或共享任务成员的消息不能触发。',
  };
}

function callerUnavailable(): ToolResult {
  return { ok: false, errorCode: 'CALLER_UNAVAILABLE', message: '当前任务实例已结束或不再有效。' };
}

export function createAgentAppUpdateService(deps: AgentAppUpdateDeps) {
  const text = (key: string, args: Record<string, string | number> = {}) =>
    interpolate(deps.translate(key), args);
  let flow: { kind: 'confirming' | 'installing'; targetVersion?: string } | null = null;
  let autoUpdateConfirming = false;
  const hintedSessions = new Set<string>();

  const decide = async (
    caller: AgentAppUpdateCaller,
    request: PermissionRequest,
  ): Promise<'allow' | 'deny' | 'timeout' | 'undelivered' | 'unavailable'> => {
    const decision = await deps.requestHostPermission(
      caller.sessionId,
      caller.sessionInstanceId,
      request,
      new AbortController().signal,
    );
    if (!decision || decision.kind !== 'permission') return 'unavailable';
    if (decision.behavior === 'allow') return 'allow';
    if (decision.reason && UNDELIVERED_REASONS.has(decision.reason)) return 'undelivered';
    if (decision.reason && /timeout/.test(decision.reason)) return 'timeout';
    return 'deny';
  };

  const declined = (outcome: 'deny' | 'timeout' | 'undelivered' | 'unavailable'): ToolResult => {
    if (outcome === 'unavailable') return callerUnavailable();
    if (outcome === 'undelivered') {
      return {
        ok: false,
        errorCode: 'CONFIRMATION_UNAVAILABLE',
        message: '确认卡没有送达用户，未做任何更改。',
      };
    }
    return {
      status: outcome === 'timeout' ? 'confirmation_timeout' : 'declined',
      message: '用户没有确认，未做任何更改。',
    };
  };

  const buildInstallCard = async (
    caller: AgentAppUpdateCaller,
    from: string,
    to: string,
  ): Promise<PermissionRequest> => {
    const others = deps.countOtherRunningTasks(caller.sessionId);
    const background = await deps.hasBackgroundWork().catch(() => true);
    const lines = [
      text('update.agentInstall.versions', { from, to }),
      ...(others > 0 ? [text('update.agentInstall.otherTasks', { count: others })] : []),
      ...(background ? [text('update.agentInstall.backgroundWork')] : []),
      ...(others === 0 && !background ? [text('update.agentInstall.noOtherTasks')] : []),
      text('update.agentInstall.thisTask'),
      text('update.agentInstall.remote'),
      ...(deps.platform === 'linux' && !deps.supportsUnattendedInstall()
        ? [text('update.agentInstall.linuxAuth')]
        : []),
    ];
    return {
      kind: 'permission',
      requestId: randomUUID(),
      toolName: AGENT_APP_UPDATE_TOOL_NAME,
      title: text('update.agentInstall.title', { version: to }),
      description: lines.join('\n'),
      input: { from, to },
      metadata: { hostOwnedConfirmation: AGENT_APP_UPDATE_HOST_CONFIRMATION },
    };
  };

  const restartMessage = (marker: AgentAppUpdateMarker): string => {
    const version = deps.appVersion();
    return deps.compareVersions(version, marker.fromVersion) === 'newer'
      ? text('update.agentInstall.succeeded', { version, from: marker.fromVersion })
      : [
          text('update.agentInstall.failed', { version }),
          text('update.agentInstall.retryHint'),
        ].join(' ');
  };

  const failureMessage = (
    request: AgentAppUpdateMarker,
    failure: { errorCode?: string; stagedVersion?: string },
  ): string =>
    [
      text('update.agentInstall.failed', { version: deps.appVersion() }),
      text(
        `update.agentInstall.reasons.${FAILURE_REASON_KEYS[failure.errorCode ?? ''] ?? 'generic'}`,
        {
          version: failure.stagedVersion ?? '',
          confirmed: request.targetVersion ?? '',
        },
      ),
      text('update.agentInstall.retryHint'),
    ].join(' ');

  const pendingNotices: PendingNotice[] = [];
  const queueNotice = (notice: PendingNotice) => {
    pendingNotices.push(notice);
  };
  const flushNotices = async () => {
    const owner = deps.captureOwner();
    if (!owner) return;
    for (const notice of [...pendingNotices]) {
      if (notice.ownerId !== owner.ownerId || !pendingNotices.includes(notice)) continue;
      try {
        await deps.notify(owner, notice.sessionId, notice.clientId, notice.message);
      } catch (error) {
        deps.logger?.warn?.('agent app update notice failed; will retry', { error: String(error) });
        continue;
      }
      const index = pendingNotices.indexOf(notice);
      if (index >= 0) pendingNotices.splice(index, 1);
    }
  };

  const deliverRestartResults = async (owner: AgentAppUpdateOwner) => {
    for (const record of deps.marker.list(owner)) {
      if (record.pid === deps.pid) continue;
      if (deps.now() - record.requestedAt > MARKER_MAX_AGE_MS) {
        deps.marker.remove(owner, record.requestId);
        continue;
      }
      try {
        await deps.notify(
          owner,
          record.sessionId,
          `agent-app-update:${record.requestId}`,
          restartMessage(record),
        );
      } catch (error) {
        deps.logger?.warn?.('agent app update result notice failed; will retry', {
          error: String(error),
        });
        continue;
      }
      deps.marker.remove(owner, record.requestId);
    }
  };

  const recordRestart = (owner: AgentAppUpdateOwner, request: AgentAppUpdateMarker): boolean => {
    if (!deps.isOwnerCurrent(owner)) return false;
    try {
      deps.marker.add(owner, request);
      return true;
    } catch (error) {
      deps.logger?.warn?.('agent app update marker write failed; not restarting', {
        error: String(error),
      });
      return false;
    }
  };

  const runInstall = async (
    caller: AgentAppUpdateCaller,
    owner: AgentAppUpdateOwner,
    request: AgentAppUpdateMarker,
  ) => {
    let failure: { errorCode?: string; stagedVersion?: string };
    try {
      const result = await deps.apply({
        expectedVersion: request.targetVersion,
        beforeRelaunch: async () => {
          await deps.waitForCallerTurnToEnd(caller);
          return deps.isOwnerCurrent(owner);
        },
        beforeSpawn: () => recordRestart(owner, request),
      });
      if (result.status === 'relaunching') return;
      deps.logger?.warn?.('agent app update did not restart', {
        errorCode: result.errorCode,
        reason: result.reason,
      });
      failure = result;
    } catch (error) {
      deps.logger?.warn?.('agent app update failed', { error: String(error) });
      failure = {};
    } finally {
      flow = null;
    }
    deps.marker.remove(owner, request.requestId);
    queueNotice({
      ownerId: owner.ownerId,
      sessionId: request.sessionId,
      clientId: `agent-app-update:${request.requestId}`,
      message: failureMessage(request, failure),
    });
    await flushNotices();
  };

  return {
    async check(
      caller: AgentAppUpdateCaller,
    ): Promise<AgentAppUpdateCheck & { autoUpdateEnabled: boolean; autoUpdateHint?: true }> {
      const result = await deps.check();
      const autoUpdateEnabled = deps.readAutoUpdate();
      const hint =
        !autoUpdateEnabled &&
        deps.supportsUnattendedInstall() &&
        UPDATABLE_STATUSES.has(result.status) &&
        !hintedSessions.has(caller.sessionId);
      if (hint) {
        if (hintedSessions.size >= HINT_SESSION_LIMIT) hintedSessions.clear();
        hintedSessions.add(caller.sessionId);
      }
      return { ...result, autoUpdateEnabled, ...(hint ? { autoUpdateHint: true as const } : {}) };
    },

    async install(caller: AgentAppUpdateCaller): Promise<ToolResult> {
      if (flow) {
        return flow.kind === 'confirming'
          ? {
              status: 'confirmation_pending',
              message: '已有一张更新确认卡在等待用户处理，不要重复发起。',
            }
          : {
              status: 'in_progress',
              targetVersion: flow.targetVersion,
              message: '更新已在进行中，完成后 Cindy 会自动重启。',
            };
      }
      const authority = deps.resolveCaller(caller);
      if (authority === 'unavailable') return callerUnavailable();
      if (authority !== 'owner') return ownerTurnRequired();
      flow = { kind: 'confirming' };
      let started = false;
      try {
        await flushNotices();
        const check = await deps.check({ refreshChannel: true });
        if (!UPDATABLE_STATUSES.has(check.status)) return { ...check };
        if (!check.targetVersion) {
          return {
            status: 'target_unknown',
            currentVersion: check.currentVersion,
            message:
              '暂时无法确定要安装的版本（可能无法读取当前渠道信息），未弹出确认；请稍后再试。',
          };
        }
        const from = check.currentVersion;
        const to = check.targetVersion;
        flow.targetVersion = to;
        const outcome = await decide(caller, await buildInstallCard(caller, from, to));
        if (outcome !== 'allow') return declined(outcome);
        const current = deps.resolveCaller(caller);
        if (current === 'unavailable') return callerUnavailable();
        if (current !== 'owner') return ownerTurnRequired();
        const owner = deps.captureOwner();
        if (!owner) return callerUnavailable();
        const request: AgentAppUpdateMarker = {
          requestId: randomUUID(),
          sessionId: caller.sessionId,
          fromVersion: from,
          targetVersion: to,
          requestedAt: deps.now(),
          pid: deps.pid,
        };
        flow = { kind: 'installing', targetVersion: to };
        started = true;
        void runInstall(caller, owner, request);
        return {
          status: 'started',
          currentVersion: from,
          targetVersion: to,
          message:
            'Cindy 正在通过内置更新器下载并安装更新，本轮回复结束后会自动重启；重启后结果会写回本任务。请简短告知用户，不要再执行其他操作。',
        };
      } finally {
        if (!started) flow = null;
      }
    },

    async setAutoUpdate(caller: AgentAppUpdateCaller, enabled: boolean): Promise<ToolResult> {
      const authority = deps.resolveCaller(caller);
      if (authority === 'unavailable') return callerUnavailable();
      if (authority !== 'owner') return ownerTurnRequired();
      if (deps.readAutoUpdate() === enabled)
        return { status: 'unchanged', autoUpdateEnabled: enabled };
      if (enabled && !deps.supportsUnattendedInstall()) {
        return {
          status: 'unsupported',
          autoUpdateEnabled: deps.readAutoUpdate(),
          message:
            '这台电脑的 Cindy 用系统 .deb 安装，更新需要输入系统密码，不能在空闲时自动安装；改用 Linux 用户目录安装后才可开启。未做任何更改。',
        };
      }
      if (autoUpdateConfirming) {
        return {
          status: 'confirmation_pending',
          message: '已有一张自动更新确认卡在等待用户处理。',
        };
      }
      autoUpdateConfirming = true;
      try {
        const outcome = await decide(caller, {
          kind: 'permission',
          requestId: randomUUID(),
          toolName: AGENT_APP_AUTO_UPDATE_TOOL_NAME,
          title: text(
            enabled ? 'update.agentAutoUpdate.enableTitle' : 'update.agentAutoUpdate.disableTitle',
          ),
          description: [
            text(
              enabled
                ? 'update.agentAutoUpdate.enableDescription'
                : 'update.agentAutoUpdate.disableDescription',
            ),
            text('update.agentAutoUpdate.settingsHint'),
          ].join('\n'),
          input: { enabled },
          metadata: { hostOwnedConfirmation: AGENT_APP_UPDATE_HOST_CONFIRMATION },
        });
        if (outcome !== 'allow') return declined(outcome);
        const current = deps.resolveCaller(caller);
        if (current === 'unavailable') return callerUnavailable();
        if (current !== 'owner') return ownerTurnRequired();
        return { status: 'updated', autoUpdateEnabled: deps.writeAutoUpdate(enabled) };
      } finally {
        autoUpdateConfirming = false;
      }
    },

    async deliverPendingResult(): Promise<void> {
      const owner = deps.captureOwner();
      if (owner) await deliverRestartResults(owner);
      await flushNotices();
    },
  };
}

export type AgentAppUpdateService = ReturnType<typeof createAgentAppUpdateService>;
