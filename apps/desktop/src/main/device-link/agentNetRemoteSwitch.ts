import {
  AGENT_NET_SWITCH_CONFIRM_MS,
  AGENT_NET_SWITCH_VERSION,
  parseAgentNetSwitchRequest,
  type AgentNetSwitchAccepted,
  type AgentNetSwitchBlock,
  type AgentNetSwitchDisableBlock,
  type AgentNetSwitchConfirmed,
  type AgentNetSwitchErrorCode,
  type AgentNetSwitchStatus,
} from '@cindy/device-link';

export interface AgentNetRemoteChange {
  deviceId: string;
  deviceName: string;
  at: number;
  enabled: boolean;
}

export interface AgentNetPendingSwitch {
  switchId: string;
  controllerId: string;
  previous: boolean;
  deadlineAt: number;
  pid: number;
  restoring?: boolean;
}

export interface AgentNetRemoteSwitchPorts {
  captureScope(): () => void;
  readSettings(): {
    agentNetEnabled?: boolean;
    agentNetOnlyEncrypted?: boolean;
    agentNetChangedBy?: AgentNetRemoteChange | null;
    agentNetPendingSwitch?: AgentNetPendingSwitch | null;
  };
  writeChangedBy(value: AgentNetRemoteChange | null): Promise<void>;
  writePending(value: AgentNetPendingSwitch | null): Promise<void>;
  readiness(): AgentNetSwitchBlock | null;
  disableBlock?(): AgentNetSwitchDisableBlock | null;
  apply(enabled: boolean): Promise<string | null>;
  linkIsAgentNet(deviceId: string): boolean;
  now(): number;
  pid: number;
  isProcessAlive(pid: number): boolean;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

export const APPLY_DELAY_MS = 400;
const RESTORE_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];

export class AgentNetSwitchError extends Error {
  constructor(readonly code: AgentNetSwitchErrorCode, detail: string) {
    super(`[${code}] ${detail}`);
  }
}

export function createAgentNetRemoteSwitch(ports: AgentNetRemoteSwitchPorts) {
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let applying: Promise<void> = Promise.resolve();
  let localChangeEpoch = 0;
  let delayedChangeEpoch = 0;
  const log = ports.log;

  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };
  const clearDeadline = () => {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = null;
  };
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = applying.then(task, task);
    applying = next.then(() => undefined, (error: unknown) => { log.warn('remote agent-net switch step failed', { error: String(error) }); });
    return next;
  };
  const serially = (task: () => Promise<void>): Promise<void> => enqueue(task).catch(() => undefined);

  function disableBlock(): AgentNetSwitchDisableBlock | null {
    const settings = ports.readSettings();
    return ports.disableBlock?.() ?? (settings.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true ? 'ENCRYPTION_REQUIRED' : null);
  }

  function status(controllerId?: string): AgentNetSwitchStatus {
    const settings = ports.readSettings();
    return {
      version: AGENT_NET_SWITCH_VERSION,
      enabled: settings.agentNetEnabled === true,
      onlyEncrypted: settings.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true,
      disableBlocked: disableBlock(),
      blocked: ports.readiness(),
      pending: !!settings.agentNetPendingSwitch,
      ...(controllerId ? { encrypted: ports.linkIsAgentNet(controllerId) } : {}),
    };
  }

  function revert(switchId: string, reason: 'deadline' | 'interrupted', attempt = 0): Promise<void> {
    return serially(async () => {
      const pending = ports.readSettings().agentNetPendingSwitch;
      if (!pending || pending.switchId !== switchId) return;
      const epoch = localChangeEpoch;
      clearDeadline();
      log.warn('remote agent-net switch was not confirmed; going back', { reason, previous: pending.previous });
      let error: string | null;
      try {
        if (!pending.restoring) await ports.writePending({ ...pending, restoring: true });
        error = await ports.apply(pending.previous);
        if (!error) {
          if (ports.readSettings().agentNetPendingSwitch?.switchId !== switchId) return;
          await ports.writeChangedBy(null);
          await ports.writePending(null);
          return;
        }
      } catch {
        error = 'RECOVERY_INTERRUPTED';
      }
      log.warn('going back after an unconfirmed remote agent-net switch failed', { error, attempt });
      if (epoch !== localChangeEpoch || ports.readSettings().agentNetPendingSwitch?.switchId !== switchId) return;
      const delay = RESTORE_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) deadlineTimer = later(() => void revert(switchId, reason, attempt + 1), delay);
    });
  }

  function armDeadline(pending: AgentNetPendingSwitch): void {
    clearDeadline();
    deadlineTimer = later(() => void revert(pending.switchId, 'deadline'), Math.max(0, pending.deadlineAt - ports.now()));
  }

  async function set(enabled: boolean, switchId: string, controllerId: string, controllerName: string, assertScope: () => void): Promise<AgentNetSwitchAccepted> {
    const epoch = localChangeEpoch;
    const offBlock = !enabled ? disableBlock() : null;
    if (offBlock) {
      throw new AgentNetSwitchError(offBlock === 'V2_ONLY_RELAY' ? 'AGENT_NET_SWITCH_V2_ONLY_RELAY' : 'AGENT_NET_SWITCH_ENCRYPTION_REQUIRED', 'the target requires Agent-Net');
    }
    let pending = ports.readSettings().agentNetPendingSwitch;
    if (pending) {
      if (!pending.restoring && pending.switchId === switchId && pending.controllerId === controllerId && enabled) {
        return { version: AGENT_NET_SWITCH_VERSION, switchId, enabled, confirmWithinMs: Math.max(0, pending.deadlineAt - ports.now()) };
      }
      if (enabled) throw new AgentNetSwitchError('AGENT_NET_SWITCH_BUSY', 'another remote switch is waiting for confirmation');
      pending = { ...pending, restoring: true };
      await ports.writePending(pending);
      armDeadline(pending);
      assertScope();
    }
    const delayedEpoch = ++delayedChangeEpoch;
    const settings = ports.readSettings();
    if (enabled === (settings.agentNetEnabled === true)) {
      if (pending) {
        await ports.writePending(null);
        assertScope();
        clearDeadline();
      }
      if (pending && settings.agentNetChangedBy) { await ports.writeChangedBy(null); assertScope(); }
      return { version: AGENT_NET_SWITCH_VERSION, switchId, enabled, confirmWithinMs: null };
    }
    if (enabled) {
      const block = ports.readiness();
      if (block) throw new AgentNetSwitchError('AGENT_NET_SWITCH_NOT_READY', block);
    }
    const now = ports.now();
    let confirmBy: number | null = null;
    if (enabled) {
      const next: AgentNetPendingSwitch = {
        switchId,
        controllerId,
        previous: settings.agentNetEnabled === true,
        deadlineAt: now + APPLY_DELAY_MS + AGENT_NET_SWITCH_CONFIRM_MS,
        pid: ports.pid,
      };
      confirmBy = next.deadlineAt;
      await ports.writePending(next);
      armDeadline(next);
      assertScope();
    }
    await ports.writeChangedBy({ deviceId: controllerId, deviceName: controllerName, at: now, enabled });
    assertScope();
    log.info('remote agent-net switch accepted', { enabled });
    later(() => void serially(async () => {
      assertScope();
      if (epoch !== localChangeEpoch) return;
      if (delayedEpoch !== delayedChangeEpoch) return;
      if (enabled && ports.readSettings().agentNetPendingSwitch?.switchId !== switchId) return;
      const current = ports.readSettings();
      const change = current.agentNetChangedBy;
      if (!change || change.deviceId !== controllerId || change.at !== now || change.enabled !== enabled) return;
      if (!enabled && disableBlock()) {
        await ports.writeChangedBy(null);
        assertScope();
        if (pending && current.agentNetPendingSwitch?.switchId === pending.switchId) { await ports.writePending(null); assertScope(); }
        clearDeadline();
        log.info('remote agent-net disable stopped by the target encryption choice');
        return;
      }
      const error = await ports.apply(enabled);
      assertScope();
      if (!error) {
        if (!enabled && pending && ports.readSettings().agentNetPendingSwitch?.switchId === pending.switchId) {
          await ports.writePending(null);
          assertScope();
          clearDeadline();
        }
        return;
      }
      log.warn('remote agent-net switch could not be applied', { error, enabled });
      if (enabled) {
        await ports.writePending(null);
        assertScope();
        clearDeadline();
      } else if (pending && ports.readSettings().agentNetPendingSwitch?.switchId === pending.switchId) {
        armDeadline(pending);
      }
      await ports.writeChangedBy(null);
      assertScope();
    }), APPLY_DELAY_MS);
    return { version: AGENT_NET_SWITCH_VERSION, switchId, enabled, confirmWithinMs: confirmBy === null ? null : Math.max(0, confirmBy - ports.now()) };
  }

  async function confirm(switchId: string, controllerId: string, assertScope: () => void): Promise<AgentNetSwitchConfirmed> {
    const pending = ports.readSettings().agentNetPendingSwitch;
    if (!pending || pending.restoring || ports.now() >= pending.deadlineAt || pending.switchId !== switchId || pending.controllerId !== controllerId) {
      throw new AgentNetSwitchError('AGENT_NET_SWITCH_STALE', 'no matching remote switch is waiting');
    }
    if (!ports.linkIsAgentNet(controllerId)) {
      throw new AgentNetSwitchError('AGENT_NET_SWITCH_NOT_ON_AGENT_NET', 'confirmation must arrive over Agent-Net');
    }
    await ports.writePending(null);
    assertScope();
    clearDeadline();
    log.info('remote agent-net switch confirmed');
    return { version: AGENT_NET_SWITCH_VERSION, switchId, confirmed: true };
  }

  return {
    status,
    async handle(raw: unknown, controllerId: string, controllerName: string): Promise<AgentNetSwitchStatus | AgentNetSwitchAccepted | AgentNetSwitchConfirmed> {
      const request = parseAgentNetSwitchRequest(raw);
      if (!request) throw new AgentNetSwitchError('AGENT_NET_SWITCH_INVALID', 'invalid request');
      if (request.action === 'status') return status(controllerId);
      const assertScope = ports.captureScope();
      if (request.action === 'set') {
        const epoch = localChangeEpoch;
        return enqueue(() => {
          assertScope();
          if (epoch !== localChangeEpoch) throw new AgentNetSwitchError('AGENT_NET_SWITCH_STALE', 'a local change took precedence');
          return set(request.enabled, request.switchId, controllerId, controllerName, assertScope);
        });
      }
      return enqueue(() => { assertScope(); return confirm(request.switchId, controllerId, assertScope); });
    },
    async recover(): Promise<void> {
      const pending = ports.readSettings().agentNetPendingSwitch;
      if (!pending) return;
      if (pending.pid === ports.pid) {
        armDeadline(pending);
        return;
      }
      if (ports.isProcessAlive(pending.pid)) return;
      await revert(pending.switchId, 'interrupted');
    },
    async onLocalChange(change: () => Promise<boolean> = async () => true): Promise<void> {
      const assertScope = ports.captureScope();
      localChangeEpoch++;
      await enqueue(async () => {
        assertScope();
        const settings = ports.readSettings();
        if (settings.agentNetChangedBy) { await ports.writeChangedBy(null); assertScope(); }
        const applied = await change(); assertScope();
        if (!applied) {
          const pending = ports.readSettings().agentNetPendingSwitch;
          if (pending) armDeadline(pending);
          return;
        }
        if (settings.agentNetPendingSwitch && ports.readSettings().agentNetPendingSwitch?.switchId === settings.agentNetPendingSwitch.switchId) {
          await ports.writePending(null); assertScope();
        }
        clearDeadline();
      }).catch((error: unknown) => {
        const pending = ports.readSettings().agentNetPendingSwitch;
        if (pending) armDeadline(pending);
        throw error;
      });
    },
  };
}

export type AgentNetRemoteSwitch = ReturnType<typeof createAgentNetRemoteSwitch>;
