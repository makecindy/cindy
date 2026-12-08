export type ComponentGroup = 'button';

export interface ComponentRole {
  id: string;
  group: ComponentGroup;
}

export const COMPONENT_ROLES: readonly ComponentRole[] = [
] as const;

export const COMPONENT_ROLE_IDS = new Set(COMPONENT_ROLES.map((role) => role.id));

export const RUNTIME_DERIVED_BUTTON_STATE_IDS = [
  'button-primary-hover',
  'button-primary-pressed',
  'button-secondary-hover',
  'button-secondary-pressed',
  'button-cta-hover',
  'button-cta-pressed',
  'send-btn-hover-bg',
  'send-btn-pressed-bg',
  'confirm-btn-primary-hover',
  'confirm-btn-primary-pressed',
  'perm-allow-btn-hover',
  'perm-allow-btn-pressed',
  'button-danger-solid-hover',
  'button-danger-solid-pressed',
] as const;
