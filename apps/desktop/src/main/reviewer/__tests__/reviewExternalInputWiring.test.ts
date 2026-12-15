import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { prepareReviewEvidence, verifyReviewSource } from '../reviewPreparationCore.js';

const registerSource = readFileSync(
  resolve(import.meta.dirname, '../../maker-ipc/register.ts'),
  'utf8',
);
const reviewStartSource = readFileSync(
  resolve(import.meta.dirname, '../../maker-ipc/reviewStartHandler.ts'),
  'utf8',
);

describe('Review external input wiring', () => {
  it('guards direct send/steer and every input-queue mutation at Main', () => {
    expect(registerSource).toMatch(
      /const assertRemoteInputControlBoundary[\s\S]*?await assertReviewExternalInputAllowed\(sid\);/,
    );
    for (const channel of ['INPUT_ENQUEUE', 'INPUT_STEER', 'INPUT_CLEAR_SESSION']) {
      expect(registerSource).toMatch(
        new RegExp(
          `MAKER_INVOKE\\.${channel}[\\s\\S]{0,700}await assertReviewExternalInputAllowed\\(sid\\);`,
        ),
      );
    }
  });

  it('allows only local Stop through the Review input guard', () => {
    expect(registerSource).toMatch(
      /if \(intent !== 'stop' \|\| remote\) await assertReviewExternalInputAllowed\(sid\);/,
    );
    const stopHandlerStart = registerSource.indexOf(
      'ipcMain.handle(MAKER_INVOKE.INPUT_STOP',
    );
    const stopHandlerEnd = registerSource.indexOf(
      'ipcMain.handle(MAKER_INVOKE.INPUT_RESUME',
      stopHandlerStart,
    );
    const stopHandler = registerSource.slice(stopHandlerStart, stopHandlerEnd);
    expect(stopHandler).toContain('const remote = isDeviceLinkInvoke();');
    expect(stopHandler).toContain(
      "await assertRemoteInputControlBoundary(sid, remote, opts, 'stop');",
    );
    expect(stopHandler).toContain(
      'if (!remote) reviewRunControl.noteReviewerStopRequested(sid);',
    );
  });

  it('also rejects local cross-task and Orca delivery into Review tasks', () => {
    expect(registerSource).toMatch(
      /async function sendToSessionInternal[\s\S]*?await assertReviewExternalInputAllowed\(targetSessionId\);/,
    );
    expect(registerSource).toMatch(
      /const dispatchOrEnqueueOrcaInterAgentMessage[\s\S]*?await assertReviewExternalInputAllowed\(params\.targetSessionId\);/,
    );
    expect(registerSource).toMatch(
      /const sendToAgentAccepted[\s\S]*?await assertReviewExternalInputAllowed\(sessionId\);/,
    );
    expect(registerSource).toMatch(
      /const steerToAgentAccepted[\s\S]*?await assertReviewExternalInputAllowed\(sessionId\);/,
    );
  });

  it('keeps the one allowed initial prompt on the host-only direct Session handle', () => {
    expect(reviewStartSource).toContain('const sendResult = await reviewer.send(launch.message');
    expect(reviewStartSource).not.toContain('MAKER_INVOKE.SEND');
    expect(reviewStartSource).not.toContain('MAKER_INVOKE.INPUT_ENQUEUE');
  });

  it('fingerprints reviewed evidence instead of scanning the whole workspace', () => {
    expect(registerSource).not.toContain(
      'const artifactPaths = [...reviewReadPaths, sourceWorkingDir];',
    );
    expect(registerSource).toContain(
      'const artifactPaths = [...new Set([...reviewReadPaths, ...changeSetContent.paths])];',
    );
    expect(registerSource).toContain('const changeSetIsReviewed = !evidence.workspace?.dirty');
    expect(registerSource).toMatch(
      /\?\s*reviewChangeSetContentPaths\(evidence\.changeSet, sourceWorkingDir\)\s*:\s*\{ paths: \[\], truncated: false \};/,
    );
    expect(registerSource).toContain('if (changeSetContent.truncated) {');
    expect(registerSource).not.toContain(
      'if (changeSetContent.truncated && !evidence.workspaceFingerprint) {',
    );
    expect(registerSource).toContain(
      'const artifactFingerprintOptions = { linkConfinementRoot: sourceWorkingDir };',
    );
    expect(registerSource).toContain('const artifactFingerprintIsCurrent = async');
    expect(registerSource).toContain('const completeArtifactFingerprintIsCurrent = ()');
    expect(registerSource).toContain('completeArtifactsAreCurrent: () => completeArtifactFingerprintIsCurrent()');
    expect(registerSource).toContain('inReviewWorkspace(() => reviewBranchBaselineIsCurrent(source.id, evidence.branch))');
  });

  it('reports an unavailable branch and releases the remote input before rejecting', async () => {
    const events: string[] = [];
    await expect(prepareReviewEvidence({
      sourceSessionId: 'source', workingDir: process.cwd(), attachments: [],
      deviceLinkInvoke: true, releaseInputAttachments: async () => { events.push('release'); },
    }, {
      owner: {
        instanceId: 'test', processId: process.pid,
        liveness: { version: 1, port: 1, token: 'review-preparation-fixture' },
      },
      evidence: {
        listReviewHistoricalAttachments: async () => [],
        resolveReviewArtifactPath: async () => null,
        loadReviewEvidence: async () => ({
          context: [], contextFingerprint: '', workspace: null, workspaceFingerprint: null,
          branch: null, branchUnavailableReason: 'missing base', changeSet: null, artifacts: [],
          artifactExcerpts: [], artifactWarnings: [], attachmentBlocks: [], readRoots: [],
          reviewReadPaths: [], focusPath: null, artifactsOmitted: false,
        }),
      },
      confirmArtifacts: async () => { throw new Error('unexpected confirmation'); },
      selectWorkspace: async () => { throw new Error('unexpected selection'); },
      inReviewWorkspace: (_dir, task) => task(),
      resolveRepoRoot: async () => null,
      listTouchedDirs: async () => [],
      loadAdditionalRepositories: async () => ({ repos: [], skipped: [], uncheckedDirs: 0 }),
    })).rejects.toThrow("Review could not load this branch's changes (missing base)");
    expect(events).toEqual(['release']);
  });

  it.each(['start', 'publish'] as const)('checks the active source and all baselines at %s', async phase => {
    expect(registerSource).toContain(`verifyReviewSource('${phase}', evidence.contextFingerprint, sourceVerification)`);
    expect(registerSource).toContain('reviewSourceIdentityMatches(source, await readCurrentSourceIdentity())');
    const when = phase === 'start' ? 'before Review started' : 'while Review was running';
    const yes = async () => true;
    const ports = {
      sourceIdentityMatches: yes,
      sourceHasActiveTurn: async () => false,
      readContextFingerprint: async () => 'original',
      workspaceFingerprintIsCurrent: yes,
      branchBaselineIsCurrent: yes,
      additionalRepositoriesAreCurrent: yes,
      authorizedArtifactsAreCurrent: yes,
      completeArtifactsAreCurrent: yes,
    };
    expect(await verifyReviewSource(phase, 'original', ports)).toBeNull();
    const checks = [
      ['sourceIdentityMatches', 'source-workspace-changed'],
      ['sourceHasActiveTurn', 'source-conversation-changed'],
      ['readContextFingerprint', 'source-conversation-changed'],
      ['workspaceFingerprintIsCurrent', 'source-files-changed'],
      ['branchBaselineIsCurrent', 'source-files-changed'],
      ['additionalRepositoriesAreCurrent', 'source-files-changed'],
      ['authorizedArtifactsAreCurrent', 'artifact-changed'],
      ['completeArtifactsAreCurrent', 'artifact-changed'],
    ] as const;
    for (const [key, code] of checks) {
      const calls: string[] = [];
      const changed = Object.fromEntries(Object.entries(ports).map(([name, read]) => [name, async () => {
        calls.push(name);
        if (name !== key) return read();
        if (key === 'readContextFingerprint') return 'changed';
        return key === 'sourceHasActiveTurn';
      }])) as typeof ports;
      expect(await verifyReviewSource(phase, 'original', changed)).toMatchObject({
        code, message: expect.stringContaining(when),
      });
      expect(calls).toEqual(checks.slice(0, checks.findIndex(([name]) => name === key) + 1).map(([name]) => name));
    }
  });

  it('prepares Review on demand and reconciles only the requested source task', () => {
    expect(registerSource.match(/createRetryableReviewInitialization\(/g)).toHaveLength(2);
    expect(registerSource).not.toContain('void ensureReviewRuntimeReady().catch(() => {});');
    expect(registerSource).not.toContain('reconcileStaleLeases');
    expect(registerSource).not.toContain(`LIKE '%"reviewRun"%'`);
    expect(registerSource).toContain(
      'await sessionTurnLeaseTracker.refreshActiveLeaseOwners();',
    );
    expect(registerSource).toContain(
      'void cleanupOrphanedTempAttachments({ currentOwner: reviewRunOwner }).catch',
    );
    const wireSessionStart = registerSource.indexOf('export function wireSessionToIpc');
    const wireSessionEnd = registerSource.indexOf(
      'export const wireSessionToIpcExternal',
      wireSessionStart,
    );
    expect(registerSource.slice(wireSessionStart, wireSessionEnd)).not.toContain(
      'ensureReviewOwnerLivenessReady()',
    );
    expect(reviewStartSource.indexOf('const request = readStartReviewRequest(raw);')).toBeLessThan(
      reviewStartSource.indexOf('await deps.waitUntilReady(request.sourceSessionId);'),
    );
    expect(registerSource).toMatch(
      /waitUntilReady: async \(sourceSessionId\) => \{\s+await ensureReviewRuntimeReady\(\);\s+[\s\S]*?await reconcileReviewForSource\(sourceSessionId\);/,
    );
    const sourceReadStart = registerSource.indexOf('const readSourceReviewCards');
    const sourceReadEnd = registerSource.indexOf('const reconcileReviewForSource', sourceReadStart);
    const sourceRead = registerSource.slice(sourceReadStart, sourceReadEnd);
    expect(sourceRead).toContain('eq(messages.sessionId, sourceSessionId)');
    expect(sourceRead).toContain("gte(messages.clientId, 'review:')");
    expect(sourceRead).toContain("lt(messages.clientId, 'review;')");

    const reconcileStart = registerSource.indexOf('const reconcileReviewForSource');
    const reconcileEnd = registerSource.indexOf(
      'const sourceHasPersistedRunningReview',
      reconcileStart,
    );
    const reconcileSource = registerSource.slice(reconcileStart, reconcileEnd);
    expect(reconcileSource).toContain(
      'readPersistedReviewSourceLease(dbClient, sourceSessionId)',
    );
    expect(reconcileSource.indexOf('patchMessageAgentMeta')).toBeLessThan(
      reconcileSource.indexOf('releaseReviewSourceLease'),
    );
  });
});
