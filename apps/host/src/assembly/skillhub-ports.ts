import type { FamilyPortRegistration } from './family-ports.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly canPublishSkillhub?: () => boolean; }
  interface HostFamilyPorts { readonly canPublishSkillhub: () => boolean; }
}

export const canPublishSkillhubPorts = {
  family: 'skillhub',
  ports: { canPublishSkillhub: s => () => s.canPublishSkillhub?.() ?? false },
} satisfies FamilyPortRegistration;
