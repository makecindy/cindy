export function executionCapabilities(description: unknown): { projectContext?: true } {
  if (description && typeof description === 'object' && Object.hasOwn(description, 'projectContext')
    && Reflect.get(description, 'projectContext') === true) return { projectContext: true };
  return {};
}
