/**
 * A scheduled hook on Node Host runs as the service user, like a Desktop hook.
 * Its inherited environment must not also carry the service's connection and
 * credential material. The script runner has its own, narrower buildScriptEnv.
 */
const HOST_ONLY_NAME = /^(?:CINDY_HOST_|CINDY_DEVICE_LINK_|CINDY_SERVER_|CINDY_OWNER_|GNOME_KEYRING_CONTROL$|SSH_AUTH_SOCK$|DBUS_SESSION_BUS_ADDRESS$)/i;
const SECRET_NAME = /(?:AUTH|BEARER|COOKIE|CREDENTIAL|KEY|PASS(?:WORD|WD)?|SECRET|SESSION|TOKEN|JWT|PRIVATE)/i;

export function buildHostScheduleHookEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || HOST_ONLY_NAME.test(name) || SECRET_NAME.test(name)) continue;
    env[name] = value;
  }
  return env;
}
