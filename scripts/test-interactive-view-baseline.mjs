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
  ['apps/desktop', [
    'src/main/cindy-brain/__tests__/ghostPanelGuestRegistry.test.ts',
    'src/main/cindy-brain/__tests__/mobilePageService.test.ts',
    'src/main/mcp-apps/__tests__/ipcPrRefs.test.ts',
    'src/main/mcp-apps/__tests__/retentionParity.test.ts',
    'src/main/mcp-apps/__tests__/retentionV2Flag.test.ts',
    'src/main/mcp-apps/__tests__/sandboxBridge.test.ts',
    'src/main/mcp-apps/__tests__/viewStateSdk.test.ts',
    'src/main/right-sidebar-window/__tests__/controller.test.ts',
    'src/renderer/cindy-brain/__tests__/ghostPanelBody.test.tsx',
    'src/renderer/cindy-brain/__tests__/PluginUiView.test.tsx',
    'src/renderer/components/chat/__tests__/McpAppCard.test.tsx',
    'src/renderer/components/chat/__tests__/mcpAppIframeShell.test.ts',
    'src/renderer/lib/__tests__/rsbWindowTransitions.test.ts',
  ]],
  ['apps/mobile', [
    'src/__tests__/mcpAppCard.test.tsx',
    'src/__tests__/mcpAppNativeDocument.test.ts',
    'src/__tests__/pluginPage.test.ts',
    'src/__tests__/pluginPageLifecycle.test.tsx',
  ]],
  ['packages/maker-shared', ['src/__tests__/mcpAppController.test.ts']],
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
