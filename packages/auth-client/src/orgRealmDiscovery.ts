import { AuthApiError } from "./client.js";
import type { AuthRegion, SsoOrgDiscovery } from "./types.js";

export interface SsoOrgDiscoveryClient {
  discoverSsoOrg(org: string): Promise<SsoOrgDiscovery>;
}

export type SsoOrgRealmClients = Record<AuthRegion, SsoOrgDiscoveryClient>;

export interface SsoOrgRealmDiscovery {
  region: AuthRegion;
  discovery: SsoOrgDiscovery;
  unconfirmedRegion?: AuthRegion;
}

function isNotFound(reason: unknown): boolean {
  return reason instanceof AuthApiError && reason.code === "ORG_SSO_NOT_FOUND";
}

export async function discoverSsoOrgRealm(
  org: string,
  clients: SsoOrgRealmClients,
  options: { allowPartialSuccess?: boolean } = {},
): Promise<SsoOrgRealmDiscovery> {
  const [cn, global] = await Promise.allSettled([
    clients.cn.discoverSsoOrg(org),
    clients.global.discoverSsoOrg(org),
  ]);

  if (cn.status === "fulfilled" && global.status === "fulfilled") {
    throw new AuthApiError(
      "ORG_REALM_AMBIGUOUS",
      409,
      "Enterprise identifier exists in both auth regions",
    );
  }
  const cnNotFound = cn.status === "rejected" && isNotFound(cn.reason);
  const globalNotFound = global.status === "rejected" && isNotFound(global.reason);
  if (
    cn.status === "fulfilled" &&
    global.status === "rejected" &&
    (options.allowPartialSuccess || globalNotFound)
  ) {
    return {
      region: "cn",
      discovery: cn.value,
      ...(globalNotFound ? {} : { unconfirmedRegion: "global" }),
    };
  }
  if (
    global.status === "fulfilled" &&
    cn.status === "rejected" &&
    (options.allowPartialSuccess || cnNotFound)
  ) {
    return {
      region: "global",
      discovery: global.value,
      ...(cnNotFound ? {} : { unconfirmedRegion: "cn" }),
    };
  }
  if (cnNotFound && globalNotFound) {
    throw new AuthApiError(
      "ORG_SSO_NOT_FOUND",
      404,
      "Enterprise SSO configuration was not found in either auth region",
    );
  }
  throw new AuthApiError(
    "ORG_REALM_UNAVAILABLE",
    503,
    "Unable to verify the enterprise auth region",
  );
}
