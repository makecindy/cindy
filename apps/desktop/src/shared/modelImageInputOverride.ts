import { classifyVisionCapability, type CatalogModel } from '@cindy/model-providers';
import type { ModelPriceOverrideTarget } from './modelPriceOverride';

export interface ModelImageInputTarget extends ModelPriceOverrideTarget {
  relatedTargets?: ModelPriceOverrideTarget[];
}

export interface ModelImageInputOwner {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface ModelImageInputView {
  value: boolean | null;
  mixed: boolean;
}

export interface ModelImageInputCatalogModel extends CatalogModel {
  imageInputDefault?: Pick<CatalogModel, 'supportsImageInput' | 'modalities'>;
}

export function modelImageInputDefault(model: ModelImageInputCatalogModel, canonicalId = model.id): boolean | null {
  const source = model.imageInputDefault ?? model;
  if (source.supportsImageInput !== undefined) return source.supportsImageInput;
  if (source.modalities) return source.modalities.input.includes('image');
  const capability = classifyVisionCapability(canonicalId);
  return capability === 'unknown' ? null : capability === 'vision';
}
