import { mountPage } from '../../ui-page/harness';
import { PARTNERS_META, STATE_META, type PartnerMeta } from '../../../src/renderer/vendor/cindy-avatars/cindy-avatars.js';
import { AnimatedCompanionPortrait } from '../../../src/renderer/features/bots/animated-avatar/AnimatedCompanionPortrait';
import { COMPANION_AVATAR_STATES } from '../../../src/renderer/features/bots/animated-avatar/companionAvatarState';
import { botAvatarHueToken } from '../../../src/renderer/features/bots/BotAvatar';

const partners = [...PARTNERS_META].sort((a, b) => a.clientAvatarIndex - b.clientAvatarIndex);
const halves = [partners.slice(0, 13), partners.slice(13)];
const ROW = 'grid grid-cols-[88px_repeat(5,48px)] items-center gap-x-3';

function PartnerRows({ group }: { group: readonly PartnerMeta[] }) {
  return (
    <section className="flex flex-col gap-2">
      <div className={`${ROW} text-xs text-[var(--text-secondary)]`}>
        <span />
        {COMPANION_AVATAR_STATES.map((state) => (
          <span key={state} className="text-center">{STATE_META[state].label}</span>
        ))}
      </div>
      {group.map((partner) => (
        <div key={partner.id} className={ROW} data-partner={partner.id}>
          <span className="text-sm text-[var(--text-primary)]">{partner.name.split(' · ')[0]}</span>
          {COMPANION_AVATAR_STATES.map((state) => (
            <span
              key={state}
              className="relative block size-12 overflow-hidden rounded-full"
              style={{ backgroundColor: botAvatarHueToken(null) }}
            >
              <AnimatedCompanionPortrait
                portraitIndex={partner.clientAvatarIndex}
                ownerKey={`fixture-${state}`}
                state={state}
                className="absolute inset-0 h-full w-full"
              />
            </span>
          ))}
        </div>
      ))}
    </section>
  );
}

mountPage({
  render: () => (
    <div className="flex min-h-screen items-start justify-center gap-10 p-6">
      {halves.map((group, index) => <PartnerRows key={index} group={group} />)}
    </div>
  ),
});
