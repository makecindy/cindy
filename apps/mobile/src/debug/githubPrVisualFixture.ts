import {
  parseGithubPr,
  type SessionPrRef,
  type SessionPrRefAction,
} from "@cindy/maker-shared";

const tasks = new Map<string, SessionPrRef[]>();
const failedPrNumber = 4670;
const composerPrs = [
  { prNumber: 4671, title: '修复登录页布局', status: 'open' },
  { prNumber: failedPrNumber, title: '整理发布说明', status: 'open' },
  { prNumber: 4669, title: '优化深色模式', status: 'merged' },
  { prNumber: 4668, title: '更新应用图标', status: 'merged' },
];

export function githubPrVisualFixture(channel: string, raw: unknown): unknown {
  const sessionId = typeof raw === 'string' ? raw : (raw as { sessionId?: string } | null)?.sessionId;
  if (channel === 'git-context:github-read') {
    const request = raw as { method?: string; args?: { pr?: { repo: string; number: number }; kind?: string } } | null;
    const pr = request?.args?.pr;
    if (request?.method === 'get_pr_details' && pr?.repo === 'example/project' && pr.number === failedPrNumber && request.args?.kind === 'checks') {
      return { ok: true, has_more: false, items: [
        { name: 'iOS UI Tests', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'Android Build', status: 'IN_PROGRESS' },
        { name: 'Typecheck', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'Unit Tests', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ] };
    }
  }
  if (sessionId === 'visual-prompt-recommendation' || sessionId === 'visual-running') {
    const samples = sessionId === 'visual-running' ? composerPrs.slice(0, 3) : composerPrs.slice(1);
    const refs = samples.map(({ prNumber }, index) => ({
      id: `sample-${prNumber}`, sessionId, owner: 'example', repo: 'project', prNumber,
      url: `https://github.com/example/project/pull/${prNumber}`, firstSeenAt: 1, lastSeenAt: 3 - index,
    }));
    if (channel === 'git-context:pr-refs:list') return refs;
    if (channel === 'git-context:pr-status') return refs.map((ref, index) => ({
      ...ref, ...samples[index], ok: true,
      htmlUrl: ref.url, branch: `release-${ref.prNumber}`, unresolvedCount: 0,
      checks: ref.prNumber === failedPrNumber
        ? { total: 5, passed: 3, skipped: 0, failed: 1, pending: 1 }
        : { total: 3, passed: 3, skipped: 0, failed: 0, pending: 0 },
    }));
  }
  if (channel !== "git-context:pr-refs:manage") return undefined;
  const input = raw as { sessionId: string } & (
    SessionPrRefAction | { action: "list" }
  );
  let rows = tasks.get(input.sessionId);
  if (!rows) {
    rows = ["explicit", "legacy", "removed"].map((kind, index) => ({
      id: `mock-pr-${index}`,
      sessionId: input.sessionId,
      owner: "example",
      repo: "project",
      prNumber: index + 1,
      url: `https://github.com/example/project/pull/${index + 1}`,
      firstSeenAt: 1,
      lastSeenAt: 1,
      priority: 3 - index,
      pinned: false,
      manuallyAdded: kind !== "legacy",
      associationSource: kind === "legacy" ? "legacy" : "explicit",
      removedAt: kind === "removed" ? 1 : null,
    }));
    tasks.set(input.sessionId, rows);
  }
  if (input.action === "add") {
    const pr = parseGithubPr({ url: input.url });
    if (!rows.some((row) => row.url === pr.url))
      rows.push({
        ...pr,
        id: `mock-${rows.length}`,
        sessionId: input.sessionId,
        firstSeenAt: 1,
        lastSeenAt: 1,
        associationSource: "explicit",
        removedAt: null,
      });
  } else if (input.action === "reorder") {
    input.ids.forEach((id, index) => {
      const row = rows.find((item) => item.id === id);
      if (row) row.priority = input.ids.length - index;
    });
  } else if (input.action !== "list") {
    const row = rows.find((item) => item.id === input.id);
    if (row) {
      if (input.action === "remove") {
        row.removedAt = 1;
        row.pinned = false;
      } else if (input.action === "restore") {
        row.removedAt = null;
        row.associationSource = "explicit";
      } else row.pinned = input.action === "pin";
    }
  }
  return structuredClone(
    [...rows].sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (b.priority ?? 0) - (a.priority ?? 0),
    ),
  );
}
