import type { IpcMainInvokeEvent } from 'electron';
import type { InstalledGhost } from '../../shared/ghost';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import {
  composerIconRef,
  createGhostComposerListHandlerCore,
  MAX_REMOTE_COMPOSER_CATALOG_BYTES,
} from './ghostComposerIpcCore';

export { composerIconRef, MAX_REMOTE_COMPOSER_CATALOG_BYTES };

/** Read-only projection for same-account controllers and trusted local UI. */
export function createGhostComposerListHandler(deps: {
  list: () => InstalledGhost[];
  disabledIds: (workingDir: string) => string[];
}) {
  const handler = createGhostComposerListHandlerCore({
    ...deps,
    assertTrustedLocalEvent: (event) => assertTrustedAppRendererEvent(event as IpcMainInvokeEvent),
  });
  return (event: IpcMainInvokeEvent, workingDir?: unknown, options?: unknown) =>
    handler(event, workingDir, options);
}
