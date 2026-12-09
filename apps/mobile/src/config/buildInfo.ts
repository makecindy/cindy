export interface BuildInfoSources {
  source?: string | null;
  branch?: string | null;
  commit?: string | null;
  version?: string | null;
  buildNumber?: string | null;
  metroHost?: string | null;
}

export interface MobileBuildInfo {
  source: string | null;
  branch: string | null;
  commit: string | null;
  version: string;
  buildNumber: string | null;
  metroHost: string | null;
}

export function normalizeBuildInfo(sources: BuildInfoSources): MobileBuildInfo {
  return {
    source: cleanStr(sources.source),
    branch: cleanStr(sources.branch),
    commit: cleanStr(sources.commit),
    version: cleanStr(sources.version) ?? '0.0.0',
    buildNumber: cleanStr(sources.buildNumber),
    metroHost: cleanStr(sources.metroHost),
  };
}

export function formatMobileBuildLabel(info: MobileBuildInfo): string {
  const source = info.source ?? info.branch ?? info.commit ?? 'unknown';
  const version = info.buildNumber ? `v${info.version} (${info.buildNumber})` : `v${info.version}`;
  const metro = info.metroHost ? ` · ${info.metroHost}` : '';
  return `${source} · ${version}${metro}`;
}

function cleanStr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
