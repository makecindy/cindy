import type { RemoteViewerOutcome } from '../../shared/remoteDesktopViewer.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { RemoteViewerConnection } from './connection.js';

const log = createLogger('remote-viewer');

export function settleViewerFailure(
  connection: RemoteViewerConnection,
  generation: unknown,
  code: string,
): RemoteViewerOutcome<never> {
  if (connection.hasEnded(generation)) return { ended: code };
  const handoffEnd = connection.settleHandoffEnd(code);
  if (handoffEnd) {
    if (handoffEnd === 'first') log.info('remote desktop handoff finished');
    return { ended: code };
  }
  throwIpcError('PRECONDITION_FAILED', code);
}
