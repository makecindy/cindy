export const HOST_PACKAGE_MAIN = 'apps/host/src/main.ts';
export const HOST_PACKAGE_SHIM = 'apps/web/shim.js';
export const HOST_PACKAGE_RENDERER_CONFIG = 'apps/desktop/vite.renderer.config.ts';
export const HOST_PACKAGE_ENDPOINTS = ['config/endpoint.json', 'config/endpoint.global.json'] as const;

export const HOST_PACKAGE_NODE_WORKERS = [
  ['apps/host/src/plugins/node-worker.ts', 'node-worker.cjs'],
  ['apps/desktop/src/main/session-import/importDirectoryProcess.ts', 'session-import-probe.cjs'],
  ['apps/desktop/src/main/cindy-media/svgPreviewProcess.ts', 'svg-preview.cjs'],
  ['apps/desktop/src/main/cindy-brain/libraryDbWorker.ts', 'library-worker.mjs'],
  ['apps/host/src/agent/wave4/databaseSlimmingWorkerEntry.ts', 'db-slimming-worker.mjs'],
  ['apps/desktop/src/main/cindy-brain/ghostSnapshotWorkerProcess.ts', 'snapshot-worker.cjs'],
  ['apps/desktop/src/main/im/wechat/silkWorker.ts', 'silk-worker.mjs'],
  ['apps/desktop/src/main/bot-import/openclawCronWorker.ts', 'openclaw-cron-worker.mjs'],
  ['apps/desktop/src/main/doc-tools/docsOutputWriterUtilityProcess.ts', 'docs-output-writer.cjs'],
  ['apps/desktop/src/main/doc-tools/readSheetUtilityProcess.ts', 'read-sheet.mjs'],
  ['apps/host/src/agent/pi-subagent-runner-process.cts', 'pi-subagent-runner.cjs'],
  ['apps/host/src/agent/profile-scan-worker.ts', 'profile-scan-worker.mjs'],
] as const;

export const HOST_PACKAGE_PR_INPUTS = [
  HOST_PACKAGE_MAIN,
  HOST_PACKAGE_SHIM,
  HOST_PACKAGE_RENDERER_CONFIG,
  ...HOST_PACKAGE_ENDPOINTS,
  'apps/host/native/cindy-boot.py',
  'apps/host/native/CindyBoot.swift',
  'apps/host/native/unattended-assistant.mjs',
  'apps/host/src/unattended/cli.ts',
  'apps/host/src/unattended/desktop.ts',
  'apps/desktop/src/main/unattendedHostCore.ts',
  'apps/host/src/agent/production-cutover.ts',
  'apps/host/src/unattended/vault.ts',
  'apps/host/src/background.mjs',
  'apps/host/src/control.mjs',
  'apps/host/src/profile-path.mjs',
  'apps/host/src/runtime-layout.mjs',
  'apps/host/src/runtime-lock.ts',
  'apps/host/src/ipc-route.mjs',
  'apps/host/src/server.mjs',
  'apps/host/src/web-client-build.mjs',
  'scripts/shared/client-endpoint-build-env.mjs',
] as const;

export function isElectronPackage(specifier: string): boolean {
  return specifier === 'electron' || specifier.startsWith('electron/');
}
