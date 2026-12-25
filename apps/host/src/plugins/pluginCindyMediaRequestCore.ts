import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import type { PluginMediaRequestContext } from '../../../desktop/src/main/model-access/pluginMediaRequest.js';
import type { HostPluginImageCall } from './pluginCindyImageCore.js';
import { waitForMediaCatalog } from './pluginMediaCatalogWait.js';

export const HOST_CINDY_MEDIA_REQUEST_KIND = 'media_request';

const PAGE_UNAVAILABLE = '插件页面已不可用,本次没有发出媒体请求';
const NOT_WRITABLE = '本机资料正由桌面端处理或账号数据尚未就绪,本次没有发出媒体请求';

type DispatchMediaRequest = NonNullable<CindySlotDeps['dispatchMediaRequest']>;

export interface HostPluginMediaRequestPorts {
  prepare(): Promise<unknown>;
  captureWriter(): () => void;
  dispatch: DispatchMediaRequest;
}

export function createHostPluginMediaRequests(
  ports: HostPluginMediaRequestPorts,
  scope: { call(): HostPluginImageCall | undefined },
): { deps: Required<Pick<CindySlotDeps, 'dispatchMediaRequest'>> } {
  const dispatchMediaRequest: DispatchMediaRequest = async (request, context) => {
    const call = scope.call();
    if (!(call?.isLive() ?? false)) return { ok: false, errorCode: 'UNAVAILABLE', message: PAGE_UNAVAILABLE };
    if (!await waitForMediaCatalog(() => ports.prepare(), call?.prepareSignal) || call?.prepareSignal?.aborted) {
      return { ok: false, errorCode: 'UNAVAILABLE', message: PAGE_UNAVAILABLE };
    }
    let writer: () => void;
    try {
      writer = ports.captureWriter();
      writer();
    } catch {
      return { ok: false, errorCode: 'UNAVAILABLE', message: NOT_WRITABLE };
    }
    const hostContext: PluginMediaRequestContext = {
      ...context,
      isCurrent: () => {
        if (!context.isCurrent()) return false;
        try {
          writer();
          return true;
        } catch {
          return false;
        }
      },
      writeFence: writer,
    };
    return ports.dispatch(request, hostContext);
  };
  return { deps: { dispatchMediaRequest } };
}
