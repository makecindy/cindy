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
