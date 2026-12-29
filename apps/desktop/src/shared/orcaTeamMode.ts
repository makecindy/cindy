export function isOrcaTeamModeEnabled(): boolean {
  return import.meta.env.VITE_CINDY_ORCA_TEAM_MODE !== '0';
}
