import { describe, expect, it } from "vitest";

import {
  REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS,
  isReviewSensitiveCredentialPath,
  isReviewSensitiveCredentialPathWithinAnyRoot,
  isReviewSensitiveCredentialPathWithinRoot,
  isReviewSensitiveCredentialRoot,
  isReviewSensitiveCredentialSelector,
  isSensitiveCredentialPath,
} from "./sensitive-credential-paths.js";

describe("credential path policy", () => {
  it("treats dotenv files as credentials without matching similar text", () => {
    for (const dotenvPath of [
      ".env",
      ".env.local",
      "/repo/.env",
      "/repo/.env.production.local",
      "C:\\repo\\.ENV.test",
    ]) {
      expect(isSensitiveCredentialPath(dotenvPath)).toBe(true);
      expect(isReviewSensitiveCredentialPath(dotenvPath)).toBe(true);
    }

    for (const ordinary of [
      "/repo/.environment",
      "/repo/.envrc",
      "/repo/env.local",
      "jq .env data.json",
    ]) {
      expect(isSensitiveCredentialPath(ordinary)).toBe(false);
      expect(isReviewSensitiveCredentialPath(ordinary)).toBe(false);
    }
  });

  it("retains the shared credential path protections", () => {
    expect(isReviewSensitiveCredentialPath("/Users/me/.ssh/id_ed25519")).toBe(
      true,
    );
    expect(isReviewSensitiveCredentialPath("/repo/.git/config")).toBe(true);
    expect(isReviewSensitiveCredentialPath("/repo/.gitignore")).toBe(false);
    expect(isReviewSensitiveCredentialPath("/repo/src/environment.ts")).toBe(
      false,
    );
  });

  it("keeps generated dependency trees outside the Review read scope", () => {
    expect(
      isReviewSensitiveCredentialPath("/repo/node_modules/pkg/index.js"),
    ).toBe(true);
    expect(
      isReviewSensitiveCredentialPath("/repo/packages/app/node_modules"),
    ).toBe(true);
    expect(
      isReviewSensitiveCredentialPath("/repo/src/node_modules-helper.ts"),
    ).toBe(false);
  });

  it("keeps managed harness binaries and local build caches outside Review", () => {
    for (const denied of [
      "/repo/apps/claude-code-bin/darwin-arm64/claude",
      "/repo/apps/codex-bin/win32-x64/codex.exe",
      "/repo/apps/pi-bin/linux-x64/pi",
      "/repo/apps/ripgrep-bin/darwin-arm64/rg",
      "/repo/tools/pi/updates/0.83.0/darwin-arm64/pi",
      "/repo/apps/desktop/.vite/build/main.js",
    ]) {
      expect(isReviewSensitiveCredentialPath(denied)).toBe(true);
    }
    expect(
      isReviewSensitiveCredentialPath("/repo/src/codex-binary-format.ts"),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPath("/repo/packages/codex-bin/source.ts"),
    ).toBe(false);
  });

  it("recognizes credentials hidden behind file selector syntax", () => {
    for (const selector of [
      "**/*.pem",
      "**/.env*",
      "{src/**,**/.ssh/**}",
      "**/{safe.ts,.env.local}",
    ]) {
      expect(isReviewSensitiveCredentialSelector(selector)).toBe(true);
    }
    expect(
      isReviewSensitiveCredentialSelector("{src,test}/**/*.{ts,tsx}"),
    ).toBe(false);
  });

  it("protects plugin-engine isolated account dirs and Antigravity credential stores without blocking repo source paths", () => {
    for (const sensitive of [
      "/Users/me/Library/Application Support/CindyGlobal/owners/abae59844621cadf5062/plugin-engine-accounts",
      "/Users/me/Library/Application Support/CindyGlobal/owners/abae59844621cadf5062/plugin-engine-accounts/_root__cindy-antigravity-acp/agy/cindy-abae59844621-ef086271-bfe8-4fb6-a5c3-235fe8839270/.gemini/antigravity-cli/antigravity-oauth-token",
      "C:\\Users\\me\\AppData\\Roaming\\Cindy\\owners\\owner1\\plugin-engine-accounts\\_root__agy\\agy\\cindy-0123456789ab-11111111-1111-4111-8111-111111111111",
      "/tmp/moved/plugin-engine-accounts/_root__agy/agy/cindy-0123456789ab-11111111-1111-4111-8111-111111111111/state",
      "/Users/me/.gemini/antigravity-cli/antigravity-oauth-token",
      "~/.gemini/antigravity-cli/jetski_state.pbtxt",
      "/tmp/copied/antigravity-oauth-token",
      "/Users/me/.claude-cindy-0123456789ab-11111111-1111-4111-8111-111111111111/.credentials.json",
      "/Users/me/.codex-cindy-0123456789ab-11111111-1111-4111-8111-111111111111/auth.json",
      "/Users/me/Library/Application Support/Cindy/owners/owner1/model-request-retention-key.v1.json",
      "C:\\Users\\me\\AppData\\Roaming\\Cindy\\owners\\owner1\\model-request-retention-key.v1.json",
      "/Users/me/Library/Application Support/Cindy/owners/owner1/model-request-retention-key.v1.json.lock",
      "/Users/me/Library/Application Support/Cindy/owners/owner1/model-request-retention-key.v1.json.123e4567-e89b-42d3-a456-4266141740aa.tmp",
    ]) {
      expect(isSensitiveCredentialPath(sensitive), sensitive).toBe(true);
      expect(isReviewSensitiveCredentialPath(sensitive), sensitive).toBe(true);
    }

    for (const ordinary of [
      "/repo/apps/desktop/src/main/plugin-engine-accounts/paths.ts",
      "/repo/apps/desktop/src/main/plugin-engine-accounts/__tests__/runtime.test.ts",
      "/repo/apps/desktop/src/main/maker-ipc/retentionTokenSecretCore.ts",
      "/repo/.gemini/settings.json",
    ]) {
      expect(isSensitiveCredentialPath(ordinary), ordinary).toBe(false);
      expect(isReviewSensitiveCredentialPath(ordinary), ordinary).toBe(false);
    }
  });

  it("keeps directory search denies aligned for common credential files", () => {
    expect(REVIEW_SENSITIVE_CREDENTIAL_GLOB_PATTERNS).toEqual(
      expect.arrayContaining([
        "**/.env.*",
        "**/.git/**",
        "**/node_modules/**",
        "**/apps/codex-bin/**",
        "**/tools/pi/updates/**",
        "**/.vite/**",
        "**/.claude-cindy-*/**",
        "**/.codex-cindy-*/**",
        "**/.gemini/antigravity-cli/**",
        "**/antigravity-oauth-token",
        "**/owners/*/plugin-engine-accounts",
        "**/owners/*/plugin-engine-accounts/**",
        "**/plugin-engine-accounts/*/*/cindy-*",
        "**/plugin-engine-accounts/*/*/cindy-*/**",
        "**/credentials.json",
        "**/auth.json",
        "**/*.pem",
        "**/id_ed25519",
      ]),
    );
  });

  it("recognizes Claude and Codex worktree roots while rejecting credential roots and containers", () => {
    for (const allowed of [
      "/repo/.claude/worktrees/topic",
      "/repo/.claude/worktrees/topic/packages/app",
      "/home/alice/.codex/worktrees/ab12/repo",
      "C:\\repo\\.claude\\worktrees\\topic",
      "C:\\Users\\alice\\.codex\\worktrees\\ab12\\repo",
      "\\\\server\\share\\repo\\.claude\\worktrees\\topic",
    ]) {
      expect(isReviewSensitiveCredentialRoot(allowed), allowed).toBe(false);
    }

    for (const denied of [
      "/home/alice/.claude",
      "/home/alice/.codex",
      "/home/alice/.ssh",
      "/home/alice/.aws",
      "/home/alice/.docker",
      "/home/alice/.claude/worktrees",
      "/home/alice/.codex/worktrees",
      "/home/alice/.claude/worktrees/",
      "/home/alice/.claude/settings.json",
      "/home/alice/.codex/auth.json",
      "/home/alice/.ssh/worktrees/topic",
      "/home/alice/.ssh/.claude/worktrees/topic",
      "/repo/.claude/worktrees/.env",
      "/repo/.claude/worktrees/topic/.claude",
      "/repo/.claude/worktrees/topic/.claude/settings.json",
      "/repo/.claude/worktrees/topic/.codex/auth.json",
      "/repo/.claude/worktrees/topic/..",
      "/repo/.claude/worktrees/topic/.",
      ".claude/worktrees/topic",
      "C:\\Users\\alice\\.claude\\worktrees",
      "C:\\Users\\alice\\.claude",
    ]) {
      expect(isReviewSensitiveCredentialRoot(denied), denied).toBe(true);
    }
  });

  it("evaluates paths relative to an allowed worktree root without weakening nested or outside denials", () => {
    const posixRoot = "/repo/.claude/worktrees/topic";
    expect(isReviewSensitiveCredentialPathWithinRoot(posixRoot, posixRoot)).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(`${posixRoot}/src/index.ts`, posixRoot),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(`${posixRoot}/src/../lib/index.ts`, posixRoot),
    ).toBe(false);

    for (const denied of [
      `${posixRoot}/.env`,
      `${posixRoot}/.env.local`,
      `${posixRoot}/.claude/settings.json`,
      `${posixRoot}/.codex/auth.json`,
      `${posixRoot}/.aws/credentials`,
      `${posixRoot}/.cargo/credentials.toml`,
      `${posixRoot}/.git/config`,
      `${posixRoot}/node_modules/pkg/index.js`,
      `${posixRoot}/.claude/../src/index.ts`,
      `${posixRoot}/.env/..`,
      `${posixRoot}/../../settings.json`,
      "/repo/.claude/worktrees/topic2/src/index.ts",
      "/home/alice/.claude/credentials.json",
      ".env",
      ".claude/settings.json",
    ]) {
      expect(isReviewSensitiveCredentialPathWithinRoot(denied, posixRoot), denied).toBe(true);
    }

    expect(
      isReviewSensitiveCredentialPathWithinRoot("/home/alice/.claude/settings.json", "/home/alice/.claude"),
    ).toBe(true);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        "/home/alice/.claude/worktrees/topic/src/index.ts",
        "/home/alice/.claude/worktrees",
      ),
    ).toBe(true);

    const winRoot = "C:\\Users\\alice\\.codex\\worktrees\\ab12\\repo";
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        "c:/Users/alice/.codex/worktrees/ab12/repo/src/index.ts",
        winRoot,
      ),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        "C:\\Users\\alice\\.codex\\worktrees\\ab12\\repo\\.env",
        winRoot,
      ),
    ).toBe(true);
    expect(
      isReviewSensitiveCredentialPathWithinAnyRoot(
        "/private/repo/.claude/worktrees/topic/src/index.ts",
        [posixRoot, "/private/repo/.claude/worktrees/topic"],
      ),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinAnyRoot(
        "/private/repo/.claude/worktrees/topic/.env",
        [posixRoot, "/private/repo/.claude/worktrees/topic"],
      ),
    ).toBe(true);
  });

  it("preserves full-path credential matches that span the review root", () => {
    for (const [root, target] of [
      ["/home/alice/.config", "/home/alice/.config/gh/hosts.yml"],
      ["/home/alice/.cargo", "/home/alice/.cargo/credentials.toml"],
      ["/home/alice/.m2", "/home/alice/.m2/settings.xml"],
      ["/home/alice/.gemini", "/home/alice/.gemini/antigravity-cli/antigravity-oauth-token"],
      ["/repo/apps", "/repo/apps/claude-code-bin/darwin-arm64/claude"],
      ["/repo/.claude/worktrees/topic/.config", "/repo/.claude/worktrees/topic/.config/gh/hosts.yml"],
      ["/repo/.claude/worktrees/topic/.cargo", "/repo/.claude/worktrees/topic/.cargo/credentials.toml"],
      ["/repo/.claude/worktrees/topic/.m2", "/repo/.claude/worktrees/topic/.m2/settings.xml"],
    ] as const) {
      expect(isReviewSensitiveCredentialPathWithinRoot(target, root), `${root} -> ${target}`).toBe(
        true,
      );
    }
  });

  it("includes UNC volume and share names in non-exempt credential checks", () => {
    const allowedUncRoot = "\\\\server\\share\\.claude\\worktrees\\topic";
    const allowedForwardUncRoot = "//server/share/.claude/worktrees/topic";
    expect(isReviewSensitiveCredentialRoot(allowedUncRoot)).toBe(false);
    expect(isReviewSensitiveCredentialRoot(allowedForwardUncRoot)).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        `${allowedUncRoot}\\src\\index.ts`,
        allowedUncRoot,
      ),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        `${allowedForwardUncRoot}/src/index.ts`,
        allowedUncRoot,
      ),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        `${allowedUncRoot}\\src\\index.ts`,
        allowedForwardUncRoot,
      ),
    ).toBe(false);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        `${allowedUncRoot}\\.env`,
        allowedUncRoot,
      ),
    ).toBe(true);
    expect(
      isReviewSensitiveCredentialPathWithinRoot(
        `${allowedForwardUncRoot}/.env`,
        allowedUncRoot,
      ),
    ).toBe(true);

    for (const deniedUncRoot of [
      "\\\\server\\.ssh\\.claude\\worktrees\\topic",
      "//server/.ssh/.claude/worktrees/topic",
      "\\\\server\\.aws\\.claude\\worktrees\\topic",
      "//server/.aws/.claude/worktrees/topic",
      "\\\\server\\.env\\repo\\.claude\\worktrees\\topic",
      "\\\\server\\.config\\gh\\.claude\\worktrees\\topic",
      "//server/.config/gh/.claude/worktrees/topic",
      "\\\\server\\.claude\\worktrees\\topic",
      "//server/.claude/worktrees/topic",
      "\\\\.ssh\\share\\.claude\\worktrees\\topic",
      "//.ssh/share/.claude/worktrees/topic",
    ]) {
      expect(isReviewSensitiveCredentialRoot(deniedUncRoot), deniedUncRoot).toBe(true);
      expect(
        isReviewSensitiveCredentialPathWithinRoot(
          `${deniedUncRoot}\\src\\index.ts`,
          deniedUncRoot,
        ),
        `${deniedUncRoot}\\src\\index.ts`,
      ).toBe(true);
    }
  });
});
