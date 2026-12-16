import type { HostIpcHandlerContext } from '../../../ipc-bindings/index.js';
import { requireLibrary } from '../../../plugins/presweep/libraryRecovery.js';
import type { PluginLibraryPorts } from './library.js';
import type { PluginOriginRequest } from './origin.js';

type Translator = (key: string, locale?: HostIpcHandlerContext['uiLocale']) => string;

export function libraryConfirmation(capture: (request: HostIpcHandlerContext) => PluginOriginRequest,
  plugins: PluginLibraryPorts['plugins'], translate: Translator): PluginLibraryPorts['confirm'] {
  return async ({ id, registration, check }, selection, request) => {
    check();
    const scope = capture(request);
    const ghost = plugins()?.getGhostReadOnly(id);
    requireLibrary(scope.registration === registration && ghost?.enabled && ghost.manifest.library);
    const label = (key: string) => translate('settings.ghosts.library.' + key, request.uiLocale);
    const prefix = selection.legacy ? 'legacyReattachConfirm' : 'deleteConfirm';
    const warning = selection.legacy?.provenance === 'unknown' ? '\n\n' + label('legacyReattachUnknownSource') : '';
    const accepted = await scope.confirm({
      ghostId: id, ghostName: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl,
      title: label(prefix + 'Title'), body: label(prefix + 'Description') + warning,
      confirmText: label(prefix + 'Text'), cancelText: label('cancel'), danger: !selection.legacy,
    });
    check();
    return { registration, accepted };
  };
}
