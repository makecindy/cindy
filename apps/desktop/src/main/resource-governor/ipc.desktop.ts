import { BrowserWindow, ipcMain, powerMonitor } from 'electron';

import { AGENT_POWER_NOTICE_CHANGED, AGENT_POWER_NOTICE_CHANNEL } from '../../shared/agentPowerNotice.js';
import { createLogger } from '../logger.js';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { resourceGovernor } from './index.js';
import { startPowerConstraintMonitor } from './powerMonitorCore.js';

export function registerAgentPowerNotice(): () => void {
  const governor = resourceGovernor();
  const stopNotice = governor.onNotice((notice) => {
    for (const window of BrowserWindow.getAllWindows().filter(isTrustedAppRendererWindow)) {
      window.webContents.send(AGENT_POWER_NOTICE_CHANGED, notice);
    }
  });
  ipcMain.handle(AGENT_POWER_NOTICE_CHANNEL, async (event, operation: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (operation !== 'read' && operation !== 'resume-speed') {
      throwIpcError('INVALID_PARAMS', 'Unknown agent power notice operation');
    }
    if (operation === 'resume-speed') governor.declinePowerSaving();
    return governor.notice();
  });
  const monitor = startPowerConstraintMonitor({ governor, log: createLogger('agent-power') });
  const poll = () => { void monitor.poll(); };
  powerMonitor.on('on-ac', poll);
  powerMonitor.on('on-battery', poll);
  const stopResume = onPowerMonitorEvent('resume', poll);
  return () => {
    stopNotice();
    stopResume();
    monitor.stop();
    powerMonitor.removeListener('on-ac', poll);
    powerMonitor.removeListener('on-battery', poll);
    ipcMain.removeHandler(AGENT_POWER_NOTICE_CHANNEL);
  };
}
