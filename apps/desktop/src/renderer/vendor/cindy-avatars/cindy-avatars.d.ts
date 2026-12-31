export type PartnerId =
  | 'cindy'
  | 'leo'
  | 'roy'
  | 'cat'
  | 'fenn'
  | 'vera'
  | 'pingo'
  | 'miles'
  | 'hoot'
  | 'sonar'
  | 'snap'
  | 'dex'
  | 'tiko'
  | 'inko'
  | 'jett'
  | 'ticky'
  | 'lux'
  | 'bubu'
  | 'cactus'
  | 'tome'
  | 'mochi'
  | 'clicky'
  | 'mailo'
  | 'pipo'
  | 'chai'
  | 'spinny';



export type AvatarState = 'idle' | 'thinking' | 'coding' | 'done' | 'oops';

export type AgentLifecycleEvent =
  | 'idle'
  | 'reset'
  | 'aborted'
  | 'stopped'
  | 'waiting'
  | 'user_sent'
  | 'thinking'
  | 'reasoning'
  | 'planning'
  | 'coding'
  | 'tool_call'
  | 'tool_running'
  | 'streaming'
  | 'executing'
  | 'done'
  | 'completed'
  | 'success'
  | 'oops'
  | 'error'
  | 'failed'
  | 'timeout';

export interface StateMetaItem {
  label: string;
  short: string;
  en: string;
  dot: string;
}

export interface PartnerMeta {
  id: PartnerId;
  no: string;
  /** Exact 0-based index matching Cindy desktop client built-in avatars (0..25). */
  clientAvatarIndex: number;
  name: string;
  sub: string;
  copy: Record<AvatarState, string>;
  bubble: Record<AvatarState, string>;
}

export interface PartnerEngine extends PartnerMeta {
  refUri: string;
  createSVG(uid: string): string;
  initPuppetState(): Record<string, number>;
  bindRig(host: Element): Record<string, Element | null>;
  updatePuppet(
    inst: {
      id: PartnerId;
      state: AvatarState;
      poke: number;
      mouseX: number;
      mouseY: number;
      rigs: Array<Record<string, Element | null>>;
      anim: Record<string, number>;
    },
    t: number,
    dt: number
  ): void;
}

export interface HubOptions {
  parallax?: boolean;
  pauseWhenHidden?: boolean;
  frameScheduler?: {
    requestAt(callback: FrameRequestCallback, due: number): number;
    cancel(id: number): void;
  };
  pauseIdleWhenUnfocused?: boolean;
  fps?: number;
  idleFps?: number;
  defaultState?: AvatarState;
}

export interface SetStateOptions {
  settleMs?: number;
  poke?: boolean;
}

export interface MountOptions {
  mode?: 'live' | 'calm';
  size?: number | string;
  pokeOnClick?: boolean;
  state?: AvatarState;
  hub?: CindyAvatarHub;
}

export interface MountedAvatarHandle {
  readonly partnerId: PartnerId;
  setPartner(nextPartnerId: PartnerId): void;
  setState(nextState: AvatarState, opts?: SetStateOptions): void;
  dispatchEvent(event: AgentLifecycleEvent, overrides?: SetStateOptions): AvatarState;
  poke(strength?: number): void;
  unmount(): void;
}

export interface CindyAvatarHub {
  mount(hostEl: HTMLElement, partnerId: PartnerId, opts?: MountOptions): MountedAvatarHandle;
  setState(partnerId: PartnerId, nextState: AvatarState, opts?: SetStateOptions): void;
  getState(partnerId: PartnerId): AvatarState;
  dispatchEvent(partnerId: PartnerId, event: AgentLifecycleEvent, overrides?: SetStateOptions): AvatarState;
  poke(partnerId: PartnerId, strength?: number): void;
  pokeAll(strength?: number): void;
  setParallax(enabled: boolean): void;
  onStateChange(listener: (partnerId: PartnerId, state: AvatarState, meta: StateMetaItem) => void): () => void;
  destroy(): void;
}

export const AVATAR_STATES: readonly AvatarState[];
export const STATE_META: Record<AvatarState, StateMetaItem>;
export const TEMPO_SCALE: Record<AvatarState, Record<PartnerId, number>>;
export const PARTNERS: readonly PartnerEngine[];
export const PARTNER_IDS: readonly PartnerId[];
export const PARTNER_MAP: Record<PartnerId, PartnerEngine>;
export const PARTNER_BY_CLIENT_INDEX: Readonly<Record<number, PartnerId>>;
export const PARTNERS_META: readonly PartnerMeta[];

export function mapAgentEventToAvatarState(event: AgentLifecycleEvent): {
  state: AvatarState;
  settleMs: number;
};

export function createCindyAvatarHub(options?: HubOptions): CindyAvatarHub;
export function getDefaultCindyAvatarHub(): CindyAvatarHub;
export function mountCindyAvatar(
  hostEl: HTMLElement,
  partnerId: PartnerId,
  options?: MountOptions
): MountedAvatarHandle;
