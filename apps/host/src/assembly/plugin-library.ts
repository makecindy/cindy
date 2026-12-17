import { toLibraryValidationMessage } from '../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { createPluginLibrary, type PluginLibraryPorts } from '../agent/wave4/plugin43/library.js';
import { libraryConfirmation } from '../agent/wave4/plugin43/libraryCommandCore.js';
import { createLibraryGrantRuntime, type LibraryGrantPorts } from '../agent/wave4/plugin43/libraryGrant.js';
import { createPluginOriginSource, type PluginOriginPorts } from '../agent/wave4/plugin43/origin.js';
import { requireLibrary } from '../plugins/presweep/libraryRecovery.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';

export type PluginLibraryWriter = Omit<LibraryGrantPorts, 'plugins' | 'admission' | 'holdGeneration'> & {
  readonly runtime: NonNullable<ReturnType<PluginLibraryPorts['plugins']>>;
};

interface Ports extends PluginOriginPorts {
  writer(): PluginLibraryWriter | null;
  plugins: PluginLibraryPorts['plugins'];
  pick: PluginLibraryPorts['pick'];
  translate: Parameters<typeof libraryConfirmation>[2];
}

type Command = Parameters<ReturnType<typeof createPluginLibrary>['run']>[2];

export function assemblePluginLibrary(ports: Ports) {
  const capture = createPluginOriginSource(ports);
  const owners = new WeakMap<PluginLibraryWriter, ReturnType<typeof createPluginLibrary>>();

  function current() {
    const writer = ports.writer();
    requireLibrary(writer && writer.runtime && writer.runtime === ports.plugins() &&
      [writer.focus, writer.session, writer.active, writer.terminateIfCurrent, writer.changed, writer.report].every(
        method => typeof method === 'function'));
    const cached = owners.get(writer);
    if (cached) return cached;
    const runtime = writer.runtime;
    const shared = {
      admission: () => ports.admission(), holdGeneration: () => ports.profileHoldGeneration(),
      plugins: () => ports.writer() === writer && writer.runtime === runtime && ports.plugins() === runtime ? runtime : null,
    };
    const grants = createLibraryGrantRuntime({
      ...shared, focus: () => writer.focus(), session: key => writer.session(key), active: () => writer.active(),
      terminateIfCurrent: session => writer.terminateIfCurrent(session),
      changed: id => writer.changed(id), report: event => writer.report(event),
    });
    const library = createPluginLibrary({
      ...shared, ...grants, pick: (origin, request, ticket) => ports.pick(origin, request, ticket),
      confirm: libraryConfirmation(capture, shared.plugins, ports.translate),
      formatValidationError: (failure, locale) => toLibraryValidationMessage(failure, key => ports.translate(key, locale)),
    });
    owners.set(writer, library);
    return library;
  }

  const bind = (command: Command): HostIpcBinding => (args, request) =>
    current().run(request, capture(request), command, args);

  return {
    pick: (request: HostIpcHandlerContext, id: string, ticket?: string) => current().pick(request, capture(request), id, ticket),
    bindings: {
      'ghosts:library-delete': bind('ghosts:library-delete'),
      'ghosts:library-reattach-legacy': bind('ghosts:library-reattach-legacy'),
      'ghosts:library-relocate': bind('ghosts:library-relocate'),
      'ghosts:library-revert-default': bind('ghosts:library-revert-default'),
      'ghosts:library-unbind': bind('ghosts:library-unbind'),
    } satisfies Record<Command, HostIpcBinding>,
  };
}
