import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createSchedulePreRunCommands } from '../../../../desktop/src/main/maker-ipc/schedulePreRunCommandsCore.js';
import { executePreRunHook } from '../../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureLibraryOverview } from '../../plugins/presweep/libraryOperations.js';
import { createHostAutoReview } from '../auto-review.js';
import { bindRewindCommitSource, type RewindSources } from '../m10/rewindCommitSource.js';

export { createDeviceSetupSummary } from '../m10/deviceSetupMigration.js';
export { bindProviderAndPreferenceSources } from '../m7/providerAndPreferenceSources.js';

type Origin = Pick<RewindSources, 'admission' | 'readOwner' | 'holdGeneration' | 'isDocumentCurrent'>;
type Engine = Pick<RewindSources, 'getMaker' | 'assertWritable' | 'drain' | 'restoreWorkspace' | 'publish'>;
type Model = Parameters<typeof createHostAutoReview>[0];
type Generation = Parameters<typeof createSchedulePreRunCommands<HostIpcHandlerContext>>[0];

function expired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original Host operation unavailable');
}

function capture(ports: Origin, caller: HostIpcHandlerContext, original: () => boolean) {
  const lease = ports.admission();
  const owner = { ...caller.owner };
  const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck } = caller;
  if (!lease || !callerDocument || !owner.dataOwnerId || !assertCallerAuthorized || !registerReplyCheck) return expired();
  const generation = ports.holdGeneration();
  const deliver = () => {
    signal.throwIfAborted();
    assertCallerAuthorized();
    if (caller.signal !== signal || caller.callerDocument !== callerDocument || !ports.isDocumentCurrent(callerDocument) ||
        !matchesHostIpcOwnerStamp(ports.readOwner(), owner) || !matchesHostIpcOwnerStamp(caller.owner, owner) ||
        ports.admission() !== lease || !original()) expired();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const write = () => {
    deliver();
    if (generation !== ports.holdGeneration()) expired();
    lease.assertCurrent();
  };
  write();
  const register = (check: () => void) => registerReplyCheck(() => {
    try { check(); return true; } catch { return false; }
  });
  register(deliver);
  return { write, deliver, register, profile: lease.profile };
}

export function createNodeLibraryOverview(ports: Origin & {
  plugins(): Parameters<typeof captureLibraryOverview>[0] | null;
  warn?: Parameters<typeof captureLibraryOverview>[3];
}) {
  return async (instance: unknown, caller: HostIpcHandlerContext) => {
    const plugins = ports.plugins() ?? expired();
    const scope = capture(ports, caller, () => ports.plugins() === plugins && plugins.ownerId === caller.owner.dataOwnerId);
    if (realpathSync.native(plugins.profileDir) !== scope.profile) expired();
    const selection = captureLibraryOverview(plugins, instance, scope.deliver, ports.warn);
    scope.register(selection.check);
    const result = await selection.read();
    scope.deliver();
    return result;
  };
}

export function createNodeRewindCommit(ports: Origin & { engine(): Engine | null }) {
  return async (args: readonly unknown[], caller: HostIpcHandlerContext) => {
    const engine = ports.engine() ?? expired();
    const maker = engine.getMaker() ?? expired();
    if (!caller.assertCallerAuthorized || !caller.registerReplyCheck) expired();
    return bindRewindCommitSource({
      admission: () => ports.admission(), readOwner: () => ports.readOwner(),
      isDocumentCurrent: id => ports.isDocumentCurrent(id), holdGeneration: () => ports.holdGeneration(),
      getMaker: () => ports.engine() === engine && engine.getMaker() === maker ? maker : null,
      assertWritable: (session, id) => engine.assertWritable(session, id),
      drain: session => engine.drain(session),
      restoreWorkspace: typeof engine.restoreWorkspace === 'function' ? engine.restoreWorkspace.bind(engine) : engine.restoreWorkspace,
      publish: (session, ids, check) => engine.publish(session, ids, check),
    })(args, caller);
  };
}

export function createNodeHookGenerator(ports: Origin & Pick<Generation, 'resolveSessionWorkDir' | 'getSessionProvider'
  | 'listProviders' | 'fallbackDir' | 'pluginSkillProjection'> & { model(): Model | null }) {
  return async (payload: unknown, caller: HostIpcHandlerContext) => {
    const model = ports.model();
    if (typeof model?.auxiliary?.assertDispatchAllowed !== 'function' || !model.providerConfig || typeof model.getMaker !== 'function')
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Node hook generation model and network are unavailable');
    const { auxiliary, providerConfig } = model;
    const maker = model.getMaker();
    const scope = capture(ports, caller, () => ports.model() === model && model.getMaker() === maker &&
      model.auxiliary === auxiliary && model.providerConfig === providerConfig);
    if (!maker || realpathSync.native(model.userDataDir) !== scope.profile) expired();
    const { oneShot } = createHostAutoReview({
      ...model, auxiliary: {
        ...auxiliary,
        assertDispatchAllowed() {
          auxiliary.assertDispatchAllowed();
          scope.write();
        },
      },
    });
    const commands = createSchedulePreRunCommands<HostIpcHandlerContext>({
      getMaker: () => maker, fallbackDir: () => ports.fallbackDir(),
      logger: { info: message => model.logger.info(message), warn: message => model.logger.warn(message) },
      resolveSessionWorkDir: id => ports.resolveSessionWorkDir(id),
      getSessionProvider: id => ports.getSessionProvider(id),
      listProviders(event) { scope.write(); return ports.listProviders(event); },
      pluginSkillProjection: () => ports.pluginSkillProjection(), executePreRunHook,
      requestText(target, prompt, options) {
        scope.write();
        return oneShot.requestUtilityText(target, prompt, {
          ...options, signal: caller.signal,
          beforeDispatch: async () => { scope.write(); return true; },
        });
      },
    }, scope.write);
    const result = await commands.generate(caller, payload);
    scope.deliver();
    return result;
  };
}
