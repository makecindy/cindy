import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { isRemoteExecBackgroundWakeupClientId, isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import type { StartupInterruptedActivity } from '../../device-link/taskActivity.js';
import type { StartupInterruptedAutoResumeRunner, StartupInterruptedAutoResumeSummary } from '../startupInterruptedAutoResume.js';

interface StartupInterruptedEntry {
  online(id: string, isWorkerProviderReachable?: (agentDeviceId: string | null) => Promise<boolean>): Promise<boolean>;
  offline(id: string): Promise<boolean>;
  start(): Promise<StartupInterruptedAutoResumeSummary>;
  getRunner(): StartupInterruptedAutoResumeRunner;
  readActivity(): Promise<StartupInterruptedActivity>;
  holdStartupImageCheck(id: string): (() => void) | undefined;
  noteStartupUserInput(id: string, text: string, clientId?: unknown): void;
}

export function loadStartupInterruptedEntry(bindings: Record<string, unknown>): StartupInterruptedEntry {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const start = source.indexOf('function buildStartupContinueQueuedItem(');
  const end = source.indexOf('export function cancelStartupInterruptedAutoResume(', start);
  if (start < 0 || end < 0) throw new Error('Startup interrupted recovery wiring not found');
  const workerStart = source.indexOf('  startupOrcaWorkerContinuationHolder = async (');
  const workerEnd = source.indexOf('  orcaWorkerReportQueueForBridge = ', workerStart);
  if (workerStart < 0 || workerEnd < 0) throw new Error('Startup Worker continuation wiring not found');
  const runStart = source.indexOf('export function runStartupInterruptedAutoResumeForActiveOwner(');
  const runEnd = source.indexOf('const STARTUP_AUTO_RESUME_WAIT_TIMEOUT_MS', runStart);
  const settingsStart = source.indexOf('export function isStartupInterruptedAutoResumeEnabled(');
  const settingsEnd = source.indexOf('export const startupAutoContinuePending', settingsStart);
  if (Math.min(runStart, runEnd, settingsStart, settingsEnd) < 0) throw new Error('Startup runner wiring not found');
  const activityStart = source.indexOf('export async function readStartupInterruptedActivity(');
  const activityEnd = source.indexOf('export async function listStartupAutoResumeCoveredSessionIds(', activityStart);
  const workerBinding = 'orcaTeamService' in bindings
    ? 'let startupOrcaWorkerContinuationHolder;\n' + source.slice(workerStart, workerEnd)
    : '';
  const program = transpileModule(
    source.slice(start, end) + workerBinding
      + (source.slice(settingsStart, settingsEnd) + source.slice(runStart, runEnd)).replaceAll('export function ', 'function ')
      + source.slice(activityStart, activityEnd).replace('export async function ', 'async function ')
      + 'return {readActivity: readStartupInterruptedActivity, online: resumeStartupInterruptedSessionNow, offline: parkInterruptedSessionForNetworkRecovery,'
      + 'start: runStartupInterruptedAutoResumeForActiveOwner, getRunner: () => activeStartupAutoResumeRunner,'
      + 'holdStartupImageCheck, noteStartupUserInput};',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  const ports = {
    getDeviceLinkInvokeContext, isRemoteExecBackgroundWakeupClientId, isSyntheticTriggerText,
    refreshDeviceLinkTaskActivity: () => {},
    isSessionNotificationsMutedSync: () => false,
    readSessionInboxFacts: async () => null,
    taskSnoozeUntil,
    ...bindings,
  };
  return new Function(...Object.keys(ports), program)(...Object.values(ports)) as StartupInterruptedEntry;
}
