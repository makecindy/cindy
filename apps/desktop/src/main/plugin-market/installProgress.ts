import type { DownloadProgress } from '../../shared/downloadProgress.js';
import type { PluginMarketInstallProgress } from '../../shared/pluginMarket.js';
import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import { createDownloadProgressReporter, type DownloadOptions } from '../downloader/service.js';

export interface PluginInstallProgress {
  readonly callbacks: Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>;
  expect(totalBytes: number): void;
  consentPrompt(prompt: GhostInstallConsentPrompt): GhostInstallConsentPrompt;
  installing(): void;
  settle(outcome: 'completed' | 'failed' | 'cancelled'): void;
  reportDeferredFailure(pluginName: string): void;
}

export function createPluginInstallProgress(
  pluginId: string,
  emit: (progress: PluginMarketInstallProgress) => void,
): PluginInstallProgress {
  let awaitingConsent = false;
  const send = (download: DownloadProgress, deferredFailurePluginName?: string) => {
    try {
      emit({
        pluginId,
        download,
        ...(awaitingConsent ? { awaitingConsent: true } : {}),
        ...(deferredFailurePluginName !== undefined ? { deferredFailurePluginName } : {}),
      });
    } catch {
    }
  };
  const reporter = createDownloadProgressReporter({ emit: send });
  const setAwaitingConsent = (next: boolean) => {
    awaitingConsent = next;
    send(reporter.snapshot());
  };
  return {
    callbacks: reporter.callbacks,
    expect: (totalBytes) => reporter.reset('preparing', totalBytes),
    consentPrompt(prompt) {
      const reported: GhostInstallConsentPrompt = async (request) => {
        setAwaitingConsent(true);
        try {
          return await prompt(request);
        } finally {
          setAwaitingConsent(false);
        }
      };
      if (prompt.uiCapabilityApproval !== undefined) {
        reported.uiCapabilityApproval = prompt.uiCapabilityApproval;
      }
      if (prompt.composerPetApproval !== undefined) reported.composerPetApproval = prompt.composerPetApproval;
      if (prompt.sessionBadgeApproval !== undefined) reported.sessionBadgeApproval = prompt.sessionBadgeApproval;
      if (prompt.messageActionApproval !== undefined) reported.messageActionApproval = prompt.messageActionApproval;
      if (prompt.requestOutcome) {
        const inner = prompt.requestOutcome;
        reported.requestOutcome = async (request) => {
          setAwaitingConsent(true);
          try {
            return await inner(request);
          } finally {
            setAwaitingConsent(false);
          }
        };
      }
      return reported;
    },
    installing: () => reporter.setPhase('installing'),
    settle: (outcome) => reporter.setPhase(outcome),
    reportDeferredFailure: (pluginName) => send({
      ...reporter.snapshot(), phase: 'failed', etaSeconds: null, speedBps: 0,
    }, pluginName),
  };
}
