import { createWindowsDiagnosticLog } from './windowsDiagnostics.js';
import { throttleWindowsMuteFailures, type WindowsMuteFailure } from './windowsMute.js';

export function createWindowsMuteLog(logsDir: string): WindowsMuteFailure {
  return throttleWindowsMuteFailures(createWindowsDiagnosticLog(logsDir, 'hostMute'));
}
