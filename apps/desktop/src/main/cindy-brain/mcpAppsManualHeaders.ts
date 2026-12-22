import { createHash } from 'node:crypto';

import { getPluginToolUi, pluginHasToolUi, pluginToolVisible } from '@cindy/plugin-protocol';

import { assertPluginPageManualVersion, pluginPageManualCdnPath } from '../../shared/pluginPageManual.mjs';
import type { InstalledGhost } from '../../shared/ghost.js';

export const MCP_APPS_MANUAL_HEADER = 'Cindy-MCP-Apps-Manual';
export const MCP_APPS_MANUAL_SHA256_HEADER = 'Cindy-MCP-Apps-Manual-Sha256';

export interface McpAppsManualRef {
  url: string;
  sha256: string;
}

export function pluginDeclaresMcpAppsUi(manifest: InstalledGhost['manifest']): boolean {
  return pluginHasToolUi(manifest);
}

export function toolOpensMcpAppsPage(manifest: InstalledGhost['manifest'], tool: string | undefined): boolean {
  if (!tool || !getPluginToolUi(manifest)?.tools[tool]) return false;
  return pluginToolVisible(manifest, tool, 'model');
}

export function applyMcpAppsManualHeaders(headers: Record<string, string>, manual: McpAppsManualRef | null): void {
  const names = new Set([MCP_APPS_MANUAL_HEADER.toLowerCase(), MCP_APPS_MANUAL_SHA256_HEADER.toLowerCase()]);
  for (const name of Object.keys(headers)) {
    if (names.has(name.toLowerCase())) delete headers[name];
  }
  if (!manual) return;
  headers[MCP_APPS_MANUAL_HEADER] = manual.url;
  headers[MCP_APPS_MANUAL_SHA256_HEADER] = manual.sha256;
}

export function createMcpAppsManualResolver(deps: {
  appVersion(): string;
  readManual(): Uint8Array | null;
  cdnBaseUrl(): string;
}): () => McpAppsManualRef | null {
  let manual: { path: string; sha256: string } | null | undefined;
  return () => {
    if (manual === undefined) {
      let version: string;
      try {
        version = deps.appVersion();
        assertPluginPageManualVersion(version);
      } catch {
        manual = null;
        return null;
      }
      let bytes: Uint8Array | null;
      try {
        bytes = deps.readManual();
      } catch {
        return null;
      }
      const sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : null;
      manual = sha256 ? { path: pluginPageManualCdnPath(version, sha256), sha256 } : null;
    }
    if (!manual) return null;
    let base: string;
    try {
      base = deps.cdnBaseUrl().trim().replace(/\/+$/, '');
    } catch {
      return null;
    }
    return base ? { url: `${base}/${manual.path}`, sha256: manual.sha256 } : null;
  };
}
