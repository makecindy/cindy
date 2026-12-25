import type { WebContents, WebFrameMain } from 'electron';
import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { createDraftProtection } from './storageMaintenanceCore.js';

const registry = createDraftProtection();
const senders = new Map<WebContents, { sequence: number; frame: WebFrameMain; report: ReturnType<typeof registry.enroll> }>();

export function reportDraftUrls(sender: WebContents, urls: string[], frame: WebFrameMain | null): void {
  if (!frame || frame.detached || frame !== sender.mainFrame) return;
  let state = senders.get(sender);
  if (!state) {
    const current = { sequence: 0, frame, report: registry.enroll(sender.id, 'desktop', frame) };
    state = current;
    senders.set(sender, current);
    onWebContentsEvent(sender, 'did-start-navigation', (details, _url, sameDocument, mainFrame) => {
      if (!(details.isMainFrame ?? mainFrame) || (details.isSameDocument ?? sameDocument)) return;
      current.report.suspend();
    });
    onWebContentsEvent(sender, 'did-navigate', () => {
      current.frame = sender.mainFrame;
      current.report = registry.enroll(sender.id, 'desktop', current.frame);
    });
    const settle = () => { if (sender.mainFrame === current.frame) current.report.resume(); };
    sender.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => { if (isMainFrame === true) settle(); });
    onWebContentsEvent(sender, 'did-stop-loading', settle);
    onceWebContentsEvent(sender, 'destroyed', () => { current.report.close(); senders.delete(sender); });
  }
  if (frame === state.frame) state.report.report(++state.sequence, urls);
}

export function getAllRegisteredDraftUrls(): string[] {
  const snapshot = registry.snapshot();
  if (!snapshot.complete) throw new Error('Incomplete document media protection');
  return snapshot.urls;
}

export function draftProtectionRevision(): number {
  return registry.revision();
}

export function resetDraftUrlRegistry(): void { registry.clear(); senders.clear(); }
