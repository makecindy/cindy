import source from '@modelcontextprotocol/ext-apps/app-with-deps?raw';
import viewStateSource from './viewStateSdk.js?raw';
import viewStateReactSource from './viewStateSdkReact.js?raw';
import composerAttachmentSource from './composerAttachmentSdk.js?raw';

export const hostAppSdkAsset = {
  source,
  addons: {
    'cindy/view-state': { source: viewStateSource, reactSource: viewStateReactSource },
    'cindy/composer-attachment': { source: composerAttachmentSource },
  },
};
