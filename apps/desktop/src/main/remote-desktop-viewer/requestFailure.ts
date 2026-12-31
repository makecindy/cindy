import type { RemoteViewerOutcome } from '../../shared/remoteDesktopViewer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { RemoteViewerConnection } from './connection.js';

export function settleViewerFailure(
  connection: RemoteViewerConnection,
  generation: unknown,
  code: string,
): RemoteViewerOutcome<never> {
  if (connection.hasEnded(generation)) return { ended: code };
  throwIpcError('PRECONDITION_FAILED', code);
}
