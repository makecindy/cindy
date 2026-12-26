import { loadMcpAppSdkSource } from '../../shared/mcpAppSdkSource.js';
import viewStateSource from './viewStateSdk.js?raw';
import viewStateReactSource from './viewStateSdkReact.js?raw';
import composerAttachmentSource from './composerAttachmentSdk.js?raw';

const addons = {
  'cindy/view-state': { source: viewStateSource, reactSource: viewStateReactSource },
  'cindy/composer-attachment': { source: composerAttachmentSource },
};

export async function loadHostAppSdkAsset() {
  return { source: await loadMcpAppSdkSource(), addons };
}
