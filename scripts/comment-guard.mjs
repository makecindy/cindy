import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { campaignKey, classify } from './comment-risk.mjs';

const repo = 'makecindy/cindy';
const apiRoot = 'https://api.github.com';
const root = '/repos/' + repo;
const fields = 'id body authorAssociation author { __typename login } isMinimized viewerCanMinimize';
const read = `query($id: ID!) {
  node(id: $id) {
    __typename
    ... on IssueComment { ${fields} repository { nameWithOwner } }
    ... on PullRequestReviewComment { ${fields} pullRequest { repository { nameWithOwner } } }
  }
}`;
const hide = `mutation($id: ID!) {
  minimizeComment(input: { subjectId: $id, classifier: SPAM }) { minimizedComment { isMinimized } }
}`;

async function request(path, data) {
  const response = await fetch(apiRoot + path, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    body: data && JSON.stringify(data),
  });
  if (!response.ok) throw new Error('github-http-' + response.status);
  const result = await response.json();
  if (data && (result.errors?.length || !result.data)) throw new Error('graphql-failed');
  return result;
}

async function* pages(api, path) {
  for (let page = 1; page <= 50; page++) {
    const rows = await api(root + path + '&per_page=100&page=' + page);
    if (!Array.isArray(rows)) throw new Error('unexpected-page');
    yield* rows;
    if (rows.length < 100) return;
  }
  throw new Error('scan-limit');
}

async function* sources(event, payload, api, now) {
  if (event === 'issue_comment') {
    yield ['comment', payload.comment];
    return;
  }
  if (event === 'issues') {
    yield ['topic', payload.issue];
    return;
  }
  if (!['schedule', 'workflow_dispatch'].includes(event)) throw new Error('unexpected-event');
  const since = new Date(now - 2 * 3600000).toISOString();
  const filter = '?sort=updated&direction=desc&since=' + since;
  for (const [kind, path] of [['comment', '/issues/comments'], ['inline', '/pulls/comments']]) {
    for await (const row of pages(api, path + filter)) yield [kind, row];
  }
  for await (const row of pages(api, '/issues' + filter + '&state=all')) {
    yield ['topic', row];
    if (row.pull_request && Number.isSafeInteger(row.number)) {
      for await (const review of pages(api, '/pulls/' + row.number + '/reviews?')) {
        if (review.body) yield ['review', review];
      }
    }
  }
}

async function moderate(api, kind, row, risk, dry) {
  if (dry || !['known', 'hide'].includes(risk) || !['comment', 'inline'].includes(kind)
      || row.author_association !== 'NONE' || row.user?.type !== 'User'
      || !row.user.login || !row.node_id) return 'review';
  const variables = { id: row.node_id };
  const { data } = await api('/graphql', { query: read, variables });
  const node = data.node;
  if (!node || node.isMinimized) return 'unavailable';
  const owner = kind === 'comment' ? node.repository : node.pullRequest?.repository;
  if (owner?.nameWithOwner !== repo || node.id !== row.node_id ||
      node.__typename !== (kind === 'comment' ? 'IssueComment' : 'PullRequestReviewComment') ||
      node.authorAssociation !== 'NONE' || node.author?.__typename !== 'User' ||
      node.author.login !== row.user.login || node.body !== row.body) return 'changed';
  if (!node.viewerCanMinimize) throw new Error('cannot-minimize');
  const result = await api('/graphql', { query: hide, variables });
  if (!result.data.minimizeComment?.minimizedComment?.isMinimized) throw new Error('not-minimized');
  return 'hidden';
}

export async function audit(event, payload, api = request, now = Date.now()) {
  if (payload.repository?.full_name !== repo) throw new Error('wrong-repository');
  const campaigns = new Map();
  const findings = [];
  let scanned = 0;
  for await (const [kind, row] of sources(event, payload, api, now)) {
    if (!Number.isSafeInteger(row?.id)) throw new Error('invalid-object');
    scanned++;
    const text = kind === 'topic' ? [row.title, row.body].join('\n') : row.body || '';
    const risk = classify(text);
    if (risk === 'allow') continue;
    const key = campaignKey(text);
    if (key && Number.isSafeInteger(row.user?.id)) {
      if (!campaigns.has(key)) campaigns.set(key, new Set());
      campaigns.get(key).add(row.user.id);
    }
    const action = await moderate(api, kind, row, risk, event === 'workflow_dispatch');
    findings.push({ kind, id: row.id, risk, action });
  }
  return { scanned, findings, repeated: [...campaigns.values()].filter(users => users.size > 1).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    if (env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== 'refs/heads/main' || !env.GH_TOKEN) {
      throw new Error('invalid-context');
    }
    const report = await audit(env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')));
    const lines = ['Scanned ' + report.scanned + ', cross-account matches ' + report.repeated];
    for (const { kind, id, risk, action } of report.findings.slice(0, 100)) {
      const line = [kind, id, risk, action].join(' ');
      lines.push('- ' + line);
      if (action === 'review') console.log('::warning::' + line);
    }
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  } catch (error) {
    const code = /^(github-http-\d{3}|graphql-failed|cannot-minimize|not-minimized|scan-limit|invalid-context)$/.test(error.message)
      ? error.message : 'scan-incomplete';
    console.error('::error::' + code);
    process.exitCode = 1;
  }
}
