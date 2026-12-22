import { createGhostHandoffCommands } from '../../../desktop/src/main/cindy-brain/ghostHandoffCommandsCore.js';
import { createGhostReuseAccount } from '../../../desktop/src/main/cindy-brain/ghostReuseAccountCore.js';
import { createGhostNewTaskRouter, createScopedGhostNewTaskRoute } from '../../../desktop/src/main/cindy-brain/ghostNewTaskRouteCore.js';
import { startInstalledPublish } from '../../../desktop/src/main/plugin-publisher/startInstalledPublishCore.js';
import { prepareContributionWithPorts } from '../../../desktop/src/main/plugin-contributions/contributionPrepareCore.js';
import { admitContributionSubmit, type SubmitAdmissionPorts, executeContributionSubmit } from '../../../desktop/src/main/plugin-contributions/contributionSubmitCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const isAccountKey = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

interface Operation {
  readonly document: object;
  readonly signal: AbortSignal;
  readonly owner: string;
  readonly profileHoldGeneration: number;
  assertAuthorized(): void;
  assertWritable?: () => void;
}

export function createPluginHandoffAuthorStage5(ports: {
  owner(): string;
  profileHoldGeneration(): number;
  capture(): Operation;
  handoff: Parameters<typeof createGhostHandoffCommands>[0];
  reuse: Parameters<typeof createGhostReuseAccount>[0];
  route: Parameters<typeof createGhostNewTaskRouter>[0];
  publish(assertCurrent: () => void): Omit<Parameters<typeof startInstalledPublish>[0], 'assertCurrent' | 'instanceId' | 'expected'>;
  prepare(assertCurrent: () => void): Parameters<typeof prepareContributionWithPorts>[0];
  admission: Omit<SubmitAdmissionPorts, 'execute'>;
  submit(assertCurrent: () => void): Parameters<typeof executeContributionSubmit>[1];
  contributionOwner(): string;
  now?(): number;
}) {
  const handoff = createGhostHandoffCommands(ports.handoff);
  const reuse = createGhostReuseAccount(ports.reuse);
  const route = createScopedGhostNewTaskRoute(createGhostNewTaskRouter(ports.route));
  function capture() {
    const op = ports.capture();
    const assertReplyCurrent = () => {
      if (op.signal.aborted || op.owner !== ports.owner())
        throw new Error('Plugin operation authority changed');
      op.assertAuthorized();
    };
    const assertCurrent = () => {
      if (op.profileHoldGeneration !== ports.profileHoldGeneration())
        throw new Error('Plugin operation authority changed');
      assertReplyCurrent();
    };
    const requireWrite = () => {
      assertCurrent();
      if (!op.assertWritable) throw new Error('Plugin operation requires a write lease');
      op.assertWritable();
    };
    assertCurrent();
    return { op, assertCurrent, assertReplyCurrent, requireWrite, assertWritable: op.assertWritable && requireWrite };
  }
  async function write<T>(run: (scope: ReturnType<typeof capture>) => Promise<T>) {
    const scope = capture();
    scope.requireWrite();
    const result = await run(scope);
    scope.assertCurrent();
    return result;
  }
  return {
    'ghosts:handoff-list': async (id: string, source?: boolean | string) => {
      const scope = capture();
      const result = await handoff.list(scope.op.document, id, source, scope);
      scope.assertCurrent();
      return result;
    },
    'ghosts:handoff-delete': async (id: string, ref: string) => {
      const scope = capture();
      scope.requireWrite();
      return handoff.delete(id, ref, { assertCurrent: scope.assertReplyCurrent, assertWritable: scope.requireWrite });
    },
    'ghosts:reuse-account': (id: string, payload: unknown) => write(scope => reuse(id, payload, scope.requireWrite)),
    'ghosts:start-task:route': (id: string, data: unknown) => write(scope => route(id, data, {
      signal: scope.op.signal, assertWritable: scope.requireWrite,
      isAuthorized: () => { try { scope.requireWrite(); return true; } catch { return false; } },
    })),
    'plugin-publisher:start-installed': (instanceId: string, expected?: Parameters<typeof prepareContributionWithPorts>[3]) =>
      write(scope => startInstalledPublish({ ...ports.publish(scope.requireWrite), instanceId, expected, assertCurrent: scope.requireWrite })),
    'plugin-contributions:prepare': (id: string, expected?: Parameters<typeof prepareContributionWithPorts>[3]) =>
      write(scope => prepareContributionWithPorts({ ...ports.prepare(scope.requireWrite), assertCurrent: scope.requireWrite }, id, 'manual', expected)),
    'plugin-contributions:submit': (preparedId: string) => write(scope =>
      admitContributionSubmit(preparedId, {
        ...ports.admission,
        execute: value => executeContributionSubmit(value, {
          ...ports.submit(scope.requireWrite), scope: { assertCurrent: scope.requireWrite },
        }),
      }, { assertCurrent: scope.requireWrite })),
    'plugin-contributions:discard': (preparedId: string) => write(async scope => {
      if (typeof preparedId !== 'string' || !preparedId || preparedId.length > 256)
        throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
      const prepared = ports.prepare(scope.requireWrite);
      const entry = prepared.entry(preparedId);
      const owner = ports.contributionOwner();
      if (!isAccountKey(entry.owner) || !isAccountKey(owner) || entry.owner !== owner)
        throwIpcError('PRECONDITION_FAILED', 'Prepared contribution belongs to another account');
      const now = ports.now?.() ?? Date.now();
      if (!Number.isFinite(entry.expiresAt) || !Number.isFinite(now) || entry.expiresAt <= now)
        throwIpcError('PRECONDITION_FAILED', 'Prepared contribution expired');
      if (entry.pinned) return;
      scope.requireWrite();
      await prepared.release(preparedId);
      scope.requireWrite();
    }),
  };
}
