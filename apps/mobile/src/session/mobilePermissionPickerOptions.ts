import type { MobileChoiceOption } from '@/session/agentCapabilities';

export function permissionOptionsForDisplay(
  options: readonly MobileChoiceOption[],
  activeMode: string,
): MobileChoiceOption[] {
  const result: MobileChoiceOption[] = [];
  let defaultPermissionsIndex: number | undefined;

  for (const option of options) {
    if (option.id === 'plan') continue;
    if (option.id !== 'default' && option.id !== 'ask') {
      result.push(option);
      continue;
    }

    if (defaultPermissionsIndex === undefined) {
      defaultPermissionsIndex = result.length;
      result.push(option);
      continue;
    }

    const existing = result[defaultPermissionsIndex];
    const existingIsActive = existing.id === activeMode;
    const candidateIsActive = option.id === activeMode;
    if (candidateIsActive || (!existingIsActive && existing.id === 'default' && option.id === 'ask')) {
      result[defaultPermissionsIndex] = option;
    }
  }

  return result;
}
