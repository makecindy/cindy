import { getImOutboundBridge } from '../hook-control/imOutboundBridge.js';
import { getSlackToolBridge } from '../hook-control/slackToolBridge.js';
import { dingtalkIm, discordIm, feishuIm, telegramIm, wechatIm, wecomIm } from '../im/index.js';
import { createImOutboundAdapter } from './imOutboundAdapters.js';
import type { ImOutboundAdapter } from './imOutboundMcpServer.js';

export function createDesktopImOutboundAdapter(outboundFetch: typeof fetch): ImOutboundAdapter {
  return createImOutboundAdapter({
    personal: {
      get telegram() { return telegramIm; },
      get feishu() { return feishuIm; },
      get discord() { return discordIm; },
      get wecom() { return wecomIm; },
      get dingtalk() { return dingtalkIm; },
      get wechat() { return wechatIm; },
    },
    officialBridge: () => getImOutboundBridge(),
    slackBridge: () => getSlackToolBridge(),
    outboundFetch,
  });
}
