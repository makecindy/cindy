import type { AuthFetch } from "../src/client.js";
import type { AuthRegion } from "../src/types.js";
import type {
  LoginScenarioErrorEndpoint,
  ParsedLoginScenario,
} from "./loginScenarios.js";

export const CINDY_LOGIN_FIXTURE_SENTINEL = "";

export const LOGIN_SCENARIO_TOKENS = Object.freeze([] as const);
export const LOGIN_SCENARIO_ERROR_ENDPOINTS = Object.freeze([] as const);
export const LOGIN_SCENARIO_ERROR_CODES = Object.freeze([] as const);
export type { LoginScenarioErrorEndpoint, ParsedLoginScenario };

function unavailable(): never {
  throw new Error("login scenario fixtures are excluded from production builds");
}

export function parseLoginScenario(_raw: string): ParsedLoginScenario {
  return unavailable();
}

export function createScenarioFetch(
  _rawScenario: string,
  _opts: { region: AuthRegion },
): AuthFetch {
  return unavailable();
}

export function createMalformedResponseFetch(
  _endpoint: LoginScenarioErrorEndpoint,
  _opts: { region: AuthRegion },
): AuthFetch {
  return unavailable();
}

export function resolveLoginScenarioFetch(_input: {
  devModeActive: boolean;
  scenario: string | undefined | null;
  region: AuthRegion;
}): AuthFetch | null {
  return null;
}
