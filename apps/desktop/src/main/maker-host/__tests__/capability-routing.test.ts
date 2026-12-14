import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { findUnenforcedCapabilityRoutes, type CapabilityRoutingPolicy } from '@cindy/maker-core';

import {
  buildDesktopCapabilityRoutingPolicy,
  DESKTOP_CAPABILITY_ROUTING_POLICY,
  desktopCapabilityRoutingPolicyFor,
  resolveHostSuppressedSkillPaths,
  withHostSuppressedSkillPaths,
} from '../capability-routing.js';

function codexPluginRoutes(cindyBrowserEnabled: boolean, codexBrowserUseAvailable = true) {
  return buildDesktopCapabilityRoutingPolicy({
    cindyBrowserEnabled,
    codexBrowserUseAvailable,
  }).overrides.filter(
    (override) =>
      override.source.kind === 'harness-plugin'
      && override.source.harness === 'codex'
      && override.source.surface === 'plugin'
      && override.capabilityId !== 'output-delivery',
  );
}

describe('buildDesktopCapabilityRoutingPolicy', () => {
  it('disables both official Codex browser surfaces when Cindy Browser is enabled', () => {
    const routes = codexPluginRoutes(true);

    expect(routes.map((route) => route.source.id)).toEqual([
      'computer-use@openai-bundled',
      'browser@openai-bundled',
      'chrome@openai-bundled',
    ]);
    expect(routes.slice(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invocation: 'disabled',
          replacement: { kind: 'cindy-plugin', id: 'browser' },
        }),
      ]),
    );
  });

  it('leaves Chrome available while disabling the unsupported in-app Browser', () => {
    const routes = codexPluginRoutes(false, true);

    expect(routes.map((route) => route.source.id)).toEqual([
      'computer-use@openai-bundled',
      'browser@openai-bundled',
    ]);
  });

  it('also disables the privileged Browser MCP surface when Cindy Browser owns the capability', () => {
    const routes = buildDesktopCapabilityRoutingPolicy({
      cindyBrowserEnabled: true,
      codexBrowserUseAvailable: true,
      codexBrowserUseProvisioned: true,
    }).overrides;

    expect(routes).toContainEqual(expect.objectContaining({
      invocation: 'disabled',
      source: expect.objectContaining({ surface: 'mcp', id: 'node_repl' }),
      replacement: { kind: 'cindy-plugin', id: 'browser' },
    }));
  });

  it('keeps the node_repl disable when the provisioned companion fails its readiness probe', () => {
    const policy = buildDesktopCapabilityRoutingPolicy({
      cindyBrowserEnabled: false,
      codexBrowserUseAvailable: false,
      codexBrowserUseProvisioned: true,
    });

    const nodeReplRoute = policy.overrides.find(
      (route) => route.source.surface === 'mcp' && route.source.id === 'node_repl',
    );
    expect(nodeReplRoute).toMatchObject({ invocation: 'disabled' });
    expect(nodeReplRoute?.replacement).toBeUndefined();
  });

  it('fails closed without claiming a replacement when neither browser runtime is available', () => {
    const policy = buildDesktopCapabilityRoutingPolicy({
      cindyBrowserEnabled: false,
      codexBrowserUseAvailable: false,
      codexBrowserUseProvisioned: false,
    });
    const routes = policy.overrides.filter(
      (route) =>
        route.source.id !== 'computer-use@openai-bundled'
        && route.source.surface === 'plugin'
        && route.capabilityId !== 'output-delivery',
    );

    expect(routes.map((route) => route.source.id)).toEqual([
      'browser@openai-bundled',
      'chrome@openai-bundled',
    ]);
    expect(routes.every((route) => route.replacement === undefined)).toBe(true);
    expect(policy.overrides.some(
      (route) => route.source.surface === 'mcp' && route.source.id === 'node_repl',
    )).toBe(false);
  });

  it('drops the node_repl MCP route when Cindy Browser owns the capability but the companion was not provisioned', () => {
    const policy = buildDesktopCapabilityRoutingPolicy({
      cindyBrowserEnabled: true,
      codexBrowserUseAvailable: false,
      codexBrowserUseProvisioned: false,
    });

    expect(policy.overrides.some(
      (route) => route.source.surface === 'mcp' && route.source.id === 'node_repl',
    )).toBe(false);
    expect(policy.overrides).toContainEqual(expect.objectContaining({
      invocation: 'disabled',
      source: expect.objectContaining({ surface: 'plugin', id: 'chrome@openai-bundled' }),
    }));
  });

  it('keeps remote Chrome available without claiming the local Cindy Browser replacement', () => {
    const policy = buildDesktopCapabilityRoutingPolicy({
      cindyComputerAvailable: false,
      cindyBrowserEnabled: true,
      codexBrowserUseAvailable: true,
      remoteHostId: 'remote-browser-host',
    });
    const browserRoutes = policy.overrides.filter(
      (route) => route.capabilityId === 'browser-use',
    );

    expect(browserRoutes).toEqual([
      expect.objectContaining({
        invocation: 'disabled',
        source: expect.objectContaining({
          surface: 'plugin',
          id: 'browser@openai-bundled',
        }),
      }),
    ]);
    expect(browserRoutes[0]?.replacement).toBeUndefined();
  });
});

describe('desktop capability routing stays enforceable', () => {
  const variants = [true, false, undefined].flatMap((cindyBrowserEnabled) =>
    [true, false].flatMap((codexBrowserUseAvailable) =>
      [true, false].flatMap((codexBrowserUseProvisioned) =>
        [undefined, 'remote-1'].flatMap((remoteHostId) =>
          [true, false].map((cindyComputerAvailable) => ({
            cindyBrowserEnabled,
            codexBrowserUseAvailable,
            codexBrowserUseProvisioned,
            remoteHostId,
            cindyComputerAvailable,
          })),
        ),
      ),
    ),
  );

  it('only emits routes that a harness adapter applies', () => {
    for (const variant of variants) {
      expect(findUnenforcedCapabilityRoutes(buildDesktopCapabilityRoutingPolicy(variant)))
        .toEqual([]);
    }
  });

  it('hides vendor-UI output surfaces in every runtime', () => {
    for (const variant of variants) {
      const sources = buildDesktopCapabilityRoutingPolicy(variant).overrides
        .filter((route) => route.capabilityId === 'output-delivery')
        .map((route) => `${route.source.harness}:${route.source.surface}:${route.source.id}:${route.invocation}`);
      expect(sources).toEqual([
        'claude-code:tool:SendUserFile:disabled',
        'claude-code:tool:Artifact:disabled',
        'claude-code:mcp:claude.ai Claude Docs:disabled',
        'claude-code:skill:artifact-design:disabled',
        'claude-code:skill:artifact-diagramming:disabled',
        'claude-code:skill:artifact-capabilities:disabled',
        'claude-code:skill:anthropic-skills:docs:disabled',
        'codex:plugin:visualize@openai-bundled:disabled',
      ]);
    }
  });
});

describe('Feishu replacement in desktop capability routing', () => {
  const feishuReplacements = (plugins: Parameters<typeof desktopCapabilityRoutingPolicyFor>[0]) =>
    desktopCapabilityRoutingPolicyFor(plugins).overrides
      .filter((route) => route.capabilityId === 'feishu')
      .map((route) => route.replacement);
  const fourPluginReplacements = (id: string) => Array.from({ length: 4 }, () => ({ kind: 'cindy-plugin', id }));
  const withoutReplacements = (policy: CapabilityRoutingPolicy) =>
    policy.overrides.map((route) => ({ ...route, replacement: undefined }));

  it('keeps the existing policy when only xd-feishu is installed', () => {
    const plugins = [{ id: 'cindy-github', enabled: true }, { id: 'xd-feishu', enabled: true }];

    expect(desktopCapabilityRoutingPolicyFor(plugins)).toBe(DESKTOP_CAPABILITY_ROUTING_POLICY);
    expect(feishuReplacements(plugins)).toEqual(fourPluginReplacements('xd-feishu'));
  });

  it('points the agent at feishu when only the public plugin is installed', () => {
    expect(feishuReplacements([{ id: 'feishu', enabled: true }])).toEqual(fourPluginReplacements('feishu'));
  });

  it('prefers feishu when both plugins are installed and enabled', () => {
    expect(feishuReplacements([
      { id: 'xd-feishu', enabled: true },
      { id: 'feishu', enabled: true },
    ])).toEqual(fourPluginReplacements('feishu'));
  });

  it('follows the enabled plugin when the public one is switched off', () => {
    expect(feishuReplacements([
      { id: 'feishu', enabled: false },
      { id: 'xd-feishu', enabled: true },
    ])).toEqual(fourPluginReplacements('xd-feishu'));
  });

  it('keeps the existing policy when neither plugin is installed', () => {
    expect(desktopCapabilityRoutingPolicyFor([])).toBe(DESKTOP_CAPABILITY_ROUTING_POLICY);
    expect(desktopCapabilityRoutingPolicyFor([{ id: 'cindy-github', enabled: true }]))
      .toBe(DESKTOP_CAPABILITY_ROUTING_POLICY);
  });

  it('changes nothing but the Feishu replacement and stays enforceable', () => {
    const withPublicPlugin = desktopCapabilityRoutingPolicyFor([{ id: 'feishu', enabled: true }]);

    expect(withPublicPlugin).toBe(desktopCapabilityRoutingPolicyFor([{ id: 'feishu', enabled: true }]));
    expect(withoutReplacements(withPublicPlugin))
      .toEqual(withoutReplacements(DESKTOP_CAPABILITY_ROUTING_POLICY));
    expect(withPublicPlugin.overrides.filter((route) => route.capabilityId !== 'feishu'))
      .toEqual(DESKTOP_CAPABILITY_ROUTING_POLICY.overrides.filter((route) => route.capabilityId !== 'feishu'));
    expect(findUnenforcedCapabilityRoutes(withPublicPlugin)).toEqual([]);
  });
});

describe('host-suppressed desktop-driver Skill paths', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });
  const mkHome = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cap-routing-skills-'));
    tempDirs.push(dir);
    return dir;
  };

  it('returns empty on a clean home and leaves user-disabled paths untouched', async () => {
    const homeDir = mkHome();
    expect(await resolveHostSuppressedSkillPaths({ homeDir, env: {} })).toEqual([]);
    const userDisabled = ['/user/disabled/skill'];
    expect(await withHostSuppressedSkillPaths(userDisabled, { homeDir, env: {} })).toBe(userDisabled);
  });

  it('collects symlinked and standalone cua-driver Skills across agent roots while ignoring unrelated skills and empty dirs', async () => {
    const homeDir = mkHome();
    const cuaSkill = path.join(homeDir, '.cua-driver', 'skills', 'cua-driver');
    const agentsLink = path.join(homeDir, '.agents', 'skills', 'cua-driver');
    const claudeLink = path.join(homeDir, '.claude', 'skills', 'cua-driver');
    const codexCopy = path.join(homeDir, '.codex', 'skills', 'cua-driver');
    const customCuaHome = path.join(homeDir, 'custom-cua-home');
    const customCuaSkill = path.join(customCuaHome, 'skills', 'cua-driver');
    const unrelatedSkill = path.join(homeDir, '.agents', 'skills', 'my-skill');
    const emptyPiDir = path.join(homeDir, '.pi', 'agent', 'skills', 'cua-driver');

    fs.mkdirSync(cuaSkill, { recursive: true });
    fs.writeFileSync(path.join(cuaSkill, 'SKILL.md'), '---\nname: cua-driver\n---\n');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.mkdirSync(path.dirname(agentsLink), { recursive: true });
    fs.symlinkSync(cuaSkill, agentsLink, linkType);
    fs.mkdirSync(path.dirname(claudeLink), { recursive: true });
    fs.symlinkSync(cuaSkill, claudeLink, linkType);
    fs.mkdirSync(codexCopy, { recursive: true });
    fs.writeFileSync(path.join(codexCopy, 'skill.md'), '---\nname: cua-driver\n---\n');
    fs.mkdirSync(customCuaSkill, { recursive: true });
    fs.writeFileSync(path.join(customCuaSkill, 'SKILL.md'), '---\nname: cua-driver\n---\n');
    fs.mkdirSync(unrelatedSkill, { recursive: true });
    fs.writeFileSync(path.join(unrelatedSkill, 'SKILL.md'), '---\nname: my-skill\n---\n');
    fs.mkdirSync(emptyPiDir, { recursive: true });

    const resolved = await resolveHostSuppressedSkillPaths({
      homeDir,
      env: { CUA_DRIVER_RS_HOME: customCuaHome },
    });

    expect(resolved).toContain(cuaSkill);
    expect(resolved).toContain(fs.realpathSync.native(cuaSkill));
    expect(resolved).toContain(agentsLink);
    expect(resolved).toContain(claudeLink);
    expect(resolved).toContain(codexCopy);
    expect(resolved).toContain(customCuaSkill);
    expect(resolved).not.toContain(unrelatedSkill);
    expect(resolved).not.toContain(emptyPiDir);

    const merged = await withHostSuppressedSkillPaths(['/user/off'], {
      homeDir,
      env: { CUA_DRIVER_RS_HOME: customCuaHome },
    });
    expect(merged).toContain('/user/off');
    expect(merged).toContain(agentsLink);
  });
});
