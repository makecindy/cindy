import type { MediaCapability } from '@cindy/model-providers';

interface MediaCapabilityRequirement {
  input: string[];
  output: string;
  guideDeclaredOnly?: true;
}

const MEDIA_CAPABILITY_REQUIREMENTS: Record<MediaCapability, MediaCapabilityRequirement> = {
  'image.generate': { input: ['text'], output: 'image' },
  'image.edit': { input: ['text', 'image'], output: 'image' },
  'video.generate': { input: ['text'], output: 'video' },
  'video.image_to_video': { input: ['text', 'image'], output: 'video' },
  'video.draft_to_video': { input: ['text'], output: 'video', guideDeclaredOnly: true },
  'audio.generate': { input: ['text'], output: 'audio' },
};

export function isGuideDeclaredOnlyCapability(capability: MediaCapability): boolean {
  return MEDIA_CAPABILITY_REQUIREMENTS[capability].guideDeclaredOnly === true;
}

export function supportsMediaCapability(
  modalities: { input: string[]; output: string[] } | undefined,
  capability: MediaCapability,
): boolean {
  if (!modalities) return false;
  const requirement = MEDIA_CAPABILITY_REQUIREMENTS[capability];
  const inputs = new Set(modalities.input);
  return (
    modalities.output.includes(requirement.output) &&
    requirement.input.every((input) => inputs.has(input))
  );
}
