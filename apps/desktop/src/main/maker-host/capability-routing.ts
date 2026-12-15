import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CapabilityRouteOverride,
  CapabilityRoutingPolicy,
} from '@cindy/maker-core';
import {
  LEGACY_FEISHU_PLUGIN_ID,
  PUBLIC_FEISHU_PLUGIN_ID,
  resolveFeishuPluginId,
  type FeishuPluginId,
  type FeishuPluginState,
} from '@cindy/maker-shared/feishu-plugin';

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
      id: 'claude.ai Claude Docs',
    },
    invocation: 'disabled',
    reason: HARNESS_OUTPUT_UNAVAILABLE_REASON,
  },
  ...['artifact-design', 'artifact-diagramming', 'artifact-capabilities'].map(
    (id) => claudeSkillOutputOverride('harness-builtin', id),
  ),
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
        id: LEGACY_FEISHU_PLUGIN_ID,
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
        id: LEGACY_FEISHU_PLUGIN_ID,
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
        id: LEGACY_FEISHU_PLUGIN_ID,
      },
      reason: 'The downstream Feishu account must not be used without an explicit source choice.',
    },
    {
      capabilityId: 'feishu',
      source: {
        kind: 'harness-plugin',
        harness: 'codex',
        surface: 'mcp',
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
        id: LEGACY_FEISHU_PLUGIN_ID,
      },
      reason: 'The downstream Feishu account must not be used without an explicit source choice.',
    },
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

function withFeishuReplacement(
  policy: CapabilityRoutingPolicy,
  feishuPluginId: FeishuPluginId,
): CapabilityRoutingPolicy {
  return {
    overrides: policy.overrides.map((route) =>
      route.capabilityId === 'feishu' && route.replacement?.kind === 'cindy-plugin'
        ? { ...route, replacement: { kind: 'cindy-plugin', id: feishuPluginId } }
        : route,
    ),
  };
}

const DESKTOP_CAPABILITY_ROUTING_POLICY_BY_FEISHU_PLUGIN: Record<
  FeishuPluginId,
  CapabilityRoutingPolicy
> = {
  [PUBLIC_FEISHU_PLUGIN_ID]: withFeishuReplacement(
    DESKTOP_CAPABILITY_ROUTING_POLICY,
    PUBLIC_FEISHU_PLUGIN_ID,
  ),
  [LEGACY_FEISHU_PLUGIN_ID]: DESKTOP_CAPABILITY_ROUTING_POLICY,
};

export function desktopCapabilityRoutingPolicyFor(
  plugins: readonly FeishuPluginState[],
): CapabilityRoutingPolicy {
  return DESKTOP_CAPABILITY_ROUTING_POLICY_BY_FEISHU_PLUGIN[resolveFeishuPluginId(plugins)];
}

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

export function buildDesktopCapabilityRoutingPolicy(opts: {
  cindyComputerAvailable?: boolean;
  cindyBrowserEnabled?: boolean;
  codexBrowserUseAvailable?: boolean;
  codexBrowserUseProvisioned?: boolean;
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

export const DESKTOP_DRIVER_SKILL_NAME = 'cua-driver';

export interface HostSuppressedSkillOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

async function hasSkillEntryFile(dir: string): Promise<boolean> {
  for (const name of ['SKILL.md', 'skill.md']) {
    const entry = await fs.stat(path.join(dir, name)).catch(() => null);
    if (entry?.isFile()) return true;
  }
  return false;
}

export async function resolveHostSuppressedSkillPaths(
  opts: HostSuppressedSkillOptions = {},
): Promise<string[]> {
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
  const discovered = await Promise.all([...new Set(candidateRoots)].map(async (root) => {
    const candidate = path.join(root, DESKTOP_DRIVER_SKILL_NAME);
    if (!await hasSkillEntryFile(candidate)) return [];
    return [candidate, await fs.realpath(candidate).catch(() => candidate)];
  }));
  return [...new Set(discovered.flat())];
}

export async function withHostSuppressedSkillPaths(
  disabledPaths: readonly string[],
  opts: HostSuppressedSkillOptions = {},
): Promise<readonly string[]> {
  const suppressed = await resolveHostSuppressedSkillPaths(opts);
  if (suppressed.length === 0) return disabledPaths;
  return [...new Set([...disabledPaths, ...suppressed])];
}
