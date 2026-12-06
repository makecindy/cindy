import {
  normalizeGithubOrganization,
  type GithubConnectionState,
  type GithubSetupMode,
  type GithubSetupOpenRequest,
  type GithubSetupStartOptions,
} from '../../shared/githubSetup.js';
import type { GithubDeviceFlowResult } from './githubSetup.js';

const deviceFlowFailures = {
  busy: { errorCode: 'GITHUB_DEVICE_FLOW_BUSY', message: 'A GitHub sign-in is already active on this computer. Finish or cancel it before starting another.' },
  cancelled: { errorCode: 'SETUP_CANCELLED', message: 'GitHub sign-in was cancelled.' },
  connected: { errorCode: 'GITHUB_CONNECTION_UNAVAILABLE', message: 'GitHub sign-in finished, but the credential could not be verified. Check the GitHub account on this computer.' },
  failed: { errorCode: 'GITHUB_DEVICE_FLOW_FAILED', message: 'GitHub CLI could not start or complete authorization. Check connectivity and the GitHub CLI setup on this computer before trying again.' },
  'missing-cli': { errorCode: 'GITHUB_CLI_MISSING', message: 'GitHub CLI is not available on this computer. Install gh there before trying again.' },
  timeout: { errorCode: 'GITHUB_DEVICE_FLOW_TIMEOUT', message: 'GitHub CLI did not provide a device code in time. This attempt was stopped; check connectivity and try again once.' },
  unavailable: { errorCode: 'GITHUB_DEVICE_FLOW_UNAVAILABLE', message: 'GitHub device authorization is not available on this computer. Check the host configuration.' },
} satisfies Record<Exclude<GithubDeviceFlowResult['status'], 'challenge'>, { errorCode: string; message: string }>;

/** Verify the effective credential without returning credentials or remote error bodies. */
export async function githubConnection(deps: {
  readGh(): Promise<string | null>;
  readFallback(): string | null;
  readApp?(): Promise<string | null>;
  fetch: typeof fetch;
}): Promise<GithubConnectionState> {
  let source: 'gh-cli' | 'token' | 'github-app' = 'gh-cli';
  try {
    let token = await deps.readGh();
    let appReadFailed = false;
    if (!token && deps.readApp) {
      source = 'github-app';
      try {
        token = await deps.readApp();
      } catch {
        appReadFailed = true;
        token = null;
      }
    }
    if (!token) {
      source = 'token';
      token = deps.readFallback();
    }
    if (!token) {
      return appReadFailed ? { status: 'network', source: 'github-app' } : { status: 'missing' };
    }
    const response = await deps.fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        status:
          response.status === 401
            ? 'auth'
            : response.status === 403 || response.status === 429
              ? 'forbidden'
              : 'network',
        source,
      };
    }
    const data = (await response.json()) as { login?: unknown };
    return typeof data.login === 'string' && /^[a-zA-Z0-9-]{1,39}$/.test(data.login)
      ? { status: 'connected', login: data.login, source }
      : { status: 'network', source };
  } catch {
    return { status: 'network', source };
  }
}

/**
 * connect_account for a plugin that signs in through this computer's GitHub login (`gh-cli` secrets,
 * such as the GitHub plugin). Ready when the sign-in works; otherwise Cindy opens its own GitHub
 * sign-in dialog and/or starts the shared Device Flow (essential for SAML SSO refresh and IM/mobile
 * channels where a desktop popup is not visible). Never returns or asks for credentials.
 */
export async function connectGithubSignInResult(
  ghostId: string,
  reauthorize: boolean,
  deps: {
    readConnection(): Promise<GithubConnectionState>;
    openSignIn?(request?: GithubSetupOpenRequest): boolean | Promise<boolean>;
    startDeviceFlow?(options?: GithubSetupStartOptions): Promise<GithubDeviceFlowResult>;
    preferDeviceFlow?: boolean;
    organization?: string;
  },
): Promise<Record<string, unknown>> {
  let connection = await deps.readConnection();
  if (!reauthorize && connection.status === 'network') connection = await deps.readConnection();
  if (!reauthorize && (connection.status === 'network' || connection.status === 'forbidden')) {
    return {
      ok: false, errorCode: connection.status === 'network' ? 'GITHUB_CONNECTION_UNAVAILABLE' : 'GITHUB_ACCESS_FORBIDDEN',
      ghostId, connection: connection.status, signInOpened: false,
      message: connection.status === 'network'
        ? 'GitHub account verification is temporarily unavailable. Try again later.'
        : 'GitHub denied this request. Check account permissions or rate limits.',
    };
  }
  if (connection.status === 'connected' && !reauthorize) {
    return {
      ok: true, status: 'ready', ghostId, login: connection.login,
      message: 'GitHub is signed in on this computer. No plugin business operation was executed; platform permissions are verified only by the requested operation.',
    };
  }
  const mode: GithubSetupMode = reauthorize ? 'refresh' : 'login';
  const organization = normalizeGithubOrganization(deps.organization);
  const setupOptions: GithubSetupStartOptions | undefined =
    mode === 'refresh' || organization
      ? { ...(mode === 'refresh' ? { mode } : {}), ...(organization ? { organization } : {}) }
      : undefined;

  let deviceResult: GithubDeviceFlowResult = { status: 'unavailable' };
  if (deps.startDeviceFlow) {
    try {
      deviceResult = await deps.startDeviceFlow(setupOptions);
    } catch {
      deviceResult = { status: 'failed' };
    }
  }
  if (deviceResult.status === 'connected') {
    const verified = await deps.readConnection();
    if (verified.status === 'connected') {
      return {
        ok: true,
        status: 'ready',
        ghostId,
        login: verified.login,
        message: 'GitHub is signed in on this computer. No plugin business operation was executed; platform permissions are verified only by the requested operation.',
      };
    }
  }

  const opened = deviceResult.status !== 'cancelled'
    && !deps.preferDeviceFlow && await deps.openSignIn?.(setupOptions) === true;
  if (deviceResult.status !== 'challenge' && !opened && (
    deviceResult.status === 'cancelled' || deps.preferDeviceFlow || deps.startDeviceFlow
  )) {
    return { ok: false, ghostId, signInOpened: false, ...deviceFlowFailures[deviceResult.status] };
  }
  const verificationUrl = 'https://github.com/login/device';

  if (deviceResult.status === 'challenge') {
    const { userCode } = deviceResult;
    const ssoStep = organization
      ? `On the authorization page, click Authorize next to the "${organization}" organization (SAML SSO), then approve GitHub CLI.`
      : 'If accessing a SAML SSO-enforced organization, click Authorize next to that organization on the page before approving GitHub CLI.';
    const surfaceLead = opened
      ? `Cindy opened GitHub sign-in on this computer and started device authorization.`
      : `Cindy started GitHub device authorization on this computer.`;
    return {
      ok: false,
      errorCode: 'GITHUB_SIGN_IN_REQUIRED',
      ghostId,
      signInOpened: opened,
      ...(connection.status === 'connected' ? {} : { connection: connection.status }),
      deviceAuthorization: {
        verificationUrl,
        userCode,
        mode,
        ...(organization ? { organization } : {}),
      },
      message: `${surfaceLead} Ask the user to open ${verificationUrl}, enter one-time code ${userCode}, and finish authorization. ${ssoStep} Do not ask for tokens in chat or retry this call in a loop.`,
    };
  }

  const ssoNote = organization
    ? ` On GitHub's authorization page, make sure to click Authorize next to the "${organization}" organization (SAML SSO).`
    : '';
  return {
    ok: false, errorCode: 'GITHUB_SIGN_IN_REQUIRED', ghostId, signInOpened: opened,
    ...(connection.status === 'connected' ? {} : { connection: connection.status }),
    message: opened
      ? `Cindy opened its GitHub sign-in on this computer. Tell the user to finish it there, then continue the original task.${ssoNote} Do not request tokens in chat or retry this call in a loop.`
      : `Ask the user to sign in to GitHub in Cindy (the GitHub plugin's page, or the PR status next to the task title).${ssoNote} Do not request tokens in chat.`,
  };
}
