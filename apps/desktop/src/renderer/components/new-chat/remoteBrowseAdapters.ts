export function posixJoin(base: string, child: string): string {
  const b = base.replace(/\/+$/, '');
  return b === '' ? `/${child}` : `${b}/${child}`;
}

export function posixParent(p: string): string {
  if (p === '/' || p === '~' || p === '~/') return p;
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

export interface BrowseEntry {
  name: string;
  kind: 'dir' | 'symlink';
  childPath: string;
}

export interface BrowseListResult {
  resolvedPath: string;
  entries: BrowseEntry[];
  parent: string | null;
  drives?: { name: string; path: string; current: boolean }[];
  drivesPending?: boolean;
}

export interface RemoteBrowseAdapter {
  listDir(path: string): Promise<BrowseListResult>;
  selectProject?: RemoteBrowseAdapter['statPath'];
  statPath(path: string): Promise<{ kind: 'dir' | 'file' | 'missing'; resolvedPath: string }>;
  mkdirP(path: string): Promise<{ resolvedPath: string }>;
}

export function sshBrowseAdapter(hostId: string): RemoteBrowseAdapter {
  return {
    async listDir(path) {
      const res = await window.electronAPI.remoteSsh.listRemoteDir(hostId, path);
      return {
        resolvedPath: res.resolvedPath,
        entries: res.entries.map((e) => ({
          name: e.name,
          kind: e.kind,
          childPath: posixJoin(res.resolvedPath, e.name),
        })),
        parent: posixParent(res.resolvedPath),
      };
    },
    ...(window.electronAPI.hostClientMode === true && {
      selectProject: (path: string) => window.electronAPI.remoteSsh.statRemotePath(hostId, path, 'select-project'),
    }),
    statPath: (path) => window.electronAPI.remoteSsh.statRemotePath(hostId, path),
    mkdirP: (path) => window.electronAPI.remoteSsh.mkdirPRemote(hostId, path),
  };
}

export function deviceLinkBrowseAdapter(deviceId: string, canonicalDirectory = false): RemoteBrowseAdapter {
  const invoke = <T>(channel: string, path: string): Promise<T> =>
    window.electronAPI.deviceLink.invoke(deviceId, channel, [canonicalDirectory ? { path, canonicalDirectory } : { path }]) as Promise<T>;
  return {
    async listDir(path) {
      const res = await invoke<{
        resolvedPath: string;
        entries: { name: string; kind: 'dir' | 'symlink'; path: string }[];
        parent: string | null;
        drives?: BrowseListResult['drives'];
        drivesPending?: boolean;
      }>('fs:list-dir', path);
      return {
        resolvedPath: res.resolvedPath,
        entries: res.entries.map((e) => ({ name: e.name, kind: e.kind, childPath: e.path })),
        parent: res.parent,
        drives: res.drives,
        drivesPending: res.drivesPending,
      };
    },
    statPath: (path) =>
      invoke<{ kind: 'dir' | 'file' | 'missing'; resolvedPath: string }>('fs:stat-path', path),
    mkdirP: (path) => invoke<{ resolvedPath: string }>('fs:mkdir-p', path),
  };
}
