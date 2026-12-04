import type { QuotaTraySurface, QuotaTraySurfaceReceipt } from '../../shared/performanceTrace';
import type { CollectionWindow } from './collection-windows';

/** Read only this process's tray geometry, under an explicit suite window grant. */
export function readQuotaTraySurface(options: {
  activeWindow?: CollectionWindow; requestedWindowId: unknown; mainSender: boolean;
  shutdown: boolean; mainPid: number; processInstanceId: string;
  read?: () => QuotaTraySurface | undefined;
}): QuotaTraySurfaceReceipt {
  const { activeWindow: window } = options;
  if (options.shutdown || !options.mainSender || !window?.uiSurfaceLocations?.includes('quota-tray') ||
    window.scope.windowId !== options.requestedWindowId || !window.scope.runId || !window.scope.buildId || !window.scope.scenarioId)
    return { located: false, reason: 'surface-location-not-authorized' };
  try {
    const surface = options.read?.();
    if (!surface?.enabled) return { located: false, reason: 'owned-quota-tray-unavailable-or-disabled' };
    const validPoint = (p: { x: number; y: number }) => Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) < 1e6 && Math.abs(p.y) < 1e6;
    const validRect = (r: { x: number; y: number; width: number; height: number }) => validPoint(r) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0 && r.width < 32768 && r.height < 32768;
    const { boundsDip, centerScreenPixels: p, displayScreenPixels: d } = surface;
    if (!validRect(boundsDip) || !validRect(d) || !validPoint(p) || p.x < d.x || p.y < d.y || p.x >= d.x + d.width || p.y >= d.y + d.height)
      return { located: false, reason: 'owned-tray-empty-or-offscreen' };
    return { located: true, enabled: true, boundsDip: { ...boundsDip }, centerScreenPixels: { ...p }, displayScreenPixels: { ...d },
      mainPid: options.mainPid, processInstanceId: options.processInstanceId, runId: window.scope.runId,
      buildId: window.scope.buildId, scenarioId: window.scope.scenarioId, captureWindowId: window.scope.windowId! };
  } catch { return { located: false, reason: 'owned-tray-location-failed' }; }
}
