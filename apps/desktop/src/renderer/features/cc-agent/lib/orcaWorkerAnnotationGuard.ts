import { focusAnnotationPreviewForHosts } from '@/components/chat/messageStreamAnnotationGuard';

export function orcaWorkerPreviewHost(leadSessionId: string, slot: 'primary' | 'secondary'): string {
  return JSON.stringify(['orca-worker-preview', leadSessionId, slot]);
}

export function focusOrcaWorkerPreviewBeforeSelection(
  leadSessionId: string,
  nextWorkerSessionId: string | null,
): boolean {
  if (typeof document === 'undefined') return false;
  const replacedHosts: string[] = [];
  for (const panel of document.querySelectorAll<HTMLElement>('[data-orca-worker-lead]')) {
    const { orcaWorkerLead, orcaWorkerPrimary, orcaWorkerSecondary, orcaWorkerSecondaryPinned } = panel.dataset;
    if (orcaWorkerLead !== leadSessionId || nextWorkerSessionId === orcaWorkerPrimary) continue;
    if (orcaWorkerPrimary) replacedHosts.push(orcaWorkerPreviewHost(leadSessionId, 'primary'));
    if (orcaWorkerSecondary &&
        (!nextWorkerSessionId || !orcaWorkerSecondaryPinned || nextWorkerSessionId === orcaWorkerSecondary)) {
      replacedHosts.push(orcaWorkerPreviewHost(leadSessionId, 'secondary'));
    }
  }
  return focusAnnotationPreviewForHosts(replacedHosts);
}
