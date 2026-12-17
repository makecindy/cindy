import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const suites = [
  ['apps/desktop', [
    'src/main/cindy-brain/__tests__/GhostManager.test.ts',
    'src/main/cindy-brain/__tests__/ghostInstallReceipt.test.ts',
    'src/main/cindy-brain/__tests__/ghostInstallConsent.test.ts',
    'src/main/cindy-brain/__tests__/ghostIdleAndPollGuard.test.ts',
    'src/main/device-link/__tests__/sharedTaskMcpApps.test.ts',
    'src/main/mcp-apps/__tests__/ipc.test.ts',
    'src/main/mcp-apps/__tests__/remoteViews.test.ts',
    'src/main/mcp-apps/__tests__/viewAuthorization.test.ts',
    'src/main/mcp-apps/__tests__/viewState.test.ts',
    'src/main/mcp-integrations/__tests__/pluginAppRegistry.test.ts',
    'src/main/plugin-market/__tests__/service.test.ts',
    'src/shared/__tests__/ghostInstallConsent.test.ts',
  ]],
];

let failed = false;
for (const [workspace, files] of suites) {
  const result = spawnSync('pnpm', ['--dir', workspace, 'exec', 'vitest', 'run', '--maxWorkers=2', ...files], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) console.error(result.error);
  failed ||= result.status !== 0;
}
process.exitCode = failed ? 1 : 0;
