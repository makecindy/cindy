import { ENGINE_MCP_AUTH_CHANGED_CHANNEL } from '@cindy/device-link';
import {
  ENGINE_MCP_AUTH_DISMISS_CHANNEL,
  ENGINE_MCP_AUTH_LIST_CHANNEL,
  ENGINE_MCP_AUTH_LOGIN_CHANNEL,
  type EngineMcpAuthLoginStatus,
  type EngineMcpAuthNotice,
} from '@cindy/maker-shared/engine-mcp-auth';
import type { EngineMcpAuthService } from '../../../desktop/src/main/engine-mcp-auth/engineMcpAuthService.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly engineMcpAuth: EngineMcpAuthService;
  }
}

export const engineMcpAuthFamily = {
  family: 'engine-mcp-auth',
  ports: { engineMcpAuth: 'lazy' },
  resultFields: {
    [ENGINE_MCP_AUTH_DISMISS_CHANNEL]: {
      result: { dismissed: 'required' } satisfies ResultFields<{ dismissed: boolean }>,
    },
    [ENGINE_MCP_AUTH_LIST_CHANNEL]: {
      result: { notices: 'required' } satisfies ResultFields<{ notices: EngineMcpAuthNotice[] }>,
      'result.notices[]': {
        id: 'required', service: 'required', engine: 'required', reason: 'required', state: 'required',
        action: 'required', computer: 'required', overSsh: 'required', loginFailed: 'required', sessionIds: 'required',
      } satisfies ResultFields<EngineMcpAuthNotice>,
    },
    [ENGINE_MCP_AUTH_LOGIN_CHANNEL]: {
      result: { status: 'required' } satisfies ResultFields<{ status: EngineMcpAuthLoginStatus }>,
    },
  },
  bind: ctx => ({
    [ENGINE_MCP_AUTH_DISMISS_CHANNEL]: ([input]) => ctx.engineMcpAuth.handleDismiss(input),
    [ENGINE_MCP_AUTH_LIST_CHANNEL]: () => ctx.engineMcpAuth.handleList(),
    [ENGINE_MCP_AUTH_LOGIN_CHANNEL]: ([input]) => ctx.engineMcpAuth.handleLogin(input),
  }),
  nativeOwnerPushChannels: [ENGINE_MCP_AUTH_CHANGED_CHANNEL],
} satisfies HostFamilyAssembly;
