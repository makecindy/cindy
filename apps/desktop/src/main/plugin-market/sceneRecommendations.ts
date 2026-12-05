import { ghostFileOpenerMatches, normalizeGhostLinkHostname } from '@cindy/plugin-protocol';
import { BARE_HTTP_URL_RE_SOURCE, clipBareHttpAutolinkText } from '@cindy/maker-shared/url-text-boundary';

import type { TaskPluginRecommendation } from '../../shared/pluginMarket.js';

interface SubmittedSceneInput {
  text: string;
  files?: readonly { name: string }[];
  origin?: { kind: string };
  autoResume?: boolean;
  originalSyntheticTrigger?: string;
  retrySourceClientId?: string;
  directSessionRecovery?: object;
}

export interface PluginSceneSignals {
  fileNames: readonly string[];
  hostnames: readonly string[];
}

/** The direct Desktop send adapter has no queue item. Use its accepted user row. */
export function readDirectPluginSceneSubmission(value: unknown): {
  clientId: string; signals: PluginSceneSignals;
} | null {
  const options = value as {
    origin?: unknown;
    retryUserClientId?: unknown;
    directSessionRecovery?: unknown;
    persistUserMessage?: {
      clientId?: unknown; content?: unknown; autoResume?: unknown;
      origin?: unknown; sourcePlugin?: unknown; automaticReplaySourceClientId?: unknown; recoveryCheckpoint?: unknown;
    };
  } | null;
  const input = options?.persistUserMessage;
  if (!input || typeof input.clientId !== 'string' || typeof input.content !== 'string' ||
      options?.origin || options?.retryUserClientId || options?.directSessionRecovery ||
      input.autoResume || input.origin || input.sourcePlugin || input.automaticReplaySourceClientId || input.recoveryCheckpoint) return null;
  let text = input.content;
  let files: { name: string }[] = [];
  if (text.startsWith('{')) {
    try {
      const decoded = JSON.parse(text) as { text?: unknown; files?: unknown; images?: unknown } | null;
      if (typeof decoded?.text === 'string') {
        text = decoded.text;
        if (Array.isArray(decoded.files)) files = decoded.files.flatMap(file =>
          typeof file?.name === 'string' ? [{ name: file.name }] : []);
        if (Array.isArray(decoded.images)) files.push(...decoded.images.flatMap(image =>
          typeof image?.originalName === 'string' ? [{ name: image.originalName }] : []));
      }
    } catch {
      // A user's plain text may also start with a brace.
    }
  }
  const signals = readPluginSceneSignals({ text, files }, true);
  return signals ? { clientId: input.clientId, signals } : null;
}

/** Only call this with provenance established at the Main input boundary. */
export function readPluginSceneSignals(input: SubmittedSceneInput, freshManual: boolean): PluginSceneSignals | null {
  if (!freshManual || input.autoResume || input.originalSyntheticTrigger || input.retrySourceClientId ||
      input.directSessionRecovery || (input.origin && input.origin.kind !== 'desktop')) return null;

  const fileNames = Array.from(new Set((input.files ?? []).map(({ name }) => name).filter(name => {
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1;
  })));
  const hostnames = new Set<string>();
  const links = new RegExp(`(?<![A-Za-z0-9_+.-])${BARE_HTTP_URL_RE_SOURCE}`, 'gi');
  for (const match of input.text.matchAll(links)) {
    const text = clipBareHttpAutolinkText(match[0], { prefix: input.text.slice(0, match.index) });
    const host = URL.parse(text)?.hostname;
    const hostname = host ? normalizeGhostLinkHostname(host) : null;
    if (hostname) hostnames.add(hostname);
  }
  return fileNames.length || hostnames.size ? { fileNames, hostnames: Array.from(hostnames) } : null;
}

interface PluginSceneCapabilities {
  extensions: string[];
  hostnames: string[];
}

export interface InstalledScenePlugin extends PluginSceneCapabilities {
  pluginId: string | null;
  enabled: boolean;
}

export interface IndexedScenePlugin extends TaskPluginRecommendation, PluginSceneCapabilities {
  official: boolean;
  heatRank: number | null;
}

/** Pagination order is independent of recommendation priority. The loader takes no task inputs. */
export async function findPluginSceneRecommendations(
  signals: PluginSceneSignals,
  installed: readonly InstalledScenePlugin[],
  hiddenIds: ReadonlySet<string>,
  loadIndex: () => Promise<readonly IndexedScenePlugin[]>,
): Promise<TaskPluginRecommendation[]> {
  const active = installed.filter(plugin => plugin.enabled);
  const fileNames = signals.fileNames.filter(file => !active.some(plugin => ghostFileOpenerMatches(plugin, file)));
  const hostnames = signals.hostnames.filter(host => !active.some(plugin => plugin.hostnames.includes(host)));
  if (!fileNames.length && !hostnames.length) return [];

  const excluded = new Set(hiddenIds);
  for (const { pluginId } of installed) {
    if (pluginId !== null) excluded.add(pluginId);
  }
  const matches = (await loadIndex()).filter(plugin => !excluded.has(plugin.pluginId) && (
    fileNames.some(file => ghostFileOpenerMatches(plugin, file)) ||
    hostnames.some(host => plugin.hostnames.includes(host))
  ));
  matches.sort((a, b) => Number(b.official) - Number(a.official) ||
    (a.heatRank ?? Number.MAX_SAFE_INTEGER + 1) - (b.heatRank ?? Number.MAX_SAFE_INTEGER + 1) ||
    (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));

  const recommendations: TaskPluginRecommendation[] = [];
  for (const plugin of matches) {
    if (excluded.has(plugin.pluginId)) continue;
    const { pluginId, releaseId, name } = plugin;
    recommendations.push({ pluginId, releaseId, name });
    excluded.add(pluginId);
    if (recommendations.length === 3) break;
  }
  return recommendations;
}
