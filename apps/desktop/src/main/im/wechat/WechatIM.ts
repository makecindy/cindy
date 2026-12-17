import '../../i18n.desktop';
import * as media from './mediaStaging';
import { WechatIM as WechatIMCore, type WechatIMDeps } from './WechatIMCore.js';

export { WECHAT_AUTH_BASE_URL, __testing, createDomesticWechatOperations, sessionIdFor, wechatPreDispatchFailureText,
  type WechatBotPhase, type WechatBotState, type WechatIMDeps } from './WechatIMCore.js';

export class WechatIM extends WechatIMCore {
  constructor(deps: WechatIMDeps) {
    super(deps, media);
  }
}
