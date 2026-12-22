import type { ComponentType } from 'react';

import type { PanelKind } from '../../shared/layoutTree';

export interface PanelComponentProps {
  paneId: string;
}

export type CollapseMemory = 'global' | 'per-session' | 'none';

export interface PanelDefinition {
  kind: PanelKind;
  Component: ComponentType<PanelComponentProps>;
  collapseMemory: CollapseMemory;
}

const registry = new Map<string, PanelDefinition>();
const parked = new Set<string>();
let version = 0;
const subscribers = new Set<() => void>();

function bump(): void {
  version += 1;
  for (const cb of [...subscribers]) cb();
}

export function registerPanelKind(definition: PanelDefinition): void {
  if (registry.has(definition.kind) && import.meta.env.DEV) {
    // eslint-disable-next-line no-console -- dev-only HMR 重复注册提示,生产不可达
    console.warn(`[panels] duplicate registration overwrites kind: ${definition.kind}`);
  }
  registry.set(definition.kind, definition);
  bump();
}

export function unregisterPanelKind(kind: PanelKind): void {
  const wasParked = parked.delete(kind);
  if (registry.delete(kind) || wasParked) bump();
}

export function setPanelKindParked(kind: PanelKind, isParked: boolean): void {
  if (isParked === parked.has(kind)) return;
  if (isParked) parked.add(kind);
  else parked.delete(kind);
  bump();
}

export function isPanelKindParked(kind: PanelKind): boolean {
  return parked.has(kind) && registry.has(kind);
}

export function subscribePanelRegistry(cb: () => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}

export function getPanelRegistryVersion(): number {
  return version;
}

export function getPanelKind(kind: PanelKind): PanelDefinition | null {
  return registry.get(kind) ?? null;
}

export function hasPanelKind(kind: PanelKind): boolean {
  return registry.has(kind);
}

export function listPanelKinds(): string[] {
  return [...registry.keys()];
}

export function __resetPanelRegistryForTest(): void {
  registry.clear();
  parked.clear();
  subscribers.clear();
  version = 0;
}
