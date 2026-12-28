import { ipcMain } from 'electron';

import {
  RESOURCE_USAGE_WINDOW_OPEN_CHANNEL,
  RESOURCE_USAGE_WINDOW_SESSION_CHANNEL,
  RESOURCE_USAGE_WINDOW_CLOSE_CHANNEL,
  RESOURCE_USAGE_WINDOW_PRESENTATION_READY_CHANNEL,
  RESOURCE_USAGE_WINDOW_RENDERER_READY_CHANNEL,
} from '../../shared/resourceUsageWindow.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireNonNegativeInt, requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import type { ResourceUsageWindowController } from './controller.js';

export function registerResourceUsageWindowIpc(params: {
  controller: ResourceUsageWindowController;
  navigation?: {
    registration(pid: number): { sessionId: string | null; instanceId: string } | null;
    available(id: string): Promise<boolean>;
    openSession(id: string): void;
  };
}): void {
  const { controller } = params;

  ipcMain.handle(RESOURCE_USAGE_WINDOW_SESSION_CHANNEL, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const request = requireObject(raw);
    const pid = requireNonNegativeInt(request.pid, 'pid');
    const instanceId = requireString(request.processInstanceId, 'processInstanceId');
    const nav = params.navigation;
    const current = nav?.registration(pid);
    if (!nav || !current?.sessionId || current.instanceId !== instanceId ||
        !(await nav.available(current.sessionId)) || nav.registration(pid)?.instanceId !== instanceId) {
      throwIpcError('NOT_FOUND', 'Session unavailable');
    }
    nav.openSession(current.sessionId);
  });

  ipcMain.handle(RESOURCE_USAGE_WINDOW_OPEN_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.open(event.sender);
  });

  ipcMain.handle(RESOURCE_USAGE_WINDOW_CLOSE_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.close(event.sender);
  });

  ipcMain.handle(RESOURCE_USAGE_WINDOW_RENDERER_READY_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.markRendererReady(event.sender);
  });

  ipcMain.handle(RESOURCE_USAGE_WINDOW_PRESENTATION_READY_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    controller.markPresentationReady(event.sender);
  });
}
