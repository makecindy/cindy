import { allUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion.js';

export function buildClaudePathMarkers(dirNames: readonly string[]): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\claude-code\\`,
      `appdata/roaming/${dir}/claude-code/`,
      `/library/application support/${dir}/claude-code/`,
    ];
  });
}

export function buildCodexPathMarkers(dirNames: readonly string[]): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\codex\\`,
      `appdata\\roaming\\${dir}\\codex-package\\`,
      `appdata/roaming/${dir}/codex/`,
      `appdata/roaming/${dir}/codex-package/`,
      `/library/application support/${dir}/codex/`,
      `/library/application support/${dir}/codex-package/`,
    ];
  });
}

export function buildLinuxPathMarkers(
  dirNames: readonly string[],
  kind: 'claude-code' | 'codex',
): string[] {
  return dirNames.flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    const installSubdirs = kind === 'codex' ? ['codex', 'codex-package'] : [kind];
    return [
      ...installSubdirs.map((installSubdir) => `/.config/${dir}/${installSubdir}/`),
      `/.config/${dir}/agent-runtime/${kind}/`,
    ];
  });
}

const CLAUDE_MARKERS = [
  ...buildClaudePathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  ...buildLinuxPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION), 'claude-code'),
  'apps\\claude-code-bin\\',
  'apps/claude-code-bin/',
];

const CODEX_MARKERS = [
  ...buildCodexPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION)),
  ...buildLinuxPathMarkers(allUserDataDirNames(CURRENT_CINDY_REGION), 'codex'),
  'apps\\codex-bin\\',
  'apps\\codex-package-bin\\',
  'apps/codex-package-bin/',
  'apps/codex-bin/',
];

const PI_MARKERS = [
  'apps\\pi-bin\\',
  'apps/pi-bin/',
  ...allUserDataDirNames(CURRENT_CINDY_REGION).flatMap((dirName) => {
    const dir = dirName.toLowerCase();
    return [
      `appdata\\roaming\\${dir}\\pi\\`,
      `appdata/roaming/${dir}/pi/`,
      `/library/application support/${dir}/pi/`,
      `/.config/${dir}/pi/`,
    ];
  }),
];

const runtimeUserDataMarkers: { claude: string[]; codex: string[]; pi: string[] } = {
  claude: [],
  codex: [],
  pi: [],
};

export function registerUserDataMarkers(userDataPath: string): void {
  const markersFor = (kind: 'claude-code' | 'codex' | 'pi'): string[] => {
    const lower = userDataPath.toLowerCase();
    const variants = new Set([lower.replace(/\\/g, '/'), lower.replace(/\//g, '\\')]);
    const out: string[] = [];
    const installSubdirs = kind === 'codex' ? ['codex', 'codex-package'] : [kind];
    for (const v of variants) {
      const sep = v.includes('\\') ? '\\' : '/';
      for (const installSubdir of installSubdirs) {
        out.push(`${v}${sep}${installSubdir}${sep}`);
      }
      out.push(`${v}${sep}agent-runtime${sep}${kind}${sep}`);
    }
    return out;
  };
  runtimeUserDataMarkers.claude = markersFor('claude-code');
  runtimeUserDataMarkers.codex = markersFor('codex');
  runtimeUserDataMarkers.pi = markersFor('pi');
}

export function classifyAgentCommandLine(
  cmdLineLower: string,
): 'claude' | 'codex' | 'pi' | null {
  if (
    CLAUDE_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.claude.some((m) => cmdLineLower.includes(m))
  ) {
    return 'claude';
  }
  if (
    CODEX_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.codex.some((m) => cmdLineLower.includes(m))
  ) {
    return 'codex';
  }
  if (
    PI_MARKERS.some((m) => cmdLineLower.includes(m)) ||
    runtimeUserDataMarkers.pi.some((m) => cmdLineLower.includes(m))
  ) {
    return 'pi';
  }
  return null;
}
