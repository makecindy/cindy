export interface ShareContent {
  title: string;
  url: string;
  imageSvg: string;
  attribution?: { displayName: string };
}

export type SharePreparation = ShareContent | { confirmationRequired: true };

export interface ShareOptions {
  includeAttribution: boolean;
}

export interface LocalPluginShareBinding {
  version: string;
  approvalToken: string;
}
