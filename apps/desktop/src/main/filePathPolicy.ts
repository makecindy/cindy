/**
 * filePathPolicy.ts — Desktop re-export of the shared sensitive-path policy.
 *
 * The canonical pure implementation lives in `@cindy/file-browser-core` so
 * Desktop main (local protocols, attachment IPCs, Device Link `media:fetch`)
 * and `@cindy/remote-file-service` (SSH outside-workdir read-only RPCs)
 * enforce one identical blocklist boundary.
 */
export {
  buildWin32SystemBlocklist,
  buildSystemPathBlocklist,
  stripWinNamespace,
  isPathAllowedAgainst,
  buildSensitiveMediaBlocklist,
  getSensitiveMediaBlocklist,
  type SystemBlocklistOptions,
  type SensitiveMediaBlocklistOptions,
} from '@cindy/file-browser-core';
