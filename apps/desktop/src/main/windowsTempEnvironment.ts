import { randomUUID } from 'node:crypto';
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { win32 as path } from 'node:path';

export type WindowsTempProcessKind = 'user' | 'elevated' | 'service' | 'unknown';

type TempCategory = 'user-default' | 'system' | 'custom' | 'missing';
type SkipReason = 'already-configured' | 'elevated' | 'service' | 'identity-unavailable'
  | 'user-directory-unavailable' | 'electron-temp-unavailable';

function normalizePath(value: string): string {
  return path.normalize(value).replace(/\\+$/, '').toLowerCase();
}

function classifyTemp(value: string, userTemp: string | null, systemTemps: Set<string>): TempCategory {
  if (!value) return 'missing';
  const normalized = normalizePath(value);
  if (systemTemps.has(normalized)) return 'system';
  return userTemp && normalized === normalizePath(userTemp) ? 'user-default' : 'custom';
}

export function planWindowsTempCorrection(
  env: Readonly<NodeJS.ProcessEnv>,
  processKind: WindowsTempProcessKind,
  directoryWritable: boolean,
) {
  const variables = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  const read = (key: string) => (variables[key] ?? '').trim().replace(
    /%([^%]+)%/g,
    (reference, name: string) => variables[name.toUpperCase()] ?? reference,
  );
  const roots = [read('SYSTEMROOT'), read('WINDIR')].filter(Boolean);
  const systemTemps = new Set(roots.map(root => normalizePath(path.join(root, 'Temp'))));
  const localAppData = read('LOCALAPPDATA');
  const segments = normalizePath(localAppData).split('\\');
  const userTemp = path.parse(localAppData).root.length > 1 && !/%[^%]+%/.test(localAppData)
    ? path.join(localAppData, 'Temp') : null;
  const tempPath = read('TEMP');
  const temp = classifyTemp(tempPath, userTemp, systemTemps);
  const tmp = classifyTemp(read('TMP'), userTemp, systemTemps);
  const categories = { temp, tmp };
  const replaceTemp = temp === 'system' || temp === 'missing';
  const replaceTmp = tmp === 'system' || tmp === 'missing';
  const skip = (reason: SkipReason) => ({ ...categories, kind: 'skip' as const, reason });

  if (!replaceTemp && !replaceTmp) return skip('already-configured');
  if (processKind === 'elevated') return skip('elevated');
  if (processKind === 'service' || !localAppData || segments.includes('systemprofile')
    || segments.includes('serviceprofiles')) return skip('service');
  if (processKind === 'unknown') return skip('identity-unavailable');
  const customFallback = temp === 'custom' && tmp === 'missing';
  if (customFallback && !/^\s+$/.test(variables.TMP ?? '')) return skip('already-configured');
  if (customFallback && (!path.isAbsolute(tempPath) || /%[^%]+%/.test(tempPath))) {
    return skip('user-directory-unavailable');
  }
  const target = customFallback ? tempPath : userTemp;
  if (!target || !directoryWritable) return skip('user-directory-unavailable');
  return {
    ...categories, kind: 'correct', userTemp: target, replaceTemp, replaceTmp,
    reason: customFallback ? 'blank-tmp' : 'none',
  } as const;
}

function probeTempDirectory(directory: string): boolean {
  const file = path.join(directory, `cindy-temp-probe-${randomUUID()}`);
  try {
    const fd = openSync(file, 'wx');
    try {
      writeFileSync(fd, '0');
    } finally {
      try {
        closeSync(fd);
      } finally {
        unlinkSync(file);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function correctWindowsTempEnvironment(
  env: NodeJS.ProcessEnv,
  processKind: WindowsTempProcessKind,
  setElectronTemp: (directory: string) => void,
  probe: (directory: string) => boolean = probeTempDirectory,
) {
  const decision = planWindowsTempCorrection(env, processKind, true);
  const { temp, tmp } = decision;
  const summary = (reason: typeof decision.reason, corrected = false) => ({ temp, tmp, corrected, reason });

  if (decision.kind === 'skip') return summary(decision.reason);
  if (!probe(decision.userTemp)) return summary('user-directory-unavailable');
  if (decision.replaceTmp || tmp === 'user-default') {
    try {
      setElectronTemp(decision.userTemp);
    } catch {
      return summary('electron-temp-unavailable');
    }
  }
  if (decision.replaceTemp) env.TEMP = decision.userTemp;
  if (decision.replaceTmp) env.TMP = decision.userTemp;
  return summary(decision.reason, true);
}
