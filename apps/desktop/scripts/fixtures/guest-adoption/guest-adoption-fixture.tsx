import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { GuestAdoptionPrompt, type GuestAdoptionView } from '../../../src/renderer/components/auth/GuestAdoptionPrompt';
import type { User } from '../../../src/renderer/lib/authService';
import type { GuestAdoptionOffer } from '../../../src/shared/guestAdoption';

const personal: User = {
  id: 'fixture-user', name: 'Lin', avatar: null, email: null, defaultModel: 'fixture-model', defaultEffort: 'medium',
  membershipKind: 'personal', membershipRole: 'member', orgId: null, orgName: null, orgSlug: null, orgLogoUrl: null,
  passportId: 'fixture-passport',
};
const org: User = { ...personal, membershipKind: 'org', orgId: 'fixture-org', orgName: 'Example Studio', orgSlug: 'example' };

const offer: GuestAdoptionOffer = {
  counts: { tasks: 12, projects: 3, schedules: 2, memory: 4, partners: 2, customProviders: 2, nativeSubscriptions: 1 },
};

const views: Record<string, GuestAdoptionView> = {
  default: { kind: 'choose', offer },
  org: { kind: 'choose', offer },
  adopting: { kind: 'adopting', phase: 'copying', fraction: 0.42, resumed: false },
  resumed: { kind: 'adopting', phase: 'files', fraction: 0.91, resumed: true },
  failed: { kind: 'failed' },
};

function Fixture({ name }: { name: string }) {
  const [view, setView] = useState(views[name]!);
  return (
    <GuestAdoptionPrompt
      user={name === 'org' ? org : personal}
      view={view}
      onDecide={(decision) => setView(decision.accept
        ? { kind: 'adopting', phase: 'copying', fraction: 0, resumed: false }
        : { kind: 'failed' })}
      onRetry={() => setView({ kind: 'adopting', phase: 'copying', fraction: 0, resumed: true })}
      onSkip={() => setView(views.default!)}
    />
  );
}

void mountPage({
  cases: Object.keys(views),
  render: (ctx) => <Fixture name={ctx.case} />,
});
