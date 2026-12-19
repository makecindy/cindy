import { classifyVisionCapability } from './visionCapability.js';

export interface ModelImageInputDeclaration {
  id: string;
  supportsImageInput?: boolean;
  modalities?: { input: string[]; output: string[] };
}

export function resolveModelImageInputSupport(
  model: ModelImageInputDeclaration | undefined,
  canonicalId?: string,
): boolean | undefined {
  if (!model) return undefined;
  if (model.supportsImageInput !== undefined) return model.supportsImageInput;
  if (model.modalities) return model.modalities.input.includes('image');
  const capability = classifyVisionCapability(canonicalId ?? model.id);
  if (capability === 'vision') return true;
  if (capability === 'no-vision') return false;
  return undefined;
}
