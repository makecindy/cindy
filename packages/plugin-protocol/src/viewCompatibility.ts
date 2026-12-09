import { compareCindyVersions } from './manifest.js';
import { PLUGIN_UI_MIN_CINDY_VERSION, type GhostUiResource } from './toolUi.js';

const pageFeatures: ReadonlyArray<{
  name: string;
  firstRelease: string | null;
  declared: (page: GhostUiResource) => boolean;
}> = [
  { name: 'hostFullscreenButton', firstRelease: '0.1.140-beta', declared: page => page.hostFullscreenButton !== undefined },
  { name: 'initialHeight', firstRelease: '0.1.144-beta', declared: page => page.initialHeight !== undefined },
  { name: 'assetRoot', firstRelease: null, declared: page => page.assetRoot !== undefined },
  { name: 'browserFeatures', firstRelease: null, declared: page => !!page.browserFeatures?.length },
];

export function pluginPageVersionAdvice(pages: readonly GhostUiResource[], declaredMinimum?: string) {
  let minimum = PLUGIN_UI_MIN_CINDY_VERSION;
  const notices: string[] = [];
  for (const feature of pageFeatures) {
    if (!pages.some(feature.declared)) continue;
    if (feature.firstRelease === null) {
      notices.push(`${feature.name} 的首发版本尚未登记，请在发布前核对实际发行版本，并在页面内处理旧客户端。`);
      continue;
    }
    if (compareCindyVersions(feature.firstRelease, minimum) === 1) minimum = feature.firstRelease;
    if (declaredMinimum && compareCindyVersions(declaredMinimum, feature.firstRelease) === -1) {
      notices.push(`${feature.name} 从 ${feature.firstRelease} 起可用。已保留作者填写的 ${declaredMinimum}，请确认旧版本上的降级表现。`);
    }
  }
  return { minimum, notices };
}
