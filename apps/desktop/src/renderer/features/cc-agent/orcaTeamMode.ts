import { CURRENT_CINDY_REGION } from '../../../shared/brandRegion';

export function isOrcaTeamModeEnabled(): boolean {
  return (import.meta.env.DEV || CURRENT_CINDY_REGION === 'dev')
    && import.meta.env.VITE_CINDY_ORCA_TEAM_MODE === '1';
}
