import type { WebContents, WebFrameMain } from 'electron';
import { createDraftProtection } from './storageMaintenanceCore.js';

const registry = createDraftProtection();
const senders = new Map<WebContents, { sequence: number; navigating: boolean; report: ReturnType<typeof registry.enroll> }>();

export function reportDraftUrls(sender: WebContents, urls: string[], frame: WebFrameMain | null): void {
  if (!frame || frame.detached || frame !== sender.mainFrame) return;
  let state = senders.get(sender);
  if (!state) {
    const current = { sequence: 0, navigating: false, report: registry.enroll(sender.id, 'desktop', frame) };
    state = current;
    senders.set(sender, current);
    sender.on('did-start-navigation', (details, _url, sameDocument, mainFrame) => {
      if (!(details.isMainFrame ?? mainFrame) || (details.isSameDocument ?? sameDocument)) return;
      current.navigating = true;
      current.report = registry.enroll(sender.id, 'desktop', {});
    });
    const resume = () => { current.navigating = false; };
    sender.on('did-navigate', resume);
    sender.on('did-stop-loading', resume);
    sender.once('destroyed', () => { current.report.close(); senders.delete(sender); });
  }
  if (!state.navigating) state.report.report(++state.sequence, urls);
}

export function getAllRegisteredDraftUrls(): string[] {
  const snapshot = registry.snapshot();
  if (!snapshot.complete) throw new Error('Incomplete document media protection');
  return snapshot.urls;
}

export function resetDraftUrlRegistry(): void { registry.clear(); senders.clear(); }
