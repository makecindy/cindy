import { useReducedMotion } from '@/hooks/useReducedMotion';

export function WorkerTeamCreationParticles({ path }: { path: string }) {
  if (useReducedMotion()) return null;

  return (
    <g className="worker-team-creation-particle" style={{ offsetPath: `path("${path}")` }}>
      <path d="M-5 0C-5 -3 -2 -6 0 -12C2 -6 5 -3 5 0A5 5 0 0 1 -5 0Z" fillOpacity={0.22} />
      <circle r={3} />
    </g>
  );
}
