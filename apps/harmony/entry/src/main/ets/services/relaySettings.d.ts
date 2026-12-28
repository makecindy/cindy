export interface RelayOffer {
  ownerDeviceId: string;
  ownerDeviceName: string;
  relayId: string;
  name: string;
  baseUrl: string;
  ownerPublicKey: string;
  kind: string;
  sharedBy?: string;
}
export interface RelayPreview {
  address?: string;
  error?: string;
}
export class RelaySettings {
  invitation?: string;
  takeInvitation(): string | undefined;
  name(): string;
  address(): string;
  offers(): Promise<RelayOffer[]>;
  preview(text: string): RelayPreview;
  switchTo(text: string, offer: RelayOffer | undefined, progress: (code: string) => void): Promise<string>;
  cancel(): void;
}
