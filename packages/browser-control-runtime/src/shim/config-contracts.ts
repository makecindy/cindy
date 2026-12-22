export type { BrowserConfig, BrowserProfileConfig } from './_local/config-types-browser.js';
import type { BrowserConfig } from './_local/config-types-browser.js';

export type GatewayAuthConfig = {
  token?: string;
  password?: string;
  mode?: 'none' | 'token' | 'password' | 'trusted-proxy';
  [key: string]: unknown;
};
export type GatewayConfigSlice = {
  port?: number;
  auth?: GatewayAuthConfig;
  tailscale?: { mode?: string; [key: string]: unknown };
  [key: string]: unknown;
};

export type OpenClawConfig = {
  browser?: BrowserConfig;
  gateway?: GatewayConfigSlice;
  plugins?: Record<string, unknown>;
  [key: string]: unknown;
};
