// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProjectCopyReport } from '@cindy/device-link';
import { ProjectChecklist } from '../ProjectChecklist';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { name?: string; names?: string }) =>
    opts?.name || opts?.names || key }),
}));
afterEach(cleanup);

it('separates missing commands, logins, failed verification and items already handled', () => {
  const report: ProjectCopyReport = {
    source: '/project', destination: '/new/project', complete: true, verification: 'verified',
    conflicts: [], skipped: [], missing: 1, added: 1, identical: 0, localOnly: 0, sessions: 1,
    restored: 1, unchanged: 0, workers: 0, memory: 1, worktrees: 0, repositoryConflict: false,
    environment: { sourceCli: true, targetCli: false, found: ['node', 'git'], configFiles: 1, mcpFiles: 1 },
  };
  render(<ProjectChecklist reports={[
    report, { ...report, source: '/unverified', verification: 'changed', missingTools: ['git', 'pnpm'] },
  ]} dependencies={[
    { id: 'first', kind: 'provider-sign-in', label: 'Google' },
    { id: 'second', kind: 'mcp-token', label: 'Done', done: true },
    { id: 'third', kind: 'local-mcp', label: 'Calendar' },
  ]} />);
  expect(screen.getByText('node')).toBeTruthy();
  expect(screen.queryByText('Done')).toBeNull();
  const group = (key: string) => screen.getByText('setupMigration.projects.audit.' + key).parentElement!;
  for (const label of ['git', 'pnpm', 'setupMigration.projects.audit.feishu', 'Calendar']) {
    expect(group('install').contains(screen.getByText(label))).toBe(true);
  }
  expect(group('signIn').contains(screen.getByText('Google'))).toBe(true);
  expect(group('review').contains(screen.getByText('/unverified'))).toBe(true);
  expect(screen.queryByText('/project')).toBeNull();
});
