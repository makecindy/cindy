import { Agent, setGlobalDispatcher } from 'undici';

export const MAIN_UNDICI_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

export function configureUndiciHttp1GlobalDispatcher(): Agent {
  const dispatcher = new Agent({
    allowH2: false,
    connect: {
      autoSelectFamilyAttemptTimeout: MAIN_UNDICI_CONNECT_ATTEMPT_TIMEOUT_MS,
    },
  });
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}
