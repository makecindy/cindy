import { CINDY_TEST_LOCAL, type CindyTestApi } from '../shared/cindyTest';

export function cindyTestWindowApi(
  ipc: Pick<Electron.IpcRenderer, 'invoke'>,
): Required<Pick<CindyTestApi, 'terraChoice' | 'runWindowCase'>> {
  return {
    terraChoice: () => ipc.invoke(CINDY_TEST_LOCAL, 'terraChoice'),
    runWindowCase: (id, options) => ipc.invoke(CINDY_TEST_LOCAL, 'runCase', {
      id,
      ...(options.foreground === true ? { foreground: true } : {}),
      ...(options.executionOnly === true ? { executionOnly: true } : {}),
      ...(options.terraFor !== undefined ? { terraFor: options.terraFor } : {}),
    }),
  };
}
