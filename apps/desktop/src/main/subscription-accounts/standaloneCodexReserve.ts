import { codexAccountHome, isCodexAccountProvider } from '../maker-host/codex-account-auth.desktop.js';
import { readNativeAccountUsage } from './nativeCli.js';
import { createStandaloneCodexReserve } from './standaloneCodexReserveCore.js';

export const { readStandaloneCodexReserveHold } = createStandaloneCodexReserve({
  isCodexAccountProvider,
  codexAccountHome,
  readUsage: ({ home }) => readNativeAccountUsage('openai', home),
});
