import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import {
  capturePluginInteraction, currentPendingSnapshot, dispatchPluginPipe, pingPluginLogic, runImmediatePluginInteraction, runPluginInteraction,
  type PluginInteractionAuthority,
} from '../../../desktop/src/main/cindy-brain/pluginInteractionCommandsCore.js';
import { resolvePluginWindowReply, type WindowReplyTarget } from '../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import { settleLibraryDelete, readBoundPluginUsage, withCapturedLibraryLock, refreshPluginLibraryGrant, type LibraryGrantWriter, type LibraryGrantResult } from '../../../desktop/src/main/cindy-brain/pluginLibraryCommandsCore.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { isGhostInstanceId } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageIdentity } from '../../../desktop/src/shared/pluginUsage.js';
import type { PluginUsageService } from '../../../desktop/src/main/plugin-usage/service.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const delegated = [
  'ghosts:acquire-panel-slot', 'ghosts:release-panel-slot', 'ghosts:card:action', 'ghosts:card:get-remote',
  'ghosts:inspect', 'ghosts:request-ui-approval', 'ghosts:request-task-approval', 'ghosts:resolve-panel-media',
  'ghosts:record-view-activation', 'ghosts:open-retirement', 'ghosts:acknowledge-retirement', 'ghosts:mail-preview',
] as const;
const libraries = [
  'ghosts:library-overview', 'ghosts:library-delete', 'ghosts:library-reattach-legacy',
  'ghosts:library-relocate', 'ghosts:library-revert-default', 'ghosts:library-unbind',
] as const;

export const pluginInteractionCommands = [
  ...delegated, ...libraries, 'forge-oidc-install:resolve-confirm', 'ghosts:form:resolve', 'ghosts:model-picker:resolve', 'ghost-pipe:ping', 'ghost-pipe:send', 'ghosts:card:pending-snapshot', 'ghosts:usage-summary',
] as const;
type Command = typeof pluginInteractionCommands[number];
type Delegated = typeof delegated[number];
type Guard = () => void;

interface CapturedCall {
  assertCurrent(): void;
  run(check: Guard): Promise<unknown>;
}

interface OriginalPluginSources {
  profileDir: string;
  lease(): DomainAdmissionLease | null;
  authority: PluginInteractionAuthority;
  capture(caller: object, command: Command): { assertCurrent(): void; assertDeleteReceiptAllowed?(): void };
  commands: Partial<Record<Delegated, (caller: object, args: readonly unknown[]) => CapturedCall>>;
  library?(caller: object, command: typeof libraries[number], args: readonly unknown[]): {
    assertCurrent(): void;
    assertDeliveryCurrent?(): void;
    lock(run: () => Promise<unknown>): Promise<unknown>;
    grant: LibraryGrantWriter;
    run(check: Guard, refreshGrant: (root: string | null) => Promise<LibraryGrantResult>): Promise<unknown>;
  } | null;
  window?(caller: object): WindowReplyTarget | null;
  logic?(caller: object): {
    id: string;
    assertCurrent(): void;
    consumers(id: string): unknown;
    execution: Parameters<typeof dispatchPluginPipe>[3];
    activity(id: string): void;
    autonomous(id: string): void;
    fallback(payload: unknown, check: Guard): Promise<unknown>;
  } | null;
  pending?(caller: object): { snapshot(): object } | null;
  usage?(caller: object, id: string): {
    lockId: string; service: PluginUsageService; identity(): PluginUsageIdentity | null;
  } | null;
}

function isLibraryCommand(command: Command): command is typeof libraries[number] {
  return libraries.some(key => key === command);
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin interaction runtime is unavailable');
}

export function assemblePluginInteractions(sources: OriginalPluginSources) {
  return async (caller: object, command: Command, args: readonly unknown[]) => {
    if (!pluginInteractionCommands.includes(command)) unavailable();
    const lease = sources.lease();
    const assertLease = captureDomainAdmission(sources.profileDir, lease);
    const document = sources.capture(caller, command);
    const check = capturePluginInteraction(sources.authority, () => {
      assertLease();
      if (sources.lease() !== lease) unavailable();
      document.assertCurrent();
    });
    if (command === 'ghosts:library-delete') {
      const owner = sources.authority.owner();
      const receipt = document.assertDeleteReceiptAllowed?.bind(document) ?? unavailable();
      const library = sources.library?.(caller, command, args) ?? unavailable();
      const valid = () => { check(); library.assertCurrent(); };
      return settleLibraryDelete(valid, () => {
        if (sources.authority.owner() !== owner) unavailable();
        receipt();
      }, () => library.lock(() => {
        valid();
        return library.run(valid, root => refreshPluginLibraryGrant(root, library.grant, valid));
      }));
    }
    if (isLibraryCommand(command)) {
      return runImmediatePluginInteraction(check, async () => {
        const library = sources.library?.(caller, command, args) ?? unavailable();
        const valid = () => { check(); library.assertCurrent(); };
        const delivery = library.assertDeliveryCurrent?.bind(library);
        const result = await withCapturedLibraryLock(valid, run => library.lock(run),
          guard => library.run(guard, root => refreshPluginLibraryGrant(root, library.grant, guard)), () => delivery);
        (delivery ?? check)();
        return result;
      });
    }
    return runPluginInteraction(check, async () => {
      if (command === 'ghosts:model-picker:resolve' || command === 'ghosts:form:resolve' || command === 'forge-oidc-install:resolve-confirm')
        return resolvePluginWindowReply(command, args[0], sources.window?.(caller) ?? unavailable());
      if (command === 'ghosts:usage-summary') {
        const id = args[0];
        if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
        const original = sources.usage?.(caller, id) ?? unavailable();
        const service = original.service;
        return readBoundPluginUsage({
          assertCurrent() {
            check();
            const current = sources.usage?.(caller, id);
            if (current?.service !== service || current.lockId !== original.lockId) unavailable();
          },
          lock: run => withGhostInstallLock(original.lockId, run), identity: () => original.identity(),
          capture: (key, revision) => service.captureBound(key, revision),
          bind: (identity, valid) => service.bind(identity, undefined, valid),
          summary: id => service.summary(id),
        });
      }
      if (command === 'ghosts:card:pending-snapshot') {
        const tracker = sources.pending?.(caller) ?? unavailable();
        return currentPendingSnapshot(true, tracker);
      }
      if (command === 'ghost-pipe:ping' || command === 'ghost-pipe:send') {
        const logic = sources.logic?.(caller) ?? unavailable();
        const valid = () => { check(); logic.assertCurrent(); };
        if (command === 'ghost-pipe:ping') return pingPluginLogic(logic.id, valid, id => logic.consumers(id));
        return runPluginInteraction(valid, () => dispatchPluginPipe(logic.id, args[0], () => {
          try { valid(); return true; } catch { return false; }
        }, logic.execution, id => logic.activity(id), id => logic.autonomous(id), () => logic.fallback(args[0], valid)));
      }
      const call = sources.commands[command]?.(caller, args) ?? unavailable();
      const valid = () => { check(); call.assertCurrent(); };
      return runPluginInteraction(valid, () => call.run(valid));
    });
  };
}
