import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(resolve(__dirname, '..', 'maker-ipc', 'register.ts'), 'utf8');
const closeSource = readFileSync(resolve(__dirname, '..', 'maker-ipc', 'orcaTeamEnd.ts'), 'utf8');

describe('disableOrcaInternal stranded-lead recovery', () => {
  it('binds the desktop close entry to the shared stranded-Lead cleanup', () => {
    expect(registerSource).toContain('const disableOrcaInternal = createOrcaTeamEnd({');
    expect(registerSource).toContain('async function clearLeadOrcaRoleState(');
  });

  it('reconciles a stranded lead in the "no active team" branch instead of plain no-op', () => {
    expect(closeSource).toContain('const role = await getSessionOrcaRole(leadSessionId);');
    expect(closeSource).toContain("if (role === 'lead') {");
  });

  it('also archives orphaned workers from non-active teams in the recovery branch', () => {
    const reconcileIndex = closeSource.indexOf(
      'await reconcileInactiveTeamWorkersForLead(leadSessionId, assertCurrent)',
    );
    const recycleIndex = closeSource.indexOf(
      "await recycleSessionWorktreeForStatusChange(sid, 'archived', workerRecycleScope)",
      reconcileIndex,
    );
    const scopeIndex = closeSource.lastIndexOf(
      'const workerRecycleScope = captureSessionRecycleScope();',
      reconcileIndex,
    );
    expect(scopeIndex).toBeGreaterThanOrEqual(0);
    expect(scopeIndex).toBeLessThan(reconcileIndex);
    expect(reconcileIndex).toBeGreaterThanOrEqual(0);
    expect(recycleIndex).toBeGreaterThan(reconcileIndex);
  });

  it('fully cleans Host-owned worker runtimes after normal team archival', () => {
    const archiveIndex = closeSource.indexOf(
      'const archivedWorkerSessionIds = await archiveWorkersByTeam(team.id,',
    );
    const recycleIndex = closeSource.indexOf(
      "recycleSessionWorktreeForStatusChange(sessionId, 'archived', workerRecycleScope)",
      archiveIndex,
    );
    const scopeIndex = closeSource.lastIndexOf(
      'const workerRecycleScope = captureSessionRecycleScope();',
      archiveIndex,
    );
    expect(scopeIndex).toBeGreaterThanOrEqual(0);
    expect(scopeIndex).toBeLessThan(archiveIndex);
    expect(archiveIndex).toBeGreaterThanOrEqual(0);
    expect(recycleIndex).toBeGreaterThan(archiveIndex);
  });

  it('schedules full removed-session cleanup after archiving one worker without awaiting it', () => {
    const archiveIndex = registerSource.indexOf('await archiveSingleWorkerSession(sessionId, beforeMutation);');
    const blockEnd = registerSource.indexOf('getManualInterrupt,', archiveIndex);
    const block = registerSource.slice(archiveIndex, blockEnd);
    const scopeIndex = registerSource.lastIndexOf(
      'const workerRecycleScope = captureSessionRecycleScope();',
      archiveIndex,
    );
    expect(scopeIndex).toBeGreaterThanOrEqual(0);
    expect(scopeIndex).toBeLessThan(archiveIndex);
    expect(archiveIndex).toBeGreaterThanOrEqual(0);
    expect(blockEnd).toBeGreaterThan(archiveIndex);
    expect(block).toContain(
      "scheduleWorktreeRecycleForStatusChange(sessionId, 'archived', workerRecycleScope);",
    );
    expect(block).not.toContain('await recycleSessionWorktreeForStatusChange');
    expect(block.indexOf('await beforeMutation?.();')).toBeLessThan(
      block.indexOf('scheduleWorktreeRecycleForStatusChange('),
    );
  });

  it('reuses clearLeadOrcaRoleState on BOTH the normal-close and stranded-recovery paths', () => {
    expect(closeSource).toContain('persistRole = !requireWorkerClosed');
    const calls = closeSource.match(/await clearLeadOrcaRoleState\(leadSessionId, assertCurrent, persistRole\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });
});
