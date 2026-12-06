import { Agent, setGlobalDispatcher } from 'undici';

/**
 * Happy Eyeballs per-address attempt timeout matching `main/index.ts`
 * (`setDefaultAutoSelectFamilyAttemptTimeout(2500)`) and `outbound-fetch.ts`.
 */
export const MAIN_UNDICI_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

/**
 * Pins npm `undici` (v8+) global dispatcher to HTTP/1.1 (`allowH2: false`).
 *
 * Undici v8 enabled HTTP/2 ALPN by default (`allowH2: true`). On Electron 42 /
 * Node 24, aborted or stalled HTTP/2 streams with request bodies during network
 * drops can trigger a native `node:http2` loop in
 * `Http2Session::SendPendingData` -> `CopyDataIntoOutgoing` ->
 * `PushOutgoingBuffer`, growing `outgoing_buffers_` to 2 GiB and crashing the
 * main process with PartitionAlloc `EXC_BREAKPOINT` / `SIGTRAP`.
 *
 * Keeping the global dispatcher HTTP/1.1-only covers every main-process caller
 * of npm `undici`'s `fetch` / `request` that does not pass a custom dispatcher
 * (e.g. `plugin-publisher/putObject.ts`, `im/host.ts`).
 */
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
