import { createDirectRtcRuntime, createDirectRuntimeHost } from '@cindy/device-link';
import { createAgentNetRtcHost, createDomAgentNetRtcRuntime } from '@cindy/agent-net/portable';
import type { DirectLinkHostApi } from '../shared/directLink';
import { createRtcTrafficObserver } from './rtcTraffic';

/** No UI, media capture, filesystem or credentials in this data-only process. */
export function startDirectLinkHost(api: DirectLinkHostApi) {
  const traffic = createRtcTrafficObserver(api.traffic);
  const agentNetTraffic = createRtcTrafficObserver(api.agentNetTraffic);
  const host = createDirectRuntimeHost(createDirectRtcRuntime(traffic.observe), api.event);
  const agentNetRtc = createAgentNetRtcHost(
    createDomAgentNetRtcRuntime({ observe: agentNetTraffic.observe }),
    api.agentNetRtcEvent,
  );
  const off = api.onCommand((command) => { void host.command(command); });
  const offRtc = api.onAgentNetRtcCommand((command) => { void agentNetRtc.command(command); });
  const disposeAll = () => { host.dispose(); agentNetRtc.dispose(); };
  api.onFinishTraffic(async () => {
    off();
    offRtc();
    const [dl, an] = await Promise.all([
      traffic.finish(() => host.dispose()),
      agentNetTraffic.finish(() => agentNetRtc.dispose()),
    ]);
    return { sent: dl.sent, received: dl.received, agentNet: an };
  });
  void api.register().catch(disposeAll);
  return () => { off(); offRtc(); disposeAll(); };
}
