import { vi } from 'vitest';
import { createAuxiliaryModelChainResolver } from '../../../../main/utility-model/resolveAuxiliaryModelChainCore';

type Handler = (event: unknown, request: unknown) => Promise<{ prompt: string | null; retryable?: boolean }>;
const handlers = new Map<string, Handler>();
let row: Record<string, unknown>;
let race = '';
let recent: { role: string; text: string }[];
const settings = () => ({ models: [] });
const resolver = createAuxiliaryModelChainResolver({ readAuxiliaryModelSettings: settings });
export const bridge = {
  invoke: vi.fn((request: unknown) => handlers.get('maker:predict-prompt')!({}, request)),
  routes: [] as string[],
  text: '继续检查剩下的项目',
};

function write(stage: string) {
  if (stage === race) {
    row = { ...row, updatedAt: 201 };
    race = '';
  }
}

vi.doMock('electron', () => ({ ipcMain: { handle: (key: string, fn: Handler) => handlers.set(key, fn) } }));
vi.doMock('../../../../main/localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({ from: () => ({ where: () => Object.assign([row], { limit: () => [row] }) }) }),
    },
  }),
}));
vi.doMock('../../../../main/localDb/latestMessageText', () => ({
  regenerateTitleMaterial: async () => ({ recent }),
}));
vi.doMock('../../../../main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.doMock('../../../../main/appSessionState', () => ({
  activeOwnerScopeKey: () => 'owner',
  isAppSessionBoundaryPending: () => false,
}));
vi.doMock('../../../../main/i18n.desktop', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
vi.doMock('../../../../main/maker-host/createDesktopProviderService', () => ({}));
vi.doMock('../../../../main/maker-host/auxiliary-title-one-shot', () => ({}));
vi.doMock('../../../../main/maker-host/index', () => ({ getMaker: () => ({}) }));
vi.doMock('../../../../main/maker-ipc/sessionAutoTitle', () => ({}));
vi.doMock('../../../../main/device-link/invoke-context', () => ({ isDeviceLinkInvoke: () => false }));
vi.doMock('../../../../main/security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.doMock('../../../../main/messagePersistBroadcaster.desktop', () => ({
  drainPersistQueue: async () => write('drain'),
}));
vi.doMock('../../../../main/utility-model/auxiliary-model-settings-store', () => ({
  readAuxiliaryModelSettings: settings,
}));
vi.doMock('../../../../main/utility-model/oneShotCandidates', () => ({
  requestUtilityText: async (
    _maker: unknown,
    _prompt: string,
    options: { beforeDispatch(): Promise<boolean> },
  ) => {
    const chain = resolver.getEffectiveAuxiliaryModelChain();
    bridge.routes.push(chain.source);
    write('dispatch');
    if (!(await options.beforeDispatch())) return { ok: false, reason: 'all_candidates_failed', attempts: [] };
    return { ok: true, text: bridge.text };
  },
}));

export async function setup(input: {
  source: string;
  stage: string;
  workingDir: string;
  messages: { role: string; content: string }[];
}) {
  const { registerMakerTitleIpc } = await import('../../../../main/maker-ipc/title');
  if (!handlers.size) registerMakerTitleIpc();
  bridge.routes.length = 0;
  bridge.invoke.mockClear();
  race = input.stage;
  row = {
    source: input.source,
    workingDir: input.workingDir,
    agentKind: 'codex',
    lastTurnEndedAt: 200,
    updatedAt: 200,
    status: 'active',
    remoteHostId: null,
  };
  recent = input.messages.slice(-6).map((m) => ({ role: m.role, text: m.content }));
}
