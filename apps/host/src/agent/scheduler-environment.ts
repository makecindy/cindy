/**
 * A scheduled hook on Node Host runs as the service user, like a Desktop hook.
 * Its inherited environment must not also carry the service's connection and
 * credential material. The script runner has its own, narrower buildScriptEnv.
 */
const HOST_ONLY_NAME = /^(?:CINDY_HOST_|CINDY_DEVICE_LINK_|CINDY_SERVER_|CINDY_OWNER_|GNOME_KEYRING_CONTROL$|SSH_AUTH_SOCK$|DBUS_SESSION_BUS_ADDRESS$)/i;
const SECRET_NAME = /(?:AUTH|BEARER|COOKIE|CREDENTIAL|KEY|PASS(?:WORD|WD)?|SECRET|SESSION|TOKEN|JWT|PRIVATE)/i;
const PROXY_NAME = /^(?:HTTPS?|ALL)_PROXY$/i;
// Match userinfo in a URL authority, including URLs embedded in a longer value.
const URL_USERINFO = /:\/\/[^/?#@]*@/;

function proxyWithoutUserinfo(value: string): string | undefined {
  try {
    const proxy = new URL(value);
    if (!proxy.hostname) return undefined;
    if (!proxy.username && !proxy.password) return value;
    proxy.username = '';
    proxy.password = '';
    return proxy.href;
  } catch {
    return undefined;
  }
}

export function buildHostScheduleHookEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || HOST_ONLY_NAME.test(name) || SECRET_NAME.test(name)) continue;
    const forwarded = PROXY_NAME.test(name) ? proxyWithoutUserinfo(value) : value;
    if (forwarded === undefined || URL_USERINFO.test(forwarded)) continue;
    env[name] = forwarded;
  }
  return env;
}
