import { useReducedMotion } from '@/hooks/useReducedMotion';

const PARTICLE_DELAY_STEPS = [0, 2, 4] as const;

export function WorkerTeamCreationParticles({ path }: { path: string }) {
  if (useReducedMotion()) return null;

  return (
    <g className="worker-team-creation-particles">
      {PARTICLE_DELAY_STEPS.map(step => (
        <g key={step} className="worker-team-creation-particle"
          style={{ offsetPath: `path("${path}")`, animationDelay: `calc(var(--motion-base) * ${step})` }}>
          <circle r={5} className="worker-team-creation-particle-halo" />
          <circle r={2.8} className="worker-team-creation-particle-core" />
        </g>
      ))}
    </g>
  );
}
