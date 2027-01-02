import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { marketOperation, runMarketOperation, type MarketAuthority, type MarketScope } from '../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import { readOnlyMarketSources } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { createLocalMarketSharing, marketPackageReads, prepareMarketShare, readMarketSharePreview, type LocalMarketSharePorts,
  type MarketSharePorts } from '../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import type { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type OwnerMarket = Pick<PluginMarketService, 'snapshot' | 'query' | 'recommendations' | 'lookup' | 'detail' | 'groupPreviews' |
  'consumeRemovalNotice' | 'reviewTarget' | 'reviews' | 'reviewsV3' | 'reviewsV4' | 'feedback' | 'writeFeedback' | 'myReview' | 'putMyReview' | 'localIcons'>;

export function assembleMarketSharing(runtime: {
  current(): MarketScope & { holdGeneration: number; revision: string };
  profile: string;
  ownerMarketDirectory(): string;
  ownerMarket: OwnerMarket;
  share: MarketSharePorts;
  local: LocalMarketSharePorts;
}) {
  const local = createLocalMarketSharing(runtime.local);
  const view = runtime.ownerMarket;
  return function bind(document: { id: string; caller: number; assertCurrent(): void }, lease: DomainAdmissionLease,
    refresh?: MarketAuthority['refresh']) {
    const admission = captureDomainAdmission(runtime.profile, lease);
    const authority: MarketAuthority = {
      scope: () => ({ ...runtime.current(), document: document.id }),
      assertCurrent() { admission(); document.assertCurrent(); }, refresh,
    };
    function bindCommand<Args extends unknown[], R>(fn: (...args: Args) => R) {
      return (...args: Args) => runMarketOperation(authority, () => fn(...args));
    }
    return {
      'plugin-market:snapshot': bindCommand(() => view.snapshot({ discoveryOnly: true })),
      'plugin-market:query': bindCommand(view.query.bind(view)),
      'plugin-market:recommendations': bindCommand((ids?: unknown) => view.recommendations(ids, 'public')),
      'plugin-market:organization-previews': bindCommand((ids: string[]) => view.groupPreviews(ids)),
      'plugin-market:public-previews': bindCommand((ids: string[]) => view.groupPreviews(ids, 'public')),
      'plugin-market:lookup': bindCommand(view.lookup.bind(view)),
      'plugin-market:detail': bindCommand(view.detail.bind(view)),
      'plugin-market:consume-removal-notice': bindCommand(view.consumeRemovalNotice.bind(view)),
      'plugin-market:feedback': bindCommand(view.feedback.bind(view)),
      'plugin-market:feedback-write': bindCommand(view.writeFeedback.bind(view)),
      'plugin-market:review-target': bindCommand(view.reviewTarget.bind(view)),
      'plugin-market:reviews': bindCommand(view.reviews.bind(view)),
      'plugin-market:reviews:v2': bindCommand(view.reviews.bind(view)),
      'plugin-market:reviews:v3': bindCommand(view.reviewsV3.bind(view)),
      'plugin-market:reviews:v4': bindCommand(view.reviewsV4.bind(view)),
      'plugin-market:my-review': bindCommand(view.myReview.bind(view)),
      'plugin-market:put-my-review': bindCommand(view.putMyReview.bind(view)),
      'plugin-market:prepare-share': bindCommand((id: unknown, options?: unknown) => prepareMarketShare(runtime.share, id, options)),
      'plugin-market:public-share-preview': bindCommand((url: string) => readMarketSharePreview(runtime.share, url)),
      'plugin-market:local-share-detail': bindCommand(local.readLocalPluginShare),
      'plugin-market:prepare-local-share': bindCommand(local.prepareLocalPluginShare.bind(null, document.caller)),
      'plugin-market:release-local-share': bindCommand(local.releaseLocalPluginShare.bind(null, document.caller)),
      'plugin-market:list-sources': bindCommand(() => {
        const check = marketOperation()!.check;
        return readOnlyMarketSources(runtime.ownerMarketDirectory(), check, root => marketPackageReads(root, check)).listSources();
      }),
      'plugin-market:local-icons': bindCommand((icons: Parameters<OwnerMarket['localIcons']>[0]) => {
        if (icons.length > 8) throwIpcError('INVALID_PARAMS', 'Too many local Plugin icons');
        return view.localIcons(icons);
      }),
    };
  };
}
