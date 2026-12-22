export interface IdentityKey {
  channel: string;
  botContextId: string;
  userId: string;
  scopeKey?: string;
}

export interface BindingChangeEvent<TValue> {
  identity: IdentityKey;
  value: TValue | null;
  prevValue: TValue | null;
}

export type BindingChangeListener<TValue> = (
  event: BindingChangeEvent<TValue>,
) => void;

export interface BindingStore<TValue> {
  preload(): Promise<void>;

  get(identity: IdentityKey): TValue | null;

  findByTarget(value: TValue): IdentityKey | null;

  attach(identity: IdentityKey, value: TValue): Promise<void>;

  detach(identity: IdentityKey): Promise<void>;

  onChange(listener: BindingChangeListener<TValue>): () => void;
}
