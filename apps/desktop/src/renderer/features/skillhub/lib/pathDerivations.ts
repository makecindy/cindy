export type SkillScope = 'global' | 'project';

function normalize(p: string): string {
  const isWindows = p.length >= 2 && p[1] === ':';
  const sep = isWindows ? '\\' : '/';
  const otherSep = isWindows ? '/' : '\\';

  let normalised = p.split(otherSep).join(sep);

  const leadingUNC = isWindows && normalised.startsWith('\\\\');
  if (leadingUNC) {
    normalised = '\\\\' + normalised.slice(2).replace(/\\{2,}/g, sep);
  } else {
    normalised = normalised.replace(new RegExp(`${sep === '\\' ? '\\\\' : '/'}+`, 'g'), sep);
  }

  const isRoot = normalised === sep || (isWindows && normalised.match(/^[A-Za-z]:\\?$/));
  if (!isRoot && normalised.endsWith(sep)) {
    normalised = normalised.slice(0, -1);
  }

  return normalised;
}

function dirname(p: string): string {
  const isWindows = p.length >= 2 && p[1] === ':';
  const sep = isWindows ? '\\' : '/';
  const idx = p.lastIndexOf(sep);
  if (idx === -1) return '.';
  if (idx === 0) return sep;
  if (isWindows && idx === 2) return p.slice(0, 3);
  return p.slice(0, idx);
}

function basename(p: string): string {
  const isWindows = p.length >= 2 && p[1] === ':';
  const sep = isWindows ? '\\' : '/';
  const idx = p.lastIndexOf(sep);
  return idx === -1 ? p : p.slice(idx + 1);
}

export function deriveScope(installPath: string): SkillScope {
  const norm = normalize(installPath);
  const isWindows = norm.length >= 2 && norm[1] === ':';
  const sep = isWindows ? '\\' : '/';

  const parts = norm.split(sep).filter(Boolean);

  const globalParents = ['.claude', '.agents', '.codex'];

  for (let i = 0; i < parts.length - 1; i++) {
    if (globalParents.includes(parts[i]) && parts[i + 1] === 'skills') {
      if (isWindows) {
        const isHomeDir = i === 3 && parts[1] !== undefined &&
          parts[1].toLowerCase() === 'users';
        return isHomeDir ? 'global' : 'project';
      } else {
        return i === 2 ? 'global' : 'project';
      }
    }
  }
  return 'project';
}

export function deriveProjectWorkingDir(installPath: string): string | null {
  if (deriveScope(installPath) === 'global') return null;
  const norm = normalize(installPath);
  return dirname(dirname(dirname(norm)));
}

export { basename };
