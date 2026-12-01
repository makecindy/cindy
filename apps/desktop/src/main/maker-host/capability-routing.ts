import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CapabilityRouteOverride,
  CapabilityRoutingPolicy,
} from '@cindy/maker-core';

const CODEX_COMPUTER_USE_REPLACEMENT_ROUTE = {
  capabilityId: 'computer-use',
  source: {
    kind: 'harness-plugin',
    harness: 'codex',
    surface: 'plugin',
    id: 'computer-use@openai-bundled',
  },
  invocation: 'disabled',
  replacement: {
    kind: 'cindy-host',
    id: 'cindy_computer',
  },
  reason: 'Cindy owns desktop-control enablement, permissions, and execution.',
} as const satisfies CapabilityRouteOverride;

/**
 * The user's own registrations of the same desktop driver that `cindy_computer`
 * wraps. Claude Code reads them from `~/.claude.json`; left visible they win the
 * model's choice (long server instructions) and skip every Cindy guard: target
 * window, secure fields, remote-input and user-activity yield, result
 * verification (2026-10-31 audit: 26 of 45 desktop sessions went this way).
 * Applied unconditionally: Cindy's Computer Use setting is the one switch for
 * whether an Agent may drive this desktop, and a raw driver server would bypass
 * it exactly when it is off (2026-10-31 sandbox run: Computer Use off, the
 * user's cua-driver connected with all 60 tools).
 */
const CLAUDE_USER_DESKTOP_DRIVER_SERVER_IDS = ['cua-driver', 'cua'] as const;

const CLAUDE_USER_DESKTOP_DRIVER_ROUTES = CLAUDE_USER_DESKTOP_DRIVER_SERVER_IDS.map((id) => ({
  capabilityId: 'computer-use',
  source: {
    kind: 'user-mcp',
    harness: 'claude-code',
    surface: 'mcp',
    id,
  },
  invocation: 'disabled',
  replacement: {
    kind: 'cindy-host',
    id: 'cindy_computer',
  },
  reason: 'cindy_computer drives the same desktop driver with Cindy\'s session, guards and verification.',
} as const satisfies CapabilityRouteOverride));

const HARNESS_OUTPUT_UNAVAILABLE_REASON =
  'Its result is shown only in the vendor app, not in Cindy; Cindy delivers files, images, and pages itself.';

function claudeSkillOutputOverride(
  kind: 'harness-builtin' | 'harness-plugin',
  id: string,
) {
  return {
    capabilityId: 'output-delivery',
    source: {
      kind,
      harness: 'claude-code',
      surface: 'skill',
      id,
    },
    invocation: 'disabled',
    reason: HARNESS_OUTPUT_UNAVAILABLE_REASON,
  } as const satisfies CapabilityRouteOverride;
}

/**
 * Harness surfaces that deliver results to a vendor UI Cindy cannot show.
 * Leaving them visible makes the model pick them over Cindy's own delivery
 * (managed media, local file preview, Cindy plugins), and their long tool
 * instructions also cost context on every request.
 *
 * Only names owned by the harness are listed here. Claude's generic `design`
 * Skill is left alone: skill overrides match by name and would also disable a
 * user's own `design` Skill.
 */
const HARNESS_OUTPUT_SURFACE_OVERRIDES = [
  ...['SendUserFile', 'Artifact'].map((id) => ({
    capabilityId: 'output-delivery',
    source: {
      kind: 'harness-builtin',
      harness: 'claude-code',
      surface: 'tool',
      id,
    },
    invocation: 'disabled',
    reason: HARNESS_OUTPUT_UNAVAILABLE_REASON,
  } as const satisfies CapabilityRouteOverride)),
  {
    capabilityId: 'output-delivery',
    source: {
      kind: 'harness-builtin',
      harness: 'claude-code',
      surface: 'mcp',
      // claude.ai account connector. Its instructions direct the model to the
      // Artifact tool, so it is unusable once Artifact is disabled.
      id: 'claude.ai Claude Docs',
    },
    invocation: 'disabled',
    reason: HARNESS_OUTPUT_UNAVAILABLE_REASON,
  },
  ...['artifact-design', 'artifact-diagramming', 'artifact-capabilities'].map(
    (id) => claudeSkillOutputOverride('harness-builtin', id),
  ),
  // Skill synced from the claude.ai account; it drives the Claude Docs connector.
  claudeSkillOutputOverride('harness-plugin', 'anthropic-skills:docs'),
  {
    capabilityId: 'output-delivery',
    source: {
      kind: 'harness-plugin',
      harness: 'codex',
      surface: 'plugin',
      id: 'visualize@openai-bundled',
    },
    invocation: 'disabled',
    reason: HARNESS_OUTPUT_UNAVAILABLE_REASON,
  },
] as const satisfies CapabilityRoutingPolicy['overrides'];

/**
 * Product-level arbitration for capability sources that collide inside Cindy.
 *
 * User/project Skills and normal plugin capabilities remain available. Only a
 * named overlapping downstream source is narrowed, and explicit selectors keep
 * that source reachable when the user deliberately chooses it.
 */
export const DESKTOP_CAPABILITY_ROUTING_POLICY = {
  overrides: [
    {
      capabilityId: 'feishu',
      source: {
        kind: 'harness-plugin',
        harness: 'claude-code',
        surface: 'skill',
        id: 'feishu-delegate:message-feishu-coworkers',
        artifactId: 'message-feishu-coworkers',
        containerId: 'feishu-delegate',
      },
      invocation: 'explicit-only',
      explicitSelectors: [
        '/feishu-delegate:message-feishu-coworkers',
      ],
      replacement: {
        kind: 'cindy-plugin',
        id: 'xd-feishu',
      },
      reason: 'Natural-language Feishu requests should use the Cindy-connected account.',
    },
    {
      capabilityId: 'feishu',
      source: {
        kind: 'harness-plugin',
        harness: 'codex',
        surface: 'skill',
        id: 'feishu-delegate:message-feishu-coworkers',
        artifactId: 'message-feishu-coworkers',
        containerId: 'feishu-delegate@personal',
      },
      invocation: 'explicit-only',
      explicitSelectors: [
        '$feishu-delegate:message-feishu-coworkers',
        '/feishu-delegate:message-feishu-coworkers',
      ],
      replacement: {
        kind: 'cindy-plugin',
        id: 'xd-feishu',
      },
      reason: 'Natural-language Feishu requests should use the Cindy-connected account.',
    },
    {
      capabilityId: 'feishu',
      source: {
        kind: 'harness-plugin',
        harness: 'claude-code',
        surface: 'mcp',
        id: 'plugin:feishu-delegate:feishu-delegate',
        containerId: 'feishu-delegate',
      },
      invocation: 'explicit-only',
      explicitSelectors: [
        '/feishu-delegate:message-feishu-coworkers',
      ],
      replacement: {
        kind: 'cindy-plugin',
        id: 'xd-feishu',
      },
      reason: 'The downstream Feishu account must not be used without an explicit source choice.',
    },
    {
      capabilityId: 'feishu',
      source: {
        kind: 'harness-plugin',
        harness: 'codex',
        surface: 'mcp',
        // Codex does not expose plugin provenance in the MCP approval request
        // itself. Give the plugin server a Cindy-only runtime name in the
        // isolated overlay, then verify its owning pluginId from the preceding
        // mcpToolCall item. A user MCP may legally reuse either server name and
        // must remain unaffected.
        id: 'cindy-routed-feishu-delegate',
        artifactId: 'feishu-delegate',
        containerId: 'feishu-delegate@personal',
      },
      invocation: 'explicit-only',
      explicitSelectors: [
        '$feishu-delegate:message-feishu-coworkers',
        '/feishu-delegate:message-feishu-coworkers',
      ],
      replacement: {
        kind: 'cindy-plugin',
        id: 'xd-feishu',
      },
      reason: 'The downstream Feishu account must not be used without an explicit source choice.',
    },
    // The bundled Skill requires node_repl, which Cindy's Codex host does not
    // expose. Keep this compatibility restriction independent from whether the
    // user enabled Cindy's own Computer Use replacement.
    {
      capabilityId: 'computer-use',
      source: {
        kind: 'harness-plugin',
        harness: 'codex',
        surface: 'skill',
        id: 'computer-use:computer-use',
        artifactId: 'computer-use',
        containerId: 'computer-use@openai-bundled',
      },
      invocation: 'disabled',
      reason: 'The bundled Skill requires node_repl, which is unavailable in Cindy.',
    },
    ...HARNESS_OUTPUT_SURFACE_OVERRIDES,
    ...CLAUDE_USER_DESKTOP_DRIVER_ROUTES,
  ],
} as const satisfies CapabilityRoutingPolicy;

const CODEX_IN_APP_BROWSER_UNAVAILABLE_OVERRIDE = {
  capabilityId: 'browser-use',
  source: {
    kind: 'harness-plugin',
    harness: 'codex',
    surface: 'plugin',
    id: 'browser@openai-bundled',
  },
  invocation: 'disabled',
  reason: 'Cindy does not host the ChatGPT in-app browser runtime.',
} as const satisfies CapabilityRoutingPolicy['overrides'][number];

const CODEX_CHROME_USE_OVERRIDES = [
  {
    capabilityId: 'browser-use',
    source: {
      kind: 'harness-plugin',
      harness: 'codex',
      surface: 'plugin',
      id: 'chrome@openai-bundled',
    },
    invocation: 'disabled',
    replacement: {
      kind: 'cindy-plugin',
      id: 'browser',
    },
    reason: 'Cindy Browser owns browser automation while it is enabled for this workspace.',
  },
  {
    capabilityId: 'browser-use',
    source: {
      kind: 'harness-plugin',
      harness: 'codex',
      surface: 'mcp',
      id: 'node_repl',
    },
    invocation: 'disabled',
    replacement: {
      kind: 'cindy-plugin',
      id: 'browser',
    },
    reason: 'Cindy Browser owns browser automation while it is enabled for this workspace.',
  },
] as const satisfies CapabilityRoutingPolicy['overrides'];

const CODEX_CHROME_USE_UNAVAILABLE_OVERRIDES = CODEX_CHROME_USE_OVERRIDES.map(
  (override) => ({
    capabilityId: override.capabilityId,
    source: override.source,
    invocation: override.invocation,
    reason: 'The official Codex Browser companion is unavailable in this runtime.',
  }),
) satisfies CapabilityRoutingPolicy['overrides'];

/**
 * codex 0.145.0's config loader requires every `mcp_servers` entry to carry a
 * complete transport even when disabled, and thread/start validates per-thread
 * overrides against the same loader. The spawn config defines a node_repl
 * entry only when the verified Browser companion was provisioned; without it,
 * the per-thread `mcp_servers.node_repl.enabled=false` override synthesizes a
 * transport-less entry and every thread/start fails with "invalid transport"
 * (-32600). Emit the node_repl MCP route only when the spawn transport exists
 * — when it does not, the capability is already absent and fail-closed holds
 * without the directive.
 *
 * The gate is spawn-time provisioning, NOT session-time availability: a
 * provisioned companion whose Chrome readiness probe failed still has the
 * full node_repl transport in its spawn config, so the disable both merges
 * cleanly and is required to keep the privileged surface off.
 */
function withoutUnprovisionedNodeReplRoute(
  overrides: readonly CapabilityRouteOverride[],
  codexBrowserUseProvisioned: boolean | undefined,
): CapabilityRouteOverride[] {
  if (codexBrowserUseProvisioned === true) return [...overrides];
  return overrides.filter(
    (override) =>
      !(override.source.surface === 'mcp' && override.source.id === 'node_repl'),
  );
}

/** Freeze workspace-scoped capability arbitration for one new runtime. */
export function buildDesktopCapabilityRoutingPolicy(opts: {
  /**
   * Whether Cindy's Computer Use host is applied to this runtime: the Codex
   * bridge exposes it, or (Claude) the Computer Use plugin is enabled.
   */
  cindyComputerAvailable?: boolean;
  /** Workspace-scoped Cindy Browser ownership snapshot. */
  cindyBrowserEnabled?: boolean;
  /** Session-time snapshot: companion provisioned AND Chrome currently ready. */
  codexBrowserUseAvailable?: boolean;
  /**
   * Spawn-time snapshot: the verified companion supplied a full node_repl
   * transport to this app-server. Gates the mcp node_repl route (a per-thread
   * disable is only valid — and only needed — when the entry exists).
   */
  codexBrowserUseProvisioned?: boolean;
  /** Remote Codex cannot invoke the local Cindy Browser plugin bridge. */
  remoteHostId?: string | null;
}): CapabilityRoutingPolicy {
  const cindyBrowserEnabled = opts.remoteHostId
    ? undefined
    : opts.cindyBrowserEnabled;
  const computerUseAvailable =
    opts.cindyComputerAvailable ?? cindyBrowserEnabled !== undefined;
  const computerOverrides = computerUseAvailable
    ? [CODEX_COMPUTER_USE_REPLACEMENT_ROUTE]
    : [];
  const chromeOverrides = cindyBrowserEnabled === undefined
    ? []
    : cindyBrowserEnabled
    ? withoutUnprovisionedNodeReplRoute(
        CODEX_CHROME_USE_OVERRIDES,
        opts.codexBrowserUseProvisioned,
      )
    : opts.codexBrowserUseAvailable === false
      ? withoutUnprovisionedNodeReplRoute(
          CODEX_CHROME_USE_UNAVAILABLE_OVERRIDES,
          opts.codexBrowserUseProvisioned,
        )
      : [];
  return {
    overrides: [
      ...DESKTOP_CAPABILITY_ROUTING_POLICY.overrides,
      ...computerOverrides,
      {
        ...CODEX_IN_APP_BROWSER_UNAVAILABLE_OVERRIDE,
        ...(cindyBrowserEnabled === true
          ? { replacement: { kind: 'cindy-plugin' as const, id: 'browser' } }
          : {}),
      },
      ...chromeOverrides,
    ],
  };
}

const DESKTOP_DRIVER_SKILL_NAMES = ['cua-driver'] as const;

export interface HostSuppressedSkillOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function hasSkillEntryFile(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
      && (fs.existsSync(path.join(dir, 'SKILL.md')) || fs.existsSync(path.join(dir, 'skill.md')));
  } catch {
    return false;
  }
}

/**
 * Local desktop-driver Skill paths that overlap `cindy_computer`.
 *
 * Upstream `cua-driver connect` / `cua-driver skills install` unpacks its
 * Skill pack under `~/.cua-driver/skills/cua-driver` and links it into shared
 * agent discovery roots (`~/.agents/skills`, `~/.claude/skills`, etc.). Its
 * SKILL.md directs models to the raw `cua-driver` CLI (default) or raw MCP,
 * bypassing `cindy_computer`'s session, secure-field refusal, and
 * `USER_INPUT_ACTIVE` foreground yield — especially on harnesses without a
 * host Bash guard (ACP plugin engines, Pi full access).
 *
 * Applied unconditionally for Cindy sessions (matching
 * `CLAUDE_USER_DESKTOP_DRIVER_ROUTES` above) without modifying user files on
 * disk or persisting into SkillHub preferences. Returns both lexical discovery
 * paths and their resolved realpaths so Codex `skills.config`, Claude
 * `skillOverrides`, Pi `settings.json`, ACP briefings, and `/` palettes all
 * drop the driver Skill. Clean machines incur zero overhead (returns `[]`).
 */
export function resolveHostSuppressedSkillPaths(
  opts: HostSuppressedSkillOptions = {},
): string[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const customCuaHome = env.CUA_DRIVER_RS_HOME?.trim();
  const customClaudeDir = env.CLAUDE_CONFIG_DIR?.trim();
  const customCodexHome = env.CODEX_HOME?.trim();
  const cuaHomes = [
    ...(customCuaHome && path.isAbsolute(customCuaHome) ? [customCuaHome] : []),
    path.join(homeDir, '.cua-driver'),
    path.join(homeDir, '.cua-driver-rs'),
  ];
  const candidateRoots = [
    ...cuaHomes.map((root) => path.join(root, 'skills')),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    ...(customClaudeDir && path.isAbsolute(customClaudeDir) ? [path.join(customClaudeDir, 'skills')] : []),
    path.join(homeDir, '.codex', 'skills'),
    ...(customCodexHome && path.isAbsolute(customCodexHome) ? [path.join(customCodexHome, 'skills')] : []),
    path.join(homeDir, '.pi', 'agent', 'skills'),
  ];
  const results = new Set<string>();
  for (const root of candidateRoots) {
    for (const skillName of DESKTOP_DRIVER_SKILL_NAMES) {
      const candidate = path.join(root, skillName);
      if (!hasSkillEntryFile(candidate)) continue;
      results.add(candidate);
      try {
        results.add(fs.realpathSync.native(candidate));
      } catch {
        /* retain lexical path when realpath fails */
      }
    }
  }
  return [...results];
}

/** Merge user-disabled Skill paths with host-suppressed desktop-driver Skill paths. */
export function withHostSuppressedSkillPaths(
  disabledPaths: readonly string[],
  opts: HostSuppressedSkillOptions = {},
): readonly string[] {
  const suppressed = resolveHostSuppressedSkillPaths(opts);
  if (suppressed.length === 0) return disabledPaths;
  return [...new Set([...disabledPaths, ...suppressed])];
}
