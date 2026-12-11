import {
  AuthApiError,
  type AccountContact,
  type AuthRegion,
  type ContactChangeCodeSent,
  type ContactChangeTarget,
  type ContactChangeTicket,
} from '@cindy/auth-client';

import {
  parseDesktopContactChangeCode,
  parseDesktopContactChangeValue,
  type DesktopContactChangeAvailability,
  type DesktopContactChangeCodeSent,
  type DesktopContactChangeCompleted,
  type DesktopContactChangeResult,
  type DesktopContactChangeType,
  type DesktopContactChangeVerified,
} from '../shared/authIpc';

export interface ContactChangeSession {
  realm: AuthRegion;
  passportId: string;
  epoch: number;
}

export interface ContactChangeClient {
  getAccountContacts(accountToken: string): Promise<AccountContact[]>;
  requestCurrentContactChangeCode(accountToken: string, contactId: string): Promise<ContactChangeCodeSent>;
  verifyCurrentContactChange(accountToken: string, contactId: string, code: string): Promise<ContactChangeTicket>;
  requestNewContactChangeCode(accountToken: string, changeTicket: string, target: ContactChangeTarget): Promise<void>;
  confirmContactChange(
    accountToken: string,
    changeTicket: string,
    target: ContactChangeTarget,
    code: string,
  ): Promise<AccountContact>;
}

export interface AccountContactChangeDeps {
  getSession(): ContactChangeSession | null;
  isSessionCurrent(session: ContactChangeSession): boolean;
  issueAccountToken(session: ContactChangeSession): Promise<string>;
  createClient(realm: AuthRegion): ContactChangeClient;
  runProtected<T>(session: ContactChangeSession, request: () => Promise<T>): Promise<T>;
  reloadProfile(): Promise<void>;
  now(): number;
  logWarn(message: string, error?: unknown): void;
}

export interface AccountContactChangeHandlers {
  getAvailability(): DesktopContactChangeAvailability;
  requestCurrentCode(owner: number): Promise<DesktopContactChangeResult<DesktopContactChangeCodeSent>>;
  verifyCurrentCode(
    owner: number,
    rawCode: unknown,
  ): Promise<DesktopContactChangeResult<DesktopContactChangeVerified>>;
  requestNewCode(owner: number, rawValue: unknown): Promise<DesktopContactChangeResult<null>>;
  confirm(owner: number, rawInput: unknown): Promise<DesktopContactChangeResult<DesktopContactChangeCompleted>>;
  cancel(owner: number): void;
}

const ACCOUNT_TOKEN_REUSE_MS = 4 * 60_000;
const TOKEN_RETRY_CODES = new Set(['TOKEN_EXPIRED', 'INVALID_TOKEN']);

interface FlowState {
  owner: number;
  realm: AuthRegion;
  passportId: string;
  epoch: number;
  type: DesktopContactChangeType;
  contactId: string;
  changeTicket: string | null;
  accountToken: string | null;
  accountTokenAt: number;
}

export function contactChangeTypeForRealm(realm: AuthRegion): DesktopContactChangeType {
  return realm === 'cn' ? 'phone' : 'email';
}

function failureCode(error: unknown): string {
  return error instanceof AuthApiError ? error.code : 'AUTH_REQUEST_FAILED';
}

const MAX_DATE_MS = 8.64e15;

function futureRetryAt(error: unknown, now: number): number | undefined {
  if (!(error instanceof AuthApiError)) return undefined;
  const retryAt = error.retryAt;
  return typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now && retryAt <= MAX_DATE_MS
    ? retryAt
    : undefined;
}

function sameSession(a: ContactChangeSession, flow: FlowState): boolean {
  return a.realm === flow.realm && a.passportId === flow.passportId && a.epoch === flow.epoch;
}

function toTarget(type: DesktopContactChangeType, value: string): ContactChangeTarget {
  return type === 'phone' ? { type, phone: value } : { type, email: value };
}

class FlowError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function createAccountContactChangeHandlers(
  deps: AccountContactChangeDeps,
): AccountContactChangeHandlers {
  const flows = new Map<number, FlowState>();
  const inFlight = new Map<number, Promise<unknown>>();

  function isActive(state: FlowState): boolean {
    return flows.get(state.owner) === state && deps.isSessionCurrent(state);
  }

  function currentFlow(owner: number): FlowState {
    const state = flows.get(owner);
    if (!state) throw new FlowError('CONTACT_CHANGE_TICKET_INVALID');
    if (!deps.isSessionCurrent(state)) {
      flows.delete(owner);
      throw new FlowError('AUTH_FLOW_SUPERSEDED');
    }
    return state;
  }

  async function accountToken(state: FlowState, forceRefresh: boolean): Promise<string> {
    if (!forceRefresh && state.accountToken && deps.now() - state.accountTokenAt < ACCOUNT_TOKEN_REUSE_MS) {
      return state.accountToken;
    }
    const token = await deps.issueAccountToken(state);
    if (!isActive(state)) {
      throw new FlowError('AUTH_FLOW_SUPERSEDED');
    }
    state.accountToken = token;
    state.accountTokenAt = deps.now();
    return token;
  }

  async function callWithAccount<T>(
    state: FlowState,
    request: (client: ContactChangeClient, token: string) => Promise<T>,
  ): Promise<T> {
    const client = deps.createClient(state.realm);
    const run = async (forceRefresh: boolean) => {
      const token = await accountToken(state, forceRefresh);
      return deps.runProtected(state, () => request(client, token));
    };
    let result: T;
    try {
      result = await run(false);
    } catch (error) {
      if (!(error instanceof AuthApiError && error.statusCode === 401 && TOKEN_RETRY_CODES.has(error.code))) {
        throw error;
      }
      result = await run(true);
    }
    if (!isActive(state)) {
      throw new FlowError('AUTH_FLOW_SUPERSEDED');
    }
    return result;
  }

  async function exclusive<T>(
    owner: number,
    operation: () => Promise<T>,
  ): Promise<DesktopContactChangeResult<T>> {
    if (inFlight.has(owner)) return { success: false, code: 'CONTACT_CHANGE_BUSY' };
    const running = operation();
    inFlight.set(owner, running);
    try {
      return { success: true, value: await running };
    } catch (error) {
      if (error instanceof FlowError) return { success: false, code: error.code };
      const retryAt = futureRetryAt(error, deps.now());
      return retryAt === undefined
        ? { success: false, code: failureCode(error) }
        : { success: false, code: failureCode(error), retryAt };
    } finally {
      if (inFlight.get(owner) === running) inFlight.delete(owner);
    }
  }

  async function startFlow(owner: number, session: ContactChangeSession): Promise<FlowState> {
    const type = contactChangeTypeForRealm(session.realm);
    const state: FlowState = {
      ...session,
      owner,
      type,
      contactId: '',
      changeTicket: null,
      accountToken: null,
      accountTokenAt: 0,
    };
    flows.set(owner, state);
    const contacts = await callWithAccount(state, (client, token) => client.getAccountContacts(token));
    const target = contacts.filter((c) => c.type === type && c.id && c.changeable === true).at(-1);
    if (!target?.id) {
      if (flows.get(owner) === state) flows.delete(owner);
      throw new FlowError('CONTACT_CHANGE_UNAVAILABLE');
    }
    state.contactId = target.id;
    return state;
  }

  return {
    getAvailability() {
      const session = deps.getSession();
      if (!session) return { available: false, type: null };
      return { available: true, type: contactChangeTypeForRealm(session.realm) };
    },

    requestCurrentCode(owner) {
      return exclusive(owner, async () => {
        const session = deps.getSession();
        if (!session) throw new FlowError('CONTACT_CHANGE_UNAVAILABLE');
        const existing = flows.get(owner);
        const state =
          existing && sameSession(session, existing) && deps.isSessionCurrent(existing) && existing.contactId
            ? existing
            : await startFlow(owner, session);
        state.changeTicket = null;
        const sent = await callWithAccount(state, (client, token) =>
          client.requestCurrentContactChangeCode(token, state.contactId),
        );
        return { channel: sent.channel, maskedTarget: sent.maskedTarget };
      });
    },

    verifyCurrentCode(owner, rawCode) {
      return exclusive(owner, async () => {
        const code = parseDesktopContactChangeCode(rawCode);
        if (!code) throw new FlowError('INVALID_PARAMS');
        const state = currentFlow(owner);
        const ticket = await callWithAccount(state, (client, token) =>
          client.verifyCurrentContactChange(token, state.contactId, code),
        );
        state.changeTicket = ticket.changeTicket;
        return { type: state.type };
      });
    },

    requestNewCode(owner, rawValue) {
      return exclusive(owner, async () => {
        const state = currentFlow(owner);
        if (!state.changeTicket) throw new FlowError('CONTACT_CHANGE_TICKET_INVALID');
        const value = parseDesktopContactChangeValue(state.type, rawValue);
        if (!value) throw new FlowError('INVALID_PARAMS');
        const ticket = state.changeTicket;
        await callWithAccount(state, (client, token) =>
          client.requestNewContactChangeCode(token, ticket, toTarget(state.type, value)),
        );
        return null;
      });
    },

    confirm(owner, rawInput) {
      return exclusive(owner, async () => {
        const state = currentFlow(owner);
        if (!state.changeTicket) throw new FlowError('CONTACT_CHANGE_TICKET_INVALID');
        const input = typeof rawInput === 'object' && rawInput !== null
          ? (rawInput as Record<string, unknown>)
          : {};
        const value = parseDesktopContactChangeValue(state.type, input.value);
        const code = parseDesktopContactChangeCode(input.code);
        if (!value || !code) throw new FlowError('INVALID_PARAMS');
        const ticket = state.changeTicket;
        let contact: AccountContact;
        try {
          contact = await callWithAccount(state, (client, token) =>
            client.confirmContactChange(token, ticket, toTarget(state.type, value), code),
          );
        } catch (error) {
          if (error instanceof AuthApiError && error.code === 'CONTACT_CHANGE_TICKET_INVALID') {
            state.changeTicket = null;
          }
          throw error;
        }
        if (flows.get(owner) === state) flows.delete(owner);
        if (state.type === 'email') {
          try {
            await deps.reloadProfile();
          } catch (error) {
            deps.logWarn('contact change succeeded but profile reload failed', error);
          }
        }
        return { type: state.type, maskedValue: contact.value };
      });
    },

    cancel(owner) {
      flows.delete(owner);
    },
  };
}
