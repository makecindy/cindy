import type { ComponentType, FC, LazyExoticComponent } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { TabCloseInterceptor } from './store';

export type BuiltinTabKindId =
  | 'file-browser'
  | 'web-browser'
  | 'mail-preview'
  | 'media-preview'
  | 'retired-feature'
  | 'terminal'
  | 'review'
  | 'orca-workers'
  | 'subagents'
  | 'side-chat'
  | 'group-thread'
  | 'group-thread-list'
  | 'dm-thread'
  | 'bot-glance'
  | 'background-tasks'
  | 'resource-usage'
  | 'cindy-make'
  | 'plugin-view'
  | 'plugin-task';
export type TabKindId = BuiltinTabKindId | `ghost:${string}`;

export interface TabState<TKindState = unknown> {
  id: string;
  kind: TabKindId;
  state: TKindState;
}

export interface TabKindMenuMeta {
  kind: TabKindId;
  labelKey: string;
  descriptionKey?: string;
  labelText?: string;
  icon: LucideIcon;
  order: number;
  enabled: boolean;
  hiddenFromMenu?: boolean;
  singleton?: boolean;
  detachable?: boolean;
}

export interface TabKindHostContext {
  tabId: string;
  sessionId: string;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  patchState: (patch: unknown) => void;
  onVisibilityChange: (visible: boolean) => void;
  setCloseInterceptor: (interceptor: TabCloseInterceptor | null) => () => void;
}

export interface TabKindBodyProps<TState = unknown> {
  state: TState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}

export interface TabPillRenderProps<TState = unknown> {
  state: TState;
  sessionId: string | null;
  active: boolean;
  t: TFunction;
}

export interface TabPillIconRenderProps<TState = unknown> {
  state: TState;
  sessionId: string | null;
  active: boolean;
}

export interface TabKindPlugin<TState = unknown> {
  kind: TabKindId;
  menu: TabKindMenuMeta;
  TabPillTitle: FC<TabPillRenderProps<TState>>;
  TabPillIcon?: FC<TabPillIconRenderProps<TState>>;
  TabBody:
    | ComponentType<TabKindBodyProps<TState>>
    | LazyExoticComponent<ComponentType<TabKindBodyProps<TState>>>;
  defaultState: () => TState;
  serializeState?: (state: TState) => unknown;
  hydrateState?: (raw: unknown) => TState;
  canRename?: (state: TState) => boolean;
  onRename?: (state: TState, ctx: { tabId: string; sessionId: string }) => void;
  onBeforeClose?: (
    state: TState,
    ctx: { tabId: string; sessionId: string },
  ) => Promise<boolean | void> | boolean | void;
}
