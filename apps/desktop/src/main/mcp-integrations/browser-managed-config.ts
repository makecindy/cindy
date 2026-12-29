import nodePath from 'node:path';

import {
  parseBrowserProxyServer,
  type BrowserRuntimeConfig,
} from '@cindy/browser-control-runtime';

export const MANAGED_PROFILE = 'Cindy';

export const REAL_MANAGED_PROFILE = 'Cindy-real';

export function customManagedProfileName(profileId: string): string {
  return `Cindy-custom-${profileId}`;
}

const DEFAULT_PROFILE_COLOR = '#00D9C5';

const MANAGED_DRIVER = 'openclaw' as const;

export const MANAGED_CDP_PORT = 18800;

export function managedBrowserGuardIdentity(input: {
  runtimeDir: string;
  useRealProfile: boolean;
  customProfileId?: string;
  cdpPort?: number;
}): { cdpHttpUrl: string; managedUserDataDir: string } {
  const profile = input.customProfileId ? customManagedProfileName(input.customProfileId)
    : input.useRealProfile ? REAL_MANAGED_PROFILE : MANAGED_PROFILE;
  const cdpPort = input.cdpPort ?? MANAGED_CDP_PORT;
  return {
    cdpHttpUrl: `http://127.0.0.1:${cdpPort}`,
    managedUserDataDir: nodePath.join(input.runtimeDir, 'browser', profile, 'user-data'),
  };
}

export interface ManagedBrowserConfigOptions {
  headless?: boolean;
  useMockKeychain?: boolean;
  proxyServer?: string;
  proxyAllowedHostnames?: readonly string[];
  useRealProfile?: boolean;
  executablePath?: string;
  customBrowser?: { executablePath: string; profileId: string };
  cdpPort?: number;
}

function buildProxyLaunchArgs(
  proxyServer: string,
  allowedHostnames: readonly string[] | undefined,
): string[] {
  const patterns = allowedHostnames ?? [];
  const allowlistLiteral = JSON.stringify(patterns);
  const proxyLiteral = JSON.stringify(proxyServerToPacDirective(proxyServer));
  const pac = [
    'function FindProxyForURL(url, host){',
    `var a=${allowlistLiteral};`,
    'var u=String(url||"").toLowerCase();',
    'if(u.slice(0,8)!=="https://"&&u.slice(0,6)!=="wss://")return "PROXY 0.0.0.0:0";',
    'host=(host||"").toLowerCase().replace(/\\.+$/,"");',
    'function v4b(ip){',
    'if(isInNet(ip,"198.18.0.0","255.254.0.0"))return false;',
    'return isInNet(ip,"0.0.0.0","255.0.0.0")||isInNet(ip,"10.0.0.0","255.0.0.0")||isInNet(ip,"127.0.0.0","255.0.0.0")||isInNet(ip,"169.254.0.0","255.255.0.0")||isInNet(ip,"172.16.0.0","255.240.0.0")||isInNet(ip,"192.168.0.0","255.255.0.0")||isInNet(ip,"100.64.0.0","255.192.0.0")||isInNet(ip,"192.0.0.0","255.255.255.0")||isInNet(ip,"192.0.2.0","255.255.255.0")||isInNet(ip,"198.51.100.0","255.255.255.0")||isInNet(ip,"203.0.113.0","255.255.255.0")||isInNet(ip,"224.0.0.0","240.0.0.0")||isInNet(ip,"240.0.0.0","240.0.0.0");',
    '}',
    'function blocked(){',
    'var h=host;if(h.charAt(0)==="[")h=h.slice(1,h.length-1);',
    'if(h.indexOf(":")>=0){',
    'if(h==="::1"||h==="0:0:0:0:0:0:0:1")return true;',
    'if(h.slice(0,5)==="fe80:")return true;',
    'if(h.indexOf("::ffff:")===0)return v4b(h.slice(7));',
    'return false;',
    '}',
    'var ip=dnsResolve(host);',
    'if(!ip)return true;',
    'return v4b(ip);',
    '}',
    'for(var i=0;i<a.length;i++){',
    'var p=a[i].toLowerCase();',
    'if(p.indexOf("*.")===0){var s=p.slice(2);',
    'if(s&&host!==s&&host.length>s.length&&host.slice(-(s.length+1))==="."+s){',
    `if(blocked())return "PROXY 0.0.0.0:0";return ${proxyLiteral};}}`,
    'else if(host===p){',
    `if(blocked())return "PROXY 0.0.0.0:0";return ${proxyLiteral};}`,
    '}',
    'return "PROXY 0.0.0.0:0";',
    '}',
  ].join('');
  return [
    `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac, 'utf8').toString('base64')}`,
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
}

function proxyServerToPacDirective(proxyServer: string): string {
  const parsed = new URL(proxyServer);
  const hostPort = parsed.host;
  switch (parsed.protocol) {
    case 'https:':
      return `HTTPS ${hostPort}`;
    case 'socks5:':
    case 'socks:':
      return `SOCKS5 ${hostPort}`;
    case 'socks4:':
      return `SOCKS ${hostPort}`;
    default:
      return `PROXY ${hostPort}`;
  }
}

export function buildManagedConfig(options: ManagedBrowserConfigOptions = {}): BrowserRuntimeConfig {
  const route = parseBrowserProxyServer(options.proxyServer, options.proxyAllowedHostnames);
  const proxyServer = route.mode === 'proxied' ? route.server : undefined;
  const custom = options.customBrowser;
  const useRealProfile = !custom && options.useRealProfile === true;
  const defaultProfile = custom ? customManagedProfileName(custom.profileId)
    : useRealProfile ? REAL_MANAGED_PROFILE : MANAGED_PROFILE;
  const executablePath = custom?.executablePath ?? options.executablePath;
  const cdpPort = options.cdpPort ?? MANAGED_CDP_PORT;
  return {
    browser: {
      enabled: true,
      defaultProfile,
      headless: options.headless ?? false,
      ...(executablePath ? { executablePath } : {}),
      ...(custom ? { spawnWithoutShell: true } : {}),
      extraArgs: [
        ...(options.useMockKeychain ? ['--use-mock-keychain'] : []),
        '--restore-last-session',
        ...(useRealProfile || custom ? ['--allow-browser-signin=false'] : []),
        ...(proxyServer ? buildProxyLaunchArgs(proxyServer, route.allowedHostnames) : []),
      ],
      ssrfPolicy: route.mode === 'proxied'
        ? {
            allowRfc2544BenchmarkRange: true,
            ...(route.allowedHostnames ? { hostnameAllowlist: [...route.allowedHostnames] } : {}),
          }
        : { dangerouslyAllowPrivateNetwork: true },
      profiles: {
        [defaultProfile]: {
          driver: MANAGED_DRIVER,
          color: DEFAULT_PROFILE_COLOR,
          cdpPort,
          displayName: MANAGED_PROFILE,
          ...(executablePath ? { executablePath } : {}),
        },
      },
    },
  };
}
