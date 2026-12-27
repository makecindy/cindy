export function isOrcaPeerCollabEnabled(): boolean {
  return process.env.CINDY_ORCA_PEER_COLLAB === '1';
}
