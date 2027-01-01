import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const nullableText = { ...text, nullable: true } as const;
const number = { type: 'number' } as const;
const nullableNumber = { ...number, nullable: true } as const;
const boolean = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const enumText = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const nullableEnum = (...values: string[]) => ({ type: 'string', enum: values, nullable: true }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true });
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true });
const maybe = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true, nullable: true });

const sessionId = bounded(512);
const gitText = { type: 'string', maxLength: 4096 } as const;
const disabledReason = nullableEnum('remote-session', 'no-session', 'no-workdir', 'non-git', 'git-unavailable',
  'svn-unavailable', 'invalid-worktree', 'unknown');
const diffSource = enumText('staged', 'unstaged', 'commit', 'branch', 'turn');
const changeKind = enumText('added', 'modified', 'deleted', 'renamed', 'copied', 'typechange', 'untracked', 'unknown');

const scope = object({
  vcs: optional(enumText('svn', 'git')),
  sessionId: text,
  workdir: nullableText,
  worktreePath: nullableText,
  workingDir: nullableText,
  repoRoot: nullableText,
  branch: nullableText,
  headOid: nullableText,
  isDetached: boolean,
  isUnborn: boolean,
  source: nullableEnum('telemetry', 'worktree', 'workingDir', 'remote'),
  aheadBehind: object({ ahead: number, behind: number, upstream: nullableText, stale: boolean }),
  disabledReason,
  disabledMessage: nullableText,
  resolutionChain: array(object({ source: text, path: nullableText, ok: boolean, reason: optional(text) })),
});

const fileStatus = object({
  path: text,
  oldPath: nullableText,
  indexStatus: nullableEnum('added', 'modified', 'deleted', 'renamed', 'copied', 'typechange', 'unmerged'),
  worktreeStatus: nullableEnum('modified', 'deleted', 'renamed', 'typechange', 'untracked', 'unmerged'),
  isUntracked: boolean,
  isUnmerged: boolean,
  isSubmodule: boolean,
  sources: array(enumText('staged', 'unstaged')),
  rawXY: text,
});

const status = object({
  scope,
  files: array(fileStatus),
  stagedCount: number,
  unstagedCount: number,
  untrackedCount: number,
  unmergedCount: number,
  inProgress: array(object({ kind: enumText('merge', 'rebase', 'cherry-pick', 'squash', 'unknown'), marker: text, path: text })),
  writeDisabledReasons: array(text),
  dirty: boolean,
});

const line = object({
  index: number,
  type: enumText('context', 'add', 'delete'),
  content: text,
  raw: text,
  oldLineNumber: nullableNumber,
  newLineNumber: nullableNumber,
  originalLineNumber: nullableNumber,
  selectable: boolean,
  noTrailingNewLine: boolean,
});

const hunk = object({
  index: number,
  header: text,
  oldStart: number,
  oldLines: number,
  newStart: number,
  newLines: number,
  section: text,
  lines: array(line),
  selectableLines: array(number),
  raw: text,
});

const fileDiff = object({
  id: text,
  source: diffSource,
  path: text,
  oldPath: nullableText,
  status: changeKind,
  kind: enumText('text', 'binary', 'large-text', 'too-large', 'submodule', 'unrenderable'),
  size: nullableNumber,
  additions: number,
  deletions: number,
  isBinary: boolean,
  isSubmodule: boolean,
  isTooLarge: boolean,
  mode: object({ old: nullableText, new: nullableText }),
  index: object({ oldOid: nullableText, newOid: nullableText }),
  rawHeader: text,
  rawPatch: text,
  hunks: array(hunk),
  error: nullableText,
});

const capped = nullable(object({
  reason: enumText('file-count', 'changed-lines', 'changed-bytes'),
  stats: object({ fileCount: number, totalChangedLines: number, totalChangedBytes: number }),
  files: array(object({
    id: text,
    source: diffSource,
    path: text,
    oldPath: nullableText,
    status: changeKind,
    additions: number,
    deletions: number,
    changedLines: number,
    changedBytes: number,
    isBinary: boolean,
    isSubmodule: boolean,
  })),
}));

const summary = object({
  sessionId: text,
  disabledReason,
  disabledMessage: nullableText,
  totalFiles: number,
  stagedFiles: number,
  unstagedFiles: number,
  untrackedFiles: number,
  unmergedFiles: number,
  dirty: boolean,
});

const warning = nullable(object({
  code: enumText('base-missing', 'no-base-candidates', 'merge-base-missing', 'too-many-files', 'unborn'),
  message: text,
  requestedBaseRef: optional(text),
  fileCount: optional(number),
  limit: optional(number),
}));

const reviewData = object({
  scope,
  status: nullable(status),
  diffs: object({
    staged: array(fileDiff),
    unstaged: array(fileDiff),
    capped: optional(object({ staged: capped, unstaged: capped })),
  }),
  summary,
});

const commitList = object({
  scope,
  baseRef: nullableText,
  baseOid: nullableText,
  headOid: nullableText,
  commits: array(object({ oid: text, shortOid: text, title: text, authorTime: number })),
  warning,
});

const commitDiff = object({ scope, commitOid: text, diffs: array(fileDiff), capped });

const branchDiff = object({
  scope,
  baseRef: nullableText,
  baseOid: nullableText,
  headOid: nullableText,
  mergeBaseOid: nullableText,
  candidates: array(object({
    refName: text,
    shortName: text,
    kind: enumText('upstream', 'remote-default', 'local', 'remote'),
    remote: nullableText,
    oid: text,
    isLocalUpstream: optional(boolean),
    isStaleRisk: optional(boolean),
    isDefaultBranch: optional(boolean),
  })),
  diffs: array(fileDiff),
  capped,
  warning,
});

const imageSide = nullable(object({
  present: boolean,
  oid: nullableText,
  mime: nullableText,
  size: nullableNumber,
  dataUrl: optional(text),
  tooLarge: optional(boolean),
  error: maybe(text),
}));

const imagePreview = object({ diffId: text, old: imageSide, new: imageSide, maxBytes: number });

const markdownPreview = object({
  diffId: text,
  content: nullableText,
  size: nullableNumber,
  baseDir: nullableText,
  maxBytes: number,
  reason: nullableEnum('not-markdown', 'deleted', 'unsupported-kind', 'too-large', 'missing', 'unsafe-path',
    'source-missing', 'read-error'),
  error: nullableText,
});

const reviewRepos = object({
  eligible: boolean,
  repos: array(object({
    relativePath: text,
    branch: nullableText,
    isDetached: boolean,
    changedFiles: nullableNumber,
  })),
  defaultRepoPath: nullableText,
  activeAutoRepo: nullable(object({
    name: text,
    branch: nullableText,
    isDetached: boolean,
    changedFiles: nullableNumber,
  })),
  truncated: boolean,
  truncatedReason: nullableEnum('repo-limit', 'dir-limit', 'timeout'),
});

const ignoreWhitespace = optional(boolean);
const repoPath = maybe(gitText);
const previewParams = object({ sessionId, diff: json, commitOid: maybe(gitText), branchBaseRef: maybe(gitText) });
const previewParamsV2 = object({ ...previewParams.properties, repoPath });

const read = (entry: Pick<HostIpcEntry, 'channel' | 'params' | 'result'>): HostIpcEntry => ({
  contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', timeoutMs: 15_000, ...entry,
});

export const GIT_REVIEW_IPC: readonly HostIpcEntry[] = [
  read({
    channel: 'git-review:branch-diff',
    params: [object({ sessionId, baseRef: maybe(gitText), ignoreWhitespace })],
    result: branchDiff,
  }),
  read({
    channel: 'git-review:branch-diff:v2',
    params: [object({ sessionId, baseRef: maybe(gitText), ignoreWhitespace, repoPath })],
    result: branchDiff,
  }),
  read({
    channel: 'git-review:commit-diff',
    params: [object({ sessionId, oid: gitText, ignoreWhitespace })],
    result: commitDiff,
  }),
  read({
    channel: 'git-review:commit-diff:v2',
    params: [object({ sessionId, oid: gitText, ignoreWhitespace, repoPath })],
    result: commitDiff,
  }),
  read({
    channel: 'git-review:commits',
    params: [object({ sessionId, baseRef: maybe(gitText) })],
    result: commitList,
  }),
  read({
    channel: 'git-review:commits:v2',
    params: [object({ sessionId, baseRef: maybe(gitText), repoPath })],
    result: commitList,
  }),
  read({
    channel: 'git-review:file-diff',
    params: [object({
      sessionId,
      source: enumText('staged', 'unstaged', 'commit', 'branch'),
      path: gitText,
      oldPath: maybe(gitText),
      commitOid: maybe(gitText),
      branchBaseRef: maybe(gitText),
      ignoreWhitespace,
    })],
    result: object({ scope, diff: nullable(fileDiff) }),
  }),
  read({
    channel: 'git-review:file-diff:v2',
    params: [object({
      sessionId,
      source: enumText('staged', 'unstaged', 'commit', 'branch'),
      path: gitText,
      oldPath: maybe(gitText),
      commitOid: maybe(gitText),
      branchBaseRef: maybe(gitText),
      ignoreWhitespace,
      repoPath,
    })],
    result: object({ scope, diff: nullable(fileDiff) }),
  }),
  read({
    channel: 'git-review:get',
    params: [object({ sessionId, ignoreWhitespace })],
    result: reviewData,
  }),
  read({
    channel: 'git-review:get:v2',
    params: [object({ sessionId, ignoreWhitespace, repoPath })],
    result: reviewData,
  }),
  read({
    channel: 'git-review:image-preview',
    params: [previewParams],
    result: imagePreview,
  }),
  read({
    channel: 'git-review:image-preview:v2',
    params: [previewParamsV2],
    result: imagePreview,
  }),
  read({
    channel: 'git-review:markdown-preview',
    params: [previewParams],
    result: markdownPreview,
  }),
  read({
    channel: 'git-review:markdown-preview:v2',
    params: [previewParamsV2],
    result: markdownPreview,
  }),
  read({
    channel: 'git-review:open-target',
    params: [object({ sessionId, path: gitText })],
    result: object({ targetReal: text }),
  }),
  read({
    channel: 'git-review:open-target:v2',
    params: [object({ sessionId, path: gitText, repoPath })],
    result: object({ targetReal: text }),
  }),
  read({
    channel: 'git-review:repos',
    params: [object({ sessionId })],
    result: reviewRepos,
  }),
  read({
    channel: 'git-review:summary',
    params: [object({ sessionId })],
    result: summary,
  }),
  read({
    channel: 'git-review:summary:v2',
    params: [object({ sessionId, repoPath })],
    result: summary,
  }),
];
