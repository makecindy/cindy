import type { DataOwnerPushStamp } from './dataOwnerPush.js';

export interface PersonalizationWire {
  initialized: boolean;
  userPrompt: string;
  revision: string;
  acceptsLegacy: boolean;
}

export interface PersonalizationBridge {
  get(owner: DataOwnerPushStamp): Promise<PersonalizationWire>;
  migrate(owner: DataOwnerPushStamp, legacy: string | null): Promise<PersonalizationWire>;
  save(owner: DataOwnerPushStamp, value: string, revision: string): Promise<PersonalizationWire>;
  onChanged(listener: (owner: DataOwnerPushStamp) => void): () => void;
}
