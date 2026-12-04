import type { ObservationUnit, PerformanceCapabilityId, PerformanceObservation } from '../performanceObservation.js';

export interface CatalogField {
  type: 'string' | 'number' | 'boolean';
  nullable: boolean;
  required: boolean;
  privacy: 'public' | 'enum' | 'hashed' | 'count';
  values?: readonly (string | number | boolean)[];
  maxLength?: number;
  missing: string;
}
export interface CatalogMeasurement {
  type: 'number';
  unit: ObservationUnit;
  nullable: boolean;
  required: boolean;
  missing: string;
  aliases?: readonly string[];
}
export interface PerformancePointDefinition {
  schemaVersion: 1;
  id: string;
  /** Finite exact names. Families expand only a finite Cartesian product. */
  names?: readonly string[];
  family?: { template: string; values: Readonly<Record<string, readonly string[]>> };
  capability: PerformanceCapabilityId;
  module: string;
  description: string;
  platforms: readonly string[];
  renderer: boolean;
  /** Integrity/lifecycle records cannot be individually disabled while globally enabled. */
  essential: boolean;
  measurements: Readonly<Record<string, CatalogMeasurement>>;
  attributes: Readonly<Record<string, CatalogField>>;
  attributeGroups?: readonly string[];
  producers: readonly { file: string; symbol: string; mode: 'literal' | 'bounded-family' | 'native-boundary' | 'adapter'; rationale?: string }[];
  validation: readonly string[];
  lifecycle: { introduced: string; deprecated?: string; removed?: string };
}
export interface CollectionOverrides {
  enabled?: boolean;
  capabilities?: Partial<Record<PerformanceCapabilityId, boolean>>;
  modules?: Record<string, boolean>;
}
export interface EffectiveCollectionPolicy {
  schemaVersion: 'collection-policy-v1';
  enabled: boolean;
  absoluteOff: boolean;
  capabilities: Readonly<Partial<Record<PerformanceCapabilityId, boolean>>>;
  modules: Readonly<Record<string, boolean>>;
  invalidOverrides: number;
}
export type CollectionDiagnosticReason = 'disabled' | 'unknown-point' | 'retired-point' | 'invalid-event' | 'sink-error' | 'factory-error' | 'clock-error' | 'policy-error';
export type CollectionEmissionResult = 'emitted' | 'disabled' | 'invalid' | 'failed';
export interface CollectionTicket {
  readonly enabled: boolean;
  readonly policy: EffectiveCollectionPolicy;
  emit(event: () => PerformanceObservation): CollectionEmissionResult;
}
