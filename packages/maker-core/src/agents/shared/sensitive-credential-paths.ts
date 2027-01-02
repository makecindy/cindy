export const DOTENV_CREDENTIAL_PATH_PATTERN_SPEC = {
  source: String.raw`(?:^|[\\/])\.env(?:\.[^\\/]+)?$`,
  flags: "i",
} as const;

export const SENSITIVE_CREDENTIAL_PATH_PATTERN_SPECS = [
  {
    source: String.raw`(?:^|[\\/\s'"~])\.(?:ssh|aws|gnupg|kube|docker|azure|claude|codex)\b`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])\.(?:netrc|npmrc|pgpass|pypirc|git-credentials)\b`,
    flags: "i",
  },
  DOTENV_CREDENTIAL_PATH_PATTERN_SPEC,
  { source: String.raw`[\\/]\.cargo[\\/]credentials(?:\.toml)?\b`, flags: "i" },
  {
    source: String.raw`[\\/]\.m2[\\/]settings(?:-security)?\.xml\b`,
    flags: "i",
  },
  { source: String.raw`\bapplication_default_credentials\b`, flags: "i" },
  { source: String.raw`\bcredentials\.json\b`, flags: "i" },
  {
    source: String.raw`[\\/](?:codex|claude|gcloud|containers)[\\/]auth\.json\b`,
    flags: "i",
  },
  {
    source: String.raw`[\\/]\.config[\\/](?:gh|hub|glab|op|gcloud)\b`,
    flags: "i",
  },
  { source: String.raw`/proc/[^\s]*/environ\b`, flags: "i" },
  {
    source: String.raw`\bid_rsa\b|\bid_ed25519\b|\bid_ecdsa\b|\bid_dsa\b|\.pem\b|\.p12\b|\.pfx\b|\.key\b`,
    flags: "i",
  },
  { source: String.raw`(?:^|[\\/\s'"~])\.xdt-server\b`, flags: "i" },
  {
    source: String.raw`(?:^|[\\/\s'"~])owners[\\/][^\\/\s'"]+[\\/]plugin-engine-accounts(?:[\\/\s'"]|$)`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])plugin-engine-accounts[\\/][^\\/\s'"]+[\\/][^\\/\s'"]+[\\/]cindy-[a-f0-9]{12}-`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])pi-google-ai-ultra(?:[\\/\s'"]|$)`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])pi-agent-home[\\/]run-tmp[\\/][^\\/\s'"]+[\\/]auth\.json\b`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])\.gemini[\\/]antigravity-cli(?:[\\/\s'"]|$)`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])antigravity-oauth-token(?:[\s'"]|$)`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/\s'"~])model-request-retention-key\.v\d+\.json(?:\.[^\\/\s'"]*)?(?:[\s'"]|$)`,
    flags: "i",
  },
] as const;

export const REVIEW_SENSITIVE_CREDENTIAL_PATH_PATTERN_SPECS = [
  ...SENSITIVE_CREDENTIAL_PATH_PATTERN_SPECS,
  { source: String.raw`(?:^|[\\/])\.git(?:[\\/]|$)`, flags: "i" },
  { source: String.raw`(?:^|[\\/])node_modules(?:[\\/]|$)`, flags: "i" },
  {
    source: String.raw`(?:^|[\\/])apps[\\/](?:claude-code|codex|pi|ripgrep)-bin(?:[\\/]|$)`,
    flags: "i",
  },
  {
    source: String.raw`(?:^|[\\/])tools[\\/]pi[\\/]updates(?:[\\/]|$)`,
    flags: "i",
  },
  { source: String.raw`(?:^|[\\/])\.vite(?:[\\/]|$)`, flags: "i" },
] as const;

export const SENSITIVE_CREDENTIAL_GLOB_PATTERNS = [
  "**/.env",
  "**/.env.*",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.gnupg/**",
  "**/.kube/**",
  "**/.docker/**",
  "**/.azure/**",
  "**/.claude/**",
  "**/.claude-cindy-*/**",
  "**/.codex/**",
  "**/.codex-cindy-*/**",
  "**/.gemini/antigravity-cli",
  "**/.gemini/antigravity-cli/**",
  "**/antigravity-oauth-token",
  "**/model-request-retention-key.v*.json",
  "**/model-request-retention-key.v*.json.*",
  "**/pi-google-ai-ultra",
  "**/pi-google-ai-ultra/**",
  "**/pi-agent-home/run-tmp/*/auth.json",
  "**/owners/*/plugin-engine-accounts",
  "**/owners/*/plugin-engine-accounts/**",
  "**/plugin-engine-accounts/*/*/cindy-*",
  "**/plugin-engine-accounts/*/*/cindy-*/**",
  "**/.netrc",
  "**/.npmrc",
  "**/.pgpass",
  "**/.pypirc",
  "**/.git-credentials",
  "**/.cargo/credentials",
  "**/.cargo/credentials.toml",
  "**/.m2/settings.xml",
  "**/.m2/settings-security.xml",
  "**/application_default_credentials*",
  "**/credentials.json",
  "**/codex/auth.json",
  "**/claude/auth.json",
  "**/gcloud/auth.json",
  "**/containers/auth.json",
  "**/.config/gh/**",
  "**/.config/hub/**",
  "**/.config/glab/**",
  "**/.config/op/**",
  "**/.config/gcloud/**",
  "**/environ",
  "**/*.pem",
  "**/*.p12",
  "**/*.pfx",
  "**/*.key",
  "**/id_rsa",
  "**/id_ed25519",
  "**/id_ecdsa",
  "**/id_dsa",
  "**/.xdt-server",
  "**/.xdt-server/**",
] as const;

export const REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS = [
  ...SENSITIVE_CREDENTIAL_GLOB_PATTERNS,
  "**/auth.json",
  "**/.git",
  "**/.git/**",
  "**/node_modules",
  "**/node_modules/**",
  "**/apps/claude-code-bin/**",
  "**/apps/codex-bin/**",
  "**/apps/pi-bin/**",
  "**/apps/ripgrep-bin/**",
  "**/tools/pi/updates/**",
  "**/.vite/**",
] as const;

const DOTENV_CREDENTIAL_PATH_PATTERN = new RegExp(
  DOTENV_CREDENTIAL_PATH_PATTERN_SPEC.source,
  DOTENV_CREDENTIAL_PATH_PATTERN_SPEC.flags,
);

export function isDotenvCredentialPath(target: string): boolean {
  return (
    typeof target === "string" && DOTENV_CREDENTIAL_PATH_PATTERN.test(target)
  );
}

export const SENSITIVE_CREDENTIAL_PATH_PATTERNS: readonly RegExp[] =
  SENSITIVE_CREDENTIAL_PATH_PATTERN_SPECS.map(
    ({ source, flags }) => new RegExp(source, flags),
  );

export function isSensitiveCredentialPath(target: string): boolean {
  return (
    typeof target === "string" &&
    SENSITIVE_CREDENTIAL_PATH_PATTERNS.some((pattern) => pattern.test(target))
  );
}

const REVIEW_SENSITIVE_CREDENTIAL_PATH_PATTERNS: readonly RegExp[] =
  REVIEW_SENSITIVE_CREDENTIAL_PATH_PATTERN_SPECS.map(
    ({ source, flags }) => new RegExp(source, flags),
  );

export function isReviewSensitiveCredentialPath(target: string): boolean {
  return (
    typeof target === "string" &&
    REVIEW_SENSITIVE_CREDENTIAL_PATH_PATTERNS.some((pattern) =>
      pattern.test(target),
    )
  );
}

const REVIEW_WORKTREE_AGENT_DIRS: ReadonlySet<string> = new Set([
  ".claude",
  ".codex",
]);

interface ParsedAbsoluteReviewPath {
  readonly prefix: string;
  readonly segments: readonly string[];
  readonly ignoreCase: boolean;
}

function parseAbsoluteReviewPath(
  target: string,
): ParsedAbsoluteReviewPath | null {
  if (typeof target !== "string" || !target || target.includes("\0")) {
    return null;
  }
  let prefix = "";
  let rest = "";
  let ignoreCase = false;
  if (/^[A-Za-z]:[\\/]/.test(target)) {
    prefix = `${target.slice(0, 2).toLowerCase()}/`;
    rest = target.slice(3);
    ignoreCase = true;
  } else if (/^[\\/]{2}[^\\/]/.test(target)) {
    const parts = target.slice(2).split(/[\\/]+/).filter(Boolean);
    if (
      parts.length < 2 ||
      parts[0] === "." ||
      parts[0] === ".." ||
      parts[1] === "." ||
      parts[1] === ".."
    ) {
      return null;
    }
    return {
      prefix: `//${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}/`,
      segments: parts.slice(2),
      ignoreCase: true,
    };
  } else if (target.startsWith("/")) {
    prefix = "/";
    rest = target.slice(1);
  } else {
    return null;
  }
  return {
    prefix,
    segments: rest.split(/[\\/]+/).filter(Boolean),
    ignoreCase,
  };
}

function normalizeReviewPathSegments(
  segments: readonly string[],
): string[] | null {
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (normalized.length === 0) return null;
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return normalized;
}

function relativeSegmentsWithinReviewRoot(
  target: string,
  root: string,
): { raw: readonly string[]; normalized: readonly string[] } | null {
  const parsedTarget = parseAbsoluteReviewPath(target);
  const parsedRoot = parseAbsoluteReviewPath(root);
  if (!parsedTarget || !parsedRoot || parsedTarget.prefix !== parsedRoot.prefix) {
    return null;
  }
  const normalizedRoot = normalizeReviewPathSegments(parsedRoot.segments);
  if (!normalizedRoot || parsedTarget.segments.length < normalizedRoot.length) {
    return null;
  }
  const ignoreCase = parsedTarget.ignoreCase || parsedRoot.ignoreCase;
  for (let index = 0; index < normalizedRoot.length; index += 1) {
    const left = parsedTarget.segments[index]!;
    const right = normalizedRoot[index]!;
    if (
      ignoreCase
        ? left.toLowerCase() !== right.toLowerCase()
        : left !== right
    ) {
      return null;
    }
  }
  const raw = parsedTarget.segments.slice(normalizedRoot.length);
  const normalized = normalizeReviewPathSegments(raw);
  if (!normalized) return null;
  return { raw, normalized };
}

interface AllowedReviewWorktreeRoot {
  readonly afterContainer: readonly string[];
}

function parseAllowedReviewWorktreeRoot(
  target: string,
): AllowedReviewWorktreeRoot | null {
  const parsed = parseAbsoluteReviewPath(target);
  if (!parsed) return null;
  const { segments } = parsed;
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  const containerIndex = segments.findIndex(
    (segment, index) =>
      REVIEW_WORKTREE_AGENT_DIRS.has(segment.toLowerCase()) &&
      index + 2 < segments.length &&
      segments[index + 1]!.toLowerCase() === "worktrees",
  );
  if (containerIndex === -1) return null;
  const before = segments.slice(0, containerIndex);
  const after = segments.slice(containerIndex + 2);
  const volumePrefix = parsed.prefix.replace(/\/+$/, "") || "/";
  const ancestorPath =
    before.length > 0 ? `${parsed.prefix}${before.join("/")}` : volumePrefix;
  if (
    isReviewSensitiveCredentialPath(volumePrefix) ||
    (ancestorPath !== volumePrefix &&
      isReviewSensitiveCredentialPath(ancestorPath))
  ) {
    return null;
  }
  if (isReviewSensitiveCredentialPath(`/${after.join("/")}`)) {
    return null;
  }
  return { afterContainer: after };
}

export function isReviewSensitiveCredentialRoot(target: string): boolean {
  if (!isReviewSensitiveCredentialPath(target)) return false;
  return parseAllowedReviewWorktreeRoot(target) === null;
}

export function isReviewSensitiveCredentialPathWithinRoot(
  target: string,
  root: string | null | undefined,
): boolean {
  if (!isReviewSensitiveCredentialPath(target)) return false;
  if (!root || !isReviewSensitiveCredentialPath(root)) return true;
  const worktreeRoot = parseAllowedReviewWorktreeRoot(root);
  if (!worktreeRoot) return true;
  const relative = relativeSegmentsWithinReviewRoot(target, root);
  if (!relative) return true;
  if (relative.raw.length === 0 && relative.normalized.length === 0) {
    return false;
  }
  const rawAfterContainer = [...worktreeRoot.afterContainer, ...relative.raw];
  const normalizedAfterContainer = [
    ...worktreeRoot.afterContainer,
    ...relative.normalized,
  ];
  if (
    relative.raw.some((segment) =>
      isReviewSensitiveCredentialPath(`/${segment}`),
    ) ||
    isReviewSensitiveCredentialPath(`/${rawAfterContainer.join("/")}`)
  ) {
    return true;
  }
  return isReviewSensitiveCredentialPath(
    `/${normalizedAfterContainer.join("/")}`,
  );
}

export function isReviewSensitiveCredentialPathWithinAnyRoot(
  target: string,
  roots: readonly (string | null | undefined)[],
): boolean {
  if (!isReviewSensitiveCredentialPath(target)) return false;
  return !roots.some(
    (root) => !!root && !isReviewSensitiveCredentialPathWithinRoot(target, root),
  );
}

export function isReviewSensitiveCredentialSelector(selector: string): boolean {
  if (typeof selector !== "string") return false;
  const candidates = [selector, ...selector.split(/[{},|]/)];
  return candidates.some((candidate) => {
    if (isReviewSensitiveCredentialPath(candidate)) return true;
    const literalized = candidate.replace(/[*?[\]{}()!+@]/g, "");
    return (
      literalized !== candidate && isReviewSensitiveCredentialPath(literalized)
    );
  });
}
