import type { InstalledGhost } from '../../shared/ghost';

interface GhostDevToolsApi {
  list: () => InstalledGhost[];
  install: (lizFilePath: string) => Promise<InstalledGhost>;
  uninstall: (id: string) => Promise<string>;
  runtime: () => Promise<Record<string, string>>;
  spawn: (id: string) => Promise<string>;
  stopRun: (id: string) => Promise<string>;
  crash: (id: string) => Promise<string>;
  call: (id: string, tool: string, args?: Record<string, unknown>) => Promise<unknown>;
}

declare global {
  interface Window {
    __cindyGhosts?: GhostDevToolsApi;
  }
}

export function installGhostDevTools(): void {
  if (!import.meta.env.DEV) return;
  if (window.__cindyGhosts) return;
  window.__cindyGhosts = {
    list: () => window.electronAPI.ghosts.listSync().ghosts,
    install: async (lizFilePath: string) => {
      const inspected = await window.electronAPI.ghosts.inspect(lizFilePath);
      const result = await window.electronAPI.ghosts.install(lizFilePath, {
        expectedPackageSha256: inspected.packageSha256,
      });
      return result.ghost;
    },
    uninstall: async (id: string) => {
      await window.electronAPI.ghosts.uninstall(id);
      return `已卸下 ${id};userData/brain/${id} 目录应已消失`;
    },
    runtime: async () => {
      const { states } = await window.electronAPI.ghosts.devRuntime('status');
      return states ?? {};
    },
    spawn: async (id: string) => {
      const { state } = await window.electronAPI.ghosts.devRuntime('spawn', id);
      return `意识 ${id} 运行时状态:${state}`;
    },
    stopRun: async (id: string) => {
      const { state } = await window.electronAPI.ghosts.devRuntime('stop', id);
      return `意识 ${id} 运行时状态:${state}`;
    },
    crash: async (id: string) => {
      await window.electronAPI.ghosts.devRuntime('crash', id);
      return `已强崩 ${id} 的沙箱进程;稍后用 runtime() 查看 crashed/fused 状态`;
    },
    call: (id: string, tool: string, args: Record<string, unknown> = {}) =>
      window.electronAPI.ghosts.devCall(id, tool, args),
  };
}
