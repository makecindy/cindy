import { useReducedMotion } from '@/hooks/useReducedMotion';

const PARTICLE_STARTS = ['0s', '0.4s', '0.8s'] as const;
const PARTICLE_DURATION = '1.2s';

export function WorkerTeamCreationParticles({ path }: { path: string }) {
  if (useReducedMotion()) return null;

  return (
    <g className="worker-team-creation-particles">
      {PARTICLE_STARTS.map(begin => (
        <circle key={begin} r={2.8} opacity={0} className="worker-team-creation-particle">
          <animateMotion path={path} begin={begin} dur={PARTICLE_DURATION} repeatCount="indefinite" />
          <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.16;0.82;1"
            begin={begin} dur={PARTICLE_DURATION} repeatCount="indefinite" />
        </circle>
      ))}
    </g>
  );
}
