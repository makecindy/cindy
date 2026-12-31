import type { RemoteAgentHostDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';

export type ShareDirectGuestExecution = Required<NonNullable<RemoteAgentHostDeps['directGuestExecution']>>;

export interface ShareDirectInboundGate {
  active(): boolean;
  assertActive(): void;
}

export function gateShareDirectExecution(base: ShareDirectGuestExecution, gate: ShareDirectInboundGate): ShareDirectGuestExecution {
  function now<T>(work: () => T): T {
    gate.assertActive();
    return work();
  }
  async function around<T>(work: () => Promise<T> | T): Promise<T> {
    gate.assertActive();
    const result = await work();
    gate.assertActive();
    return result;
  }
  return {
    ownerScope: () => now(() => base.ownerScope()),
    locate: (...args) => around(() => base.locate(...args)),
    prepareDelegatedOpen: (...args) => around(() => base.prepareDelegatedOpen(...args)),
    acceptDelegated: (...args) => around(() => base.acceptDelegated(...args)),
    beginDelegatedTurn: (...args) => around(() => base.beginDelegatedTurn(...args)),
    acceptRelay: (...args) => around(() => base.acceptRelay(...args)),
    allocate: (...args) => around(() => base.allocate(...args)),
    admitStandby: (...args) => around(() => base.admitStandby(...args)),
    status: (...args) => now(() => base.status(...args)),
    release: (...args) => around(() => base.release(...args)),
    releaseStandby: (...args) => now(() => base.releaseStandby(...args)),
    switch: (...args) => around(() => base.switch(...args)),
    switched: (...args) => around(() => base.switched(...args)),
    sessionAllowed: (...args) => gate.active() && base.sessionAllowed(...args),
    sessionDelegated: (...args) => gate.active() && base.sessionDelegated(...args),
    usage: (...args) => around(() => base.usage(...args)),
    delegate: (...args) => around(() => base.delegate(...args)),
    forget: (...args) => now(() => base.forget(...args)),
  };
}
