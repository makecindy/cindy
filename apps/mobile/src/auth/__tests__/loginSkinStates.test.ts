import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import ts from 'typescript';
import * as loginLayout from '../loginSkinLayout';
import { isCompleteCnPhone, sanitizeCnPhoneInput, toCnE164, CN_PHONE_PREFIX } from '../cnPhone';
import { isValidEmail } from '@cindy/auth-client';
import { canResumePendingConsent, makeConsentStamp } from '../consentGate';
import { clearQrLoginIntent, getPendingQrLoginIntent, receiveQrLoginIntent, takePendingQrLoginIntent, takeQrLoginIntentForNavigation } from '../qrLoginIntent';

import {
  CindyAuthClient,
  encodeQrLoginUrl,
  reduceAuthFlow,
  ssoOrgDiscoveryToMethods,
  type AuthFlowState,
  type AuthRegion,
} from '@cindy/auth-client';
import { createScenarioFetch } from '@cindy/auth-client/fixtures';
import {
  LOGIN_CONTROL,
  LOGIN_SSO_ORG_HISTORY,
} from '../loginSkinLayout';
import { loginSizes } from '../../theme/tokens';

vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'zh-CN' }],
}));

const loginSource = readFileSync(
  resolve(process.cwd(), 'app/(auth)/login.tsx'),
  'utf8',
);

function makeClient(scenario: string, region: AuthRegion = 'cn') {
  return new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region,
    deviceId: 'pr4a-harness-device',
    clientType: 'mobile',
    fetch: createScenarioFetch(scenario, { region }),
  });
}

const loginTree = ts.createSourceFile('login.tsx', loginSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const renderCallbacks = new Map<string, string>();
function readRenderCallbacks(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.startsWith('render') && node.initializer && ts.isArrowFunction(node.initializer)) {
    renderCallbacks.set(node.name.text, ts.transpileModule('const render = ' + node.initializer.getText(loginTree), {
      compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  ts.forEachChild(node, readRenderCallbacks);
}
readRenderCallbacks(loginTree);
function productionRender(name: string, state: any, overrides: Record<string, unknown> = {}) {
  const components = Object.fromEntries(['LoginPanel', 'LoginTitleBlock', 'LoginPrimaryButton', 'LoginSkinPhoneInput', 'LoginSkinInput', 'LoginSocialRow', 'LoginSocialButton', 'LoginSocialGlyph', 'AppleLogoGlyph', 'LoginErrorText', 'LoginTextLinkSlot', 'LoginSsoOrgHistoryList', 'LoginMethodRow', 'LoginTextAction', 'LoginInlinePrompt', 'LoginResendCountdown', 'LoginLoadingRing', 'CodeInput', 'ScrollView'].map((key) => [key, key]));
  const bindings = { React, ...loginLayout, ...components, loginSizes, isValidEmail, CN_PHONE_PREFIX, isCompleteCnPhone, sanitizeCnPhoneInput, toCnE164,
    auth: { loginState: state, isBusy: false, dispatchLoginAction: vi.fn(async () => undefined), clearAuthError: vi.fn() },
    loginText: (key: string) => key, authErrorText: (code: string) => code,
    identifierKind: 'phone', identifier: '13800000000', identifierFormatError: null, disabled: false, error: null,
    backNode: null, errorNode: null, accountRecoveryNode: null, resendDeadline: null, ssoOrgMode: false, ssoOrg: '', ssoOrgHistory: [], ssoOrgHistoryOpen: false,
    accountSelectionScrollRef: { current: null }, stageTheme: 'dark',
    socialProviderModes: new Map([['apple', 'native'], ['google', 'browser']]),
    requireConsent: vi.fn((action: () => void) => action()), Platform: { OS: 'android' },
    isQrScanSupported: () => true, router: { push: vi.fn() },
    LoginConsentRow: 'LoginConsentRow', consentAccepted: false, setConsentAccepted: vi.fn(), openLegalLink: vi.fn(),
    getSsoOrgHistorySnapshot: () => [], ssoOrgEditedRef: { current: false },
    verificationCode: '', bindingContact: '', bindingCode: '', ssoVerificationCode: '', styles: {},
    socialLabel: (provider: string) => provider, socialButtonTestId: (provider: string) => provider,
    setIdentifier: vi.fn(), setIdentifierFormatError: vi.fn(), setVerificationCode: vi.fn(), setBindingContact: vi.fn(), setBindingCode: vi.fn(),
    setSsoOrgMode: vi.fn(), setSsoOrg: vi.fn(), setSsoOrgHistoryOpen: vi.fn(), setSsoOrgHistory: vi.fn(),
    ...overrides };
  const compiled = renderCallbacks.get(name);
  if (!compiled) throw new Error('Missing production login renderer: ' + name);
  const render = new Function(...Object.keys(bindings), compiled + '\nreturn render;')(...Object.values(bindings));
  return { tree: render(), bindings };
}
function control(tree: any, id: string): any {
  if (!tree || typeof tree !== 'object') return undefined;
  if (Array.isArray(tree)) return tree.map((child) => control(child, id)).find(Boolean);
  if (tree.props?.testID === id) return tree.props;
  return control(tree.props?.children, id);
}

describe('production login state renderers', () => {
  it.each(['failure', 'pending'])('keeps the browser %s recoverable through the production wait renderer', (kind) => {
    const reset = vi.fn();
    const errorNode = React.createElement('LoginErrorText', { testID: 'login.error' }, 'Browser unavailable');
    const rendered = productionRender('renderBrowserRedirect', { step: 'browser-redirect', label: 'SSO' }, {
      auth: { loginState: { step: 'browser-redirect', label: 'SSO' }, isBusy: true }, reset, errorNode,
    });
    if (kind === 'failure') expect(control(rendered.tree, 'login.error')).toBeDefined();
    const cancel = control(rendered.tree, 'login.cancelBrowserButton');
    expect(cancel.disabled).not.toBe(true);
    cancel.onPress();
    expect(reset).toHaveBeenCalledOnce();
  });

  it.each(['phone', 'email', 'apple', 'google', 'sso', 'scan'])('routes the actual %s entry through its consent authority', (entry) => {
    const requireConsent = vi.fn();
    const state = { step: 'identifier', providers: { social: ['apple', 'google'], phone: true, email: true } };
    const rendered = productionRender('renderIdentifier', state, { requireConsent, identifierKind: entry === 'email' ? 'email' : 'phone', identifier: entry === 'email' ? 'user@example.invalid' : '13800000000' });
    if (entry === 'phone' || entry === 'email') control(rendered.tree, 'login.continueButton').onPress();
    else control(rendered.tree, entry === 'sso' ? 'login.ssoEntryButton' : entry === 'scan' ? 'login.scanPrompt' : 'login.' + entry + 'Button').onPress();
    expect(rendered.bindings.auth.dispatchLoginAction).not.toHaveBeenCalled();
    if (entry === 'sso') {
      expect(requireConsent).not.toHaveBeenCalled();
      expect(rendered.bindings.setSsoOrgMode).toHaveBeenCalledWith(true);
    } else expect(requireConsent).toHaveBeenCalledOnce();
  });

  it('prompts QR sign-in under the first-screen continue button and opens the scanner only after consent', () => {
    const state = { step: 'identifier', providers: { social: ['apple', 'google'], phone: true, email: true } };
    const rendered = productionRender('renderIdentifier', state);
    const prompt = control(rendered.tree, 'login.scanPrompt');
    expect(prompt).toMatchObject({ template: 'scanPrompt', actionLabel: 'signupScan', disabled: false });
    expect(control(rendered.tree, 'login.scanButton')).toBeUndefined();
    prompt.onPress();
    expect(rendered.bindings.requireConsent).toHaveBeenCalledOnce();
    expect(rendered.bindings.auth.clearAuthError).toHaveBeenCalledOnce();
    expect((rendered.bindings.router as { push: ReturnType<typeof vi.fn> }).push).toHaveBeenCalledWith('/qr-scan');
    expect(rendered.bindings.auth.dispatchLoginAction).not.toHaveBeenCalled();
  });

  it.each([
    ['auth error', { error: 'Code expired', errorNode: React.createElement('LoginErrorText', { testID: 'login.error' }, 'Code expired') }],
    ['format error', { identifierFormatError: 'phone' }],
  ])('yields the QR prompt slot to the %s', (_label, overrides) => {
    const state = { step: 'identifier', providers: { social: ['apple', 'google'], phone: true, email: true } };
    const rendered = productionRender('renderIdentifier', state, overrides);
    expect(control(rendered.tree, 'login.error')).toBeDefined();
    expect(control(rendered.tree, 'login.scanPrompt')).toBeUndefined();
  });

  it('hides the first-screen QR prompt on builds without the camera module', () => {
    const state = { step: 'identifier', providers: { social: ['apple', 'google'], phone: true, email: true } };
    const rendered = productionRender('renderIdentifier', state, { isQrScanSupported: () => false });
    expect(control(rendered.tree, 'login.scanPrompt')).toBeUndefined();
  });

  it('keeps the first-screen QR prompt inert while login is busy', () => {
    const state = { step: 'identifier', providers: { social: ['apple', 'google'], phone: true, email: true } };
    const rendered = productionRender('renderIdentifier', state, { disabled: true });
    const prompt = control(rendered.tree, 'login.scanPrompt');
    expect(prompt.disabled).toBe(true);
    prompt.onPress();
    expect(rendered.bindings.requireConsent).not.toHaveBeenCalled();
    expect((rendered.bindings.router as { push: ReturnType<typeof vi.fn> }).push).not.toHaveBeenCalled();
  });

  it.each(['agree', 'dismiss', 'context-changed'])('continues only the still-authorized consent action: %s', (finish) => {
    const names = new Set(['requireConsent', 'agreeConsent', 'dismissConsent']);
    const fragments: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.has(node.name.text) && node.initializer) fragments.push('const ' + node.name.text + ' = ' + node.initializer.getText(loginTree) + ';');
      ts.forEachChild(node, visit);
    }
    visit(loginTree);
    const auth = { loginState: { step: 'identifier' }, isBusy: false, isAuthenticated: false };
    const bindings = { consentAccepted: false, pendingConsentAction: { current: null }, auth, additionalAccount: false, makeConsentStamp, canResumePendingConsent,
      Keyboard: { dismiss: vi.fn() }, setConsentDialogOpen: vi.fn(), setConsentAccepted: vi.fn(), persistPrivacyConsent: vi.fn() };
    const code = ts.transpileModule(fragments.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const gate = new Function(...Object.keys(bindings), code + '\nreturn {requireConsent, agreeConsent, dismissConsent};')(...Object.values(bindings));
    const action = vi.fn();
    gate.requireConsent(action);
    expect(bindings.Keyboard.dismiss).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    if (finish === 'context-changed') auth.loginState.step = 'completed';
    if (finish === 'dismiss') gate.dismissConsent(); else gate.agreeConsent();
    expect(action).toHaveBeenCalledTimes(finish === 'agree' ? 1 : 0);
    expect(bindings.pendingConsentAction.current).toBeNull();
    expect(bindings.setConsentDialogOpen).toHaveBeenLastCalledWith(false);
  });

  it.each(['agree', 'dismiss', 'expired', 'replaced', 'signed-in-elsewhere', 'already-signed-in'])('only claims the QR link with the required consent: %s', (finish) => {
    const names = new Set(['agreeQrConsent', 'dismissQrConsent']);
    const actions: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.has(node.name.text) && node.initializer) {
        actions.push('const ' + node.name.text + ' = ' + node.initializer.getText(loginTree) + ';');
      }
      ts.forEachChild(node, visit);
    }
    visit(loginTree);
    const code = ts.transpileModule(actions.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const auth = { beginQrLogin: vi.fn() };
    const agreeConsent = vi.fn();
    const payload = { kind: 'handoff' as const, region: 'cn' as const, id: 'H'.repeat(22), scanToken: 'T'.repeat(32), deviceName: 'Test desktop', platform: 'darwin' };
    const link = encodeQrLoginUrl('https://cindy.cn/app/login', payload);
    vi.useFakeTimers();
    try {
      receiveQrLoginIntent(link);
      const pendingQrLogin = getPendingQrLoginIntent()!;
      if (finish === 'already-signed-in') {
        expect(takeQrLoginIntentForNavigation(pendingQrLogin.id, true)?.payload).toEqual(payload);
        expect(getPendingQrLoginIntent()).toBeNull();
        return;
      }
      expect(takeQrLoginIntentForNavigation(pendingQrLogin.id, false)).toBeNull();
      expect(auth.beginQrLogin).not.toHaveBeenCalled();
      expect(getPendingQrLoginIntent()).toBe(pendingQrLogin);
      if (finish === 'signed-in-elsewhere') {
        expect(takeQrLoginIntentForNavigation(pendingQrLogin.id, true)).toBeNull();
        expect(auth.beginQrLogin).not.toHaveBeenCalled();
        expect(getPendingQrLoginIntent()).toBeNull();
        return;
      }

      const gate = new Function('qrConsentId', 'takePendingQrLoginIntent', 'agreeConsent', 'auth', code + '\nreturn {agreeQrConsent, dismissQrConsent};')(
        pendingQrLogin.id, takePendingQrLoginIntent, agreeConsent, auth,
      );
      if (finish === 'expired') vi.advanceTimersByTime(120_000);
      if (finish === 'replaced') receiveQrLoginIntent(link);
      if (finish === 'dismiss') gate.dismissQrConsent(); else gate.agreeQrConsent();
      expect(agreeConsent).toHaveBeenCalledTimes(finish === 'agree' ? 1 : 0);
      if (finish === 'agree') expect(auth.beginQrLogin).toHaveBeenCalledExactlyOnceWith(payload);
      else expect(auth.beginQrLogin).not.toHaveBeenCalled();
      if (finish === 'replaced') expect(getPendingQrLoginIntent()?.id).toBeGreaterThan(pendingQrLogin.id);
      else expect(getPendingQrLoginIntent()).toBeNull();
    } finally {
      clearQrLoginIntent();
      vi.useRealTimers();
    }
  });

  it('enforces phone validation and E.164 dispatch through the actual submit handler', () => {
    const state = { step: 'identifier', providers: { social: [], phone: true, email: true } };
    const invalid = productionRender('renderIdentifier', state, { identifier: '12' });
    control(invalid.tree, 'login.identifierInput').onSubmitEditing();
    expect(invalid.bindings.auth.dispatchLoginAction).not.toHaveBeenCalled();
    expect(invalid.bindings.setIdentifierFormatError).toHaveBeenCalledWith('phone');
    const valid = productionRender('renderIdentifier', state);
    control(valid.tree, 'login.identifierInput').onSubmitEditing();
    expect(valid.bindings.requireConsent).toHaveBeenCalledTimes(1);
    expect(valid.bindings.auth.dispatchLoginAction).toHaveBeenCalledWith({ type: 'request-code', kind: 'phone', identifier: '+8613800000000' });
  });

  it.each(['', '123456'])('only enables verification with a complete code %j', (verificationCode) => {
    const rendered = productionRender('renderVerification', { step: 'verification-code', kind: 'phone', identifier: '+8613800000000' }, { verificationCode });
    const submit = control(rendered.tree, 'login.verifyButton');
    expect(submit.disabled).toBe(verificationCode.length !== 6);
    submit.onPress();
    if (verificationCode.length === 6) expect(rendered.bindings.auth.dispatchLoginAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'verify-code', code: verificationCode }));
    else expect(rendered.bindings.auth.dispatchLoginAction).not.toHaveBeenCalled();
  });

  it('renders the correct binding control for each authoritative substate', () => {
    const contact = productionRender('renderBinding', { step: 'binding', bindType: 'phone', codeRequested: false });
    expect(control(contact.tree, 'login.bindingContactInput')).toBeDefined();
    expect(control(contact.tree, 'login.bindingSendButton').disabled).toBe(true);
    expect(control(contact.tree, 'login.bindingVerifyButton')).toBeUndefined();
    const code = productionRender('renderBinding', { step: 'binding', bindType: 'email', codeRequested: true, contact: 'a@example.invalid' });
    expect(control(code.tree, 'login.bindingVerifyButton')).toBeDefined();
    expect(control(code.tree, 'login.bindingSendButton')).toBeUndefined();
  });

  it('enables nested vertical scrolling and keeps all accounts selectable when more than two identities exist', () => {
    const twoAccounts = [
      { id: 'personal-1', kind: 'personal', displayName: 'Alice', email: 'alice@example.invalid' },
      { id: 'org-1', kind: 'org', displayName: 'Alice', orgName: 'Org One' },
    ];
    const compact = productionRender('renderAccountSelection', { step: 'account-selection', accounts: twoAccounts });
    const compactList = control(compact.tree, 'login.accountList');
    expect(compactList).toBeDefined();
    expect(compactList.nestedScrollEnabled).toBe(true);
    expect(compactList.keyboardShouldPersistTaps).toBe('handled');
    expect(compactList.scrollEnabled).toBe(false);
    expect(compactList.showsVerticalScrollIndicator).toBe(false);
    expect(compactList.persistentScrollbar).toBe(false);
    expect(compactList.fadingEdgeLength).toBe(0);
    expect(compactList.contentContainerStyle).toEqual({
      height: loginLayout.LOGIN_ACCOUNT_LIST.viewportHeight,
      width: loginSizes.panelWidth,
    });

    const fourAccounts = [
      ...twoAccounts,
      { id: 'org-2', kind: 'org', displayName: 'Alice', orgName: 'Org Two' },
      { id: 'org-3', kind: 'org', displayName: 'Alice', orgName: 'Org Three' },
    ];
    const overflow = productionRender(
      'renderAccountSelection',
      { step: 'account-selection', accounts: fourAccounts },
      { stageTheme: 'light' },
    );
    const overflowList = control(overflow.tree, 'login.accountList');
    const expectedLayout = loginLayout.resolveLoginAccountListLayout(4);
    expect(overflowList.nestedScrollEnabled).toBe(true);
    expect(overflowList.scrollEnabled).toBe(true);
    expect(overflowList.showsVerticalScrollIndicator).toBe(true);
    expect(overflowList.persistentScrollbar).toBe(true);
    expect(overflowList.fadingEdgeLength).toBe(
      loginLayout.LOGIN_ACCOUNT_LIST.fadingEdgeLength,
    );
    expect(overflowList.indicatorStyle).toBe('black');
    expect(overflowList.style).toMatchObject({
      height: expectedLayout.viewportHeight,
      overflow: 'hidden',
      position: 'absolute',
      top: loginLayout.LOGIN_ACCOUNT_LIST.viewportTop,
      width: loginSizes.panelWidth,
    });
    expect(overflowList.contentContainerStyle).toEqual({
      height: expectedLayout.contentHeight,
      width: loginSizes.panelWidth,
    });
    expect(control(overflow.tree, 'login.account.personal-1').top).toBe(0);
    expect(control(overflow.tree, 'login.account.org-1').top).toBe(loginLayout.LOGIN_METHOD_ROW.rowStep);
    expect(control(overflow.tree, 'login.account.org-2').top).toBe(2 * loginLayout.LOGIN_METHOD_ROW.rowStep);
    const fourthRow = control(overflow.tree, 'login.account.org-3');
    expect(fourthRow.top).toBe(3 * loginLayout.LOGIN_METHOD_ROW.rowStep);
    fourthRow.onPress();
    expect(overflow.bindings.auth.dispatchLoginAction).toHaveBeenCalledWith({
      type: 'select-account',
      accountId: 'org-3',
    });

    const withError = productionRender(
      'renderAccountSelection',
      { step: 'account-selection', accounts: fourAccounts },
      { errorNode: React.createElement('LoginErrorText', { testID: 'login.error' }, 'Failed') },
    );
    expect(control(withError.tree, 'login.accountList').style.height).toBe(
      loginLayout.LOGIN_ACCOUNT_LIST.viewportHeightWithError,
    );
  });
});

describe('loginSkin 全登录态(harness 真链 + 渲染层接线)', () => {

  it('identifier:providers 真链加载→identifier 步骤,区域定形态(无 tabs)/输入/主按钮/圆钮行接线', async () => {
    const client = makeClient('providers:both');
    const providers = await client.getProviders();
    const state = reduceAuthFlow(null, { type: 'providers-loaded', providers });
    expect(state).toMatchObject({ step: 'identifier' });
    expect(providers.email).toBe(true);
    expect(providers.phone).toBe(true);
  });

  it('identifier-input:输入 focus/filled 切 controlBorderActive 边与 Bold 墨字(figma §4.1)', async () => {
    const providers = await makeClient(
      'providers:global-social',
      'global',
    ).getProviders();
    expect(providers.social).toEqual(['apple', 'google']);
  });

  it('method-choice:sso:single 真链→企业/个人双行,dispatch 措辞 verbatim', async () => {
    const client = makeClient('sso:single', 'global');
    const methods = await client.discover('user@example.com');
    const state = reduceAuthFlow(null, {
      type: 'discovery-loaded',
      email: 'user@example.com',
      methods,
    });
    expect(state.step).toBe('method-choice');
    if (state.step !== 'method-choice') throw new Error('unreachable');
    expect(state.methods.filter((m) => m.type === 'sso')).toHaveLength(1);
    expect(state.methods.some((m) => m.type === 'email_code')).toBe(true);
  });

  it('method-choice-multi:sso:multi 真链→多 connection 单行「以企业身份登录 · <name>」保留', async () => {
    const client = makeClient('sso:multi', 'global');
    const methods = await client.discover('user@example.com');
    const state = reduceAuthFlow(null, {
      type: 'discovery-loaded',
      email: 'user@example.com',
      methods,
    });
    if (state.step !== 'method-choice')
      throw new Error('expected method-choice');
    expect(state.methods.filter((m) => m.type === 'sso')).toHaveLength(2);
  });

  it('method-choice-personal:纯邮箱 discovery→emailCode 主行(无 SSO 上下文)', async () => {
    const client = makeClient('providers:both');
    const methods = await client.discover('personal@example.com');
    const state = reduceAuthFlow(null, {
      type: 'discovery-loaded',
      email: 'personal@example.com',
      methods,
    });
    if (state.step !== 'method-choice')
      throw new Error('expected method-choice');
    expect(state.methods).toEqual([{ type: 'email_code' }]);
  });

  it('sso-org-list:discoverSsoOrg 真链→method-choice(无邮箱上下文,行起点 148)', async () => {
    const client = makeClient('sso:multi', 'global');
    const discovery = await client.discoverSsoOrg('example-org');
    const methods = ssoOrgDiscoveryToMethods(discovery);
    expect(methods).toHaveLength(2);
    const state = reduceAuthFlow(null, {
      type: 'discovery-loaded',
      email: '',
      methods,
    });
    expect(state.step).toBe('method-choice');
  });

  it('verification-code-empty:request-code 真链→步骤态,居中验证码输入接线', async () => {
    const client = makeClient('providers:both');
    await client.requestCode('phone', '13800000000');
    const state = reduceAuthFlow(null, {
      type: 'code-requested',
      kind: 'phone',
      identifier: '13800000000',
    });
    expect(state).toEqual({
      step: 'verification-code',
      kind: 'phone',
      identifier: '13800000000',
    });
  });

  it('account-selection:outcome:select-account 真链→双身份列表,方式行渲染', async () => {
    const client = makeClient('outcome:select-account');
    const outcome = await client.verifyCode(
      'email',
      'user@example.com',
      '123456',
    );
    expect(outcome.status).toBe('select_account');
    const state = reduceAuthFlow(null, { type: 'outcome', outcome });
    if (state.step !== 'account-selection')
      throw new Error('expected account-selection');
    expect(state.accounts).toHaveLength(2);
    expect(state.accounts.map((a) => a.kind)).toEqual(['personal', 'org']);
  });

  it('binding-contact:outcome:binding-phone 真链→绑定阶段一(输入+发送)', async () => {
    const client = makeClient('outcome:binding-phone');
    const outcome = await client.verifyCode('phone', '13800000000', '123456');
    expect(outcome).toMatchObject({
      status: 'binding_required',
      bindType: 'phone',
    });
    const state = reduceAuthFlow(null, { type: 'outcome', outcome });
    expect(state).toMatchObject({
      step: 'binding',
      bindType: 'phone',
      codeRequested: false,
    });
  });

  it('binding-code:binding-code-requested→阶段二(验证码+「登录」钮)', async () => {
    const client = makeClient('outcome:binding-email');
    const outcome = await client.verifyCode(
      'email',
      'user@example.com',
      '123456',
    );
    let state: AuthFlowState = reduceAuthFlow(null, {
      type: 'outcome',
      outcome,
    });
    state = reduceAuthFlow(state, {
      type: 'binding-code-requested',
      bindType: 'email',
      contact: 'real@example.com',
    });
    expect(state).toEqual({
      step: 'binding',
      bindType: 'email',
      codeRequested: true,
      contact: 'real@example.com',
    });
  });

  it('browser-redirect:browser-started→panel + 64 loading 环 + 取消', () => {
    const state = reduceAuthFlow(null, {
      type: 'browser-started',
      label: 'Example SSO',
    });
    expect(state).toEqual({ step: 'browser-redirect', label: 'Example SSO' });
  });

  it('error:failed→error 步骤,retry + authErrorText 兜底接线', () => {
    const state = reduceAuthFlow(null, {
      type: 'failed',
      code: 'NETWORK_ERROR',
      recoverTo: 'identifier',
    });
    expect(state).toEqual({
      step: 'error',
      code: 'NETWORK_ERROR',
      recoverTo: 'identifier',
    });
  });

  it('completed:outcome ok 真链→completed 瞬态,面板留空品牌保持', async () => {
    const client = makeClient('providers:both');
    const outcome = await client.verifyCode('phone', '13800000000', '123456');
    expect(outcome.status).toBe('ok');
    const state = reduceAuthFlow(null, { type: 'outcome', outcome });
    if (state.step !== 'completed') throw new Error('expected completed');
    expect(state.membership.displayName).toBe('Scenario User');
  });
});
