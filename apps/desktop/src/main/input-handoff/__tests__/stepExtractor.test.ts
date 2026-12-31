import { describe, expect, it } from 'vitest';
import { applyFieldPlan, contentTypeFor, extractStep } from '../stepExtractor.js';
import { classifyOrigin } from '../originPolicy.js';
import type { NativeAxNode, NativeAxSnapshot } from '../types.js';

const node = (ref: string, role: string, extra: Partial<NativeAxNode> = {}): NativeAxNode => ({
  ref,
  role,
  depth: ref.split('.').length,
  fp: `${role}|${extra.title ?? extra.desc ?? ''}`,
  enabled: true,
  frame: [100, 100, 200, 30],
  ...extra,
});

const snapshot = (nodes: NativeAxNode[], extra: Partial<NativeAxSnapshot> = {}): NativeAxSnapshot => ({
  pid: 42,
  app: 'Google Chrome',
  bundleId: 'com.google.Chrome',
  frontmost: true,
  window: { index: 0, title: 'Sign in', frame: [0, 0, 1200, 900] },
  nodes,
  ...extra,
});

describe('extractStep', () => {
  it('remembers only fields the hidden rule took in, each within its own document', () => {
    const snap = snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '', domId: 'code', frame: [100, 900, 200, 0] }),
      node('0.2', 'AXWebArea', { url: 'https://example.test/frame', frame: [100, 200, 400, 300] }),
      node('0.2.1', 'AXTextField', { title: '', domId: 'code', frame: [150, 250, 1, 1] }),
    ]);
    const first = extractStep(snap);
    expect(first.shown.filter(c => c.kind === 'text')).toHaveLength(1);
    expect(first.hiddenFields).toBeUndefined();
    const again = extractStep(snap, new Set(first.hiddenFields ?? []));
    expect(again.shown.filter(c => c.kind === 'text')).toHaveLength(1);
  });

  it('keeps the focused one-pixel input behind drawn code boxes, and leaves unfocused hidden fields out', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://secure.example.test/pay', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXStaticText', { value: '请输入短信验证码', frame: [460, 380, 200, 20] }),
      node('0.2', 'AXStaticText', { value: '验证码已发送至186****0000', frame: [460, 410, 260, 18] }),
      node('0.3', 'AXTextField', { focused: true, frame: [460, 440, 1, 1] }),
      node('0.4', 'AXTextField', { title: 'website', frame: [10, 70, 1, 1] }),
      node('0.5', 'AXButton', { title: '确定', frame: [460, 500, 290, 36] }),
    ]));
    const fields = step.shown.filter(c => c.kind === 'text');
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ contentType: 'one-time-code' });
  });

  it('keeps the complete scrollable web form and its submit action', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/keys', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'First key' }),
      node('0.2', 'AXTextField', { title: 'Last key', frame: [100, 900, 200, 0] }),
      node('0.3', 'AXButton', { title: 'Continue', frame: [100, 900, 200, 0] }),
    ]));
    expect(step.shown.map(c => c.kind === 'text' && c.label)).toEqual(['First key', 'Last key']);
    expect(step.controls.find(c => c.kind === 'button')).toMatchObject({ primary: true });
  });

  it.each([
    { url: 'https://other.example/login', frame: [100, 1000, 400, 100], warning: 'embedded-frame' },
    { url: 'https://other.example/login', frame: [100, 900, 400, 0], warning: 'embedded-frame' },
    { url: 'https://example.test/nested', frame: [100, 900, 400, 0], warning: undefined },
  ])('retains the origin warning for an offscreen frame: %j', ({ url, frame, warning }) => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Main password', secure: true }),
      node('0.2', 'AXWebArea', { url, frame }),
      node('0.2.0', 'AXTextField', { title: 'Embedded password', secure: true, frame }),
    ]));
    expect(step.shown.map(c => c.kind === 'text' && c.label)).toEqual(['Main password', 'Embedded password']);
    expect(step.source.origin).toBe('https://example.test');
    expect(step.source.warning).toBe(warning);
  });

  it('asks for the fields in view and the rest of their form, not another form out of view', () => {
    const page = (fields: NativeAxNode[]) => extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
      ...fields,
    ]));
    const step = page([
      node('0.1', 'AXTextField', { title: 'Email', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXTextField', { title: 'Password', secure: true, frame: [100, 900, 300, 0] }),
      node('0.3', 'AXButton', { title: 'Sign in', frame: [100, 900, 120, 0] }),
      node('0.4', 'AXLink', { title: 'Privacy', frame: [100, 900, 120, 0] }),
      node('0.5', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
      node('0.6', 'AXButton', { title: 'Send', frame: [420, 900, 80, 0] }),
    ]);
    expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Email', 'Password']);
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in']);
    expect([...step.bindings.values()].filter((b) => b.kind === 'text')).toHaveLength(3);
    const scrolled = page([node('0.1', 'AXTextField', { title: 'Email', frame: [100, 900, 300, 0] })]);
    expect(scrolled.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Email']);
  });

  it('keeps scrolled form fields across recovery links and options, even with only a header search visible', () => {
    const base = [
      node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
      node('0.0', 'AXSearchField', { title: 'Search', frame: [100, 70, 200, 30] }),
      node('0.1', 'AXLink', { title: 'Home' }),
      node('0.2', 'AXTextField', { title: 'Username', frame: [100, 200, 300, 30] }),
      node('0.3', 'AXLink', { title: 'Forgot username?' }),
      node('0.4', 'AXTextField', { title: 'Password', secure: true, frame: [100, 900, 300, 0] }),
      node('0.5', 'AXCheckBox', { title: 'Remember me' }),
      node('0.6', 'AXTextField', { title: 'Company code', frame: [100, 900, 300, 0] }),
      node('0.7', 'AXButton', { title: 'Sign in' }),
    ];
    for (const nodes of [base, base.map((n) => n.ref === '0.2' ? { ...n, frame: [100, 900, 300, 0] } : n)]) {
      const step = extractStep(snapshot(nodes));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Username', 'Password', 'Company code']);
      expect(step.controls.flatMap((c) => c.kind === 'button' && c.primary ? [c.label] : [])).toEqual(['Sign in']);
    }
  });

  it('selects the final action after trailing form options, not an intermediate send-code action', () => {
    const base = [
      node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Phone' }),
      node('0.2', 'AXTextField', { title: 'Verification code' }),
      node('0.3', 'AXButton', { title: 'Send code' }),
      node('0.4', 'AXCheckBox', { title: 'Remember me' }),
      node('0.5', 'AXPopUpButton', { title: 'Region', options: ['China', 'US'], value: 'China' }),
      node('0.6', 'AXButton', { title: 'Sign in' }),
      node('0.7', 'AXCheckBox', { title: 'Newsletter preference', frame: [100, 900, 200, 0] }),
      node('0.8', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
      node('0.9', 'AXButton', { title: 'Send', frame: [100, 900, 100, 0] }),
    ];
    const primary = (step: ReturnType<typeof extractStep>) =>
      step.controls.flatMap((c) => c.kind === 'button' && c.primary ? [c.label] : []);
    const step = extractStep(snapshot(base));
    expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Phone', 'Verification code']);
    expect(primary(step)).toEqual(['Sign in']);
    expect(primary(extractStep(snapshot([base[0], base[1], base[3]])))).toEqual(['Send code']);
  });

  it.each(['Verify phone number', 'Verify', 'Continue', 'Next', 'Send code'])(
    'keeps offscreen fields across the intermediate action %s',
    (action) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: action }),
        node('0.3', 'AXTextField', { title: 'Password', secure: true, frame: [100, 900, 300, 0] }),
        node('0.4', 'AXButton', { title: 'Sign in', frame: [100, 900, 100, 0] }),
        node('0.5', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
        node('0.6', 'AXButton', { title: 'Send', frame: [100, 900, 100, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Phone', 'Password']);
      expect(step.controls.flatMap((c) => c.kind === 'button' && c.primary ? [c.label] : [])).toEqual(['Sign in']);
    },
  );

  it('never exposes a silently truncated form as a complete step', () => {
    const nodes = Array.from({ length: 41 }, (_, i) => node(String(i), 'AXTextField', { title: `Key ${i}` }));
    for (const input of [snapshot(nodes, { bundleId: 'x' }), snapshot(nodes.slice(0, 2), { bundleId: 'x', truncated: true })]) {
      expect(() => extractStep(input)).toThrow('Incomplete form');
    }
  });

  it.each([
    { url: 'https://other.example/login', height: 100, warning: 'embedded-frame' },
    { url: 'https://other.example/login', height: 0, warning: 'embedded-frame' },
    { url: 'https://example.test/nested', height: 100, warning: undefined },
  ])('checks a planned password frame origin: %j', ({ url, height, warning }) => {
    const frame = [100, height ? 200 : 900, 400, height];
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXWebArea', { url, frame }),
      node('0.1.0', 'AXTextField', { title: 'Entry', frame }),
    ]));
    expect(step.source.warning).toBeUndefined();
    expect(applyFieldPlan(step, [{ label: 'Password', contentType: 'password', targets: [{ label: 'Entry' }] }])).toBe(true);
    expect(step.shown[0]).toMatchObject({ contentType: 'password' });
    expect(step.source.origin).toBe('https://example.test');
    expect(step.source.warning).toBe(warning);
  });

  it('never asks for a browser\'s address bar when its page cannot be read', () => {
    for (const [desc, placeholder] of [['地址和搜索栏', '问问 Google 或输入网址'], ['Address and search bar', 'Search Google or type a URL']]) {
      const step = extractStep(snapshot([node('0', 'AXTextField', { desc, placeholder, hasValue: true, frame: [40, 10, 600, 20] })]));
      expect(step).toMatchObject({ shown: [], controls: [], pageMissing: true });
    }
  });

  describe('which steps are a sign-in', () => {
    const page = (url: string, fields: NativeAxNode[], extra: NativeAxNode[] = []) =>
      snapshot([node('0', 'AXWebArea', { url, frame: [0, 60, 1200, 840] }), ...fields, ...extra]);
    const field = (label: string, extra: Partial<NativeAxNode> = {}) => node('0.1', 'AXTextField', { title: label, ...extra });

    it('counts a password or a one-time code on any page, and an account only where the page says it is a sign-in', () => {
      expect(extractStep(page('https://shop.example.com/pay', [field('Password', { secure: true })])).signIn).toBe(true);
      expect(extractStep(page('https://shop.example.com/pay', [field('Verification code')])).signIn).toBe(true);
      expect(extractStep(page('https://appstoreconnect.apple.com/login', [field('Email')])).signIn).toBe(true);
      expect(extractStep(page('file:///tmp/login.html', [field('Password', { secure: true })])).signIn).toBeUndefined();
      expect(extractStep(page('https://shop.example.com/pay', [field('Email')], [node('0.0', 'AXHeading', { title: 'Sign in to continue' })])).signIn).toBe(true);
    });

    it('leaves checkout and account-opening forms as forms', () => {
      for (const label of ['Email for receipt', 'Bank account number', 'Accounting code']) {
        expect(extractStep(page('https://shop.example.com/checkout', [field(label)])).signIn).toBeUndefined();
      }
    });

    it('reads login words and addresses as whole words, not pieces of other words', () => {
      const heading = (title: string) => [node('0.0', 'AXHeading', { title })];
      for (const text of ['Design inspiration', 'Catalog information', 'Plugin settings']) {
        expect(extractStep(page('https://shop.example.com/pay', [field('Email')], heading(text))).signIn).toBeUndefined();
      }
      for (const url of ['https://shop.example.com/authors/jane', 'https://shop.example.com/authorize-card', 'https://shop.example.com/accountability']) {
        expect(extractStep(page(url, [field('Email')])).signIn).toBeUndefined();
      }
      for (const url of ['https://login.example.com/', 'https://accounts.example.com/x', 'https://example.com/oauth2/start', 'https://example.com/user/sign-in']) {
        expect(extractStep(page(url, [field('Email')])).signIn).toBe(true);
      }
      expect(extractStep(page('https://shop.example.com/pay', [field('Email')], heading('请先登录'))).signIn).toBe(true);
    });

    it('keeps a browser page whose address is unknown as an ordinary form', () => {
      const noAddress = snapshot([node('0', 'AXWebArea', { frame: [0, 60, 1200, 840] }), field('Password', { secure: true })]);
      expect(extractStep(noAddress).signIn).toBeUndefined();
      expect(extractStep(snapshot([field('Password', { secure: true })], { app: 'Notes', bundleId: 'com.example.notes' })).signIn).toBe(true);
    });
  });

  it('keeps every control of a native window, which has no page to wait for', () => {
    const step = extractStep(snapshot([node('0', 'AXTextField', { title: 'Email' })], { app: 'Notes', bundleId: 'com.example.notes' }));
    expect(step.shown).toHaveLength(1);
    expect(step.pageMissing).toBeUndefined();
  });

  it('scopes a browser window to the page and maps a login form to standard fields', () => {
    const step = extractStep(snapshot([
      node('0', 'AXButton', { desc: 'Reload', frame: [10, 10, 20, 20] }),
      node('1', 'AXTextField', { desc: 'Address and search bar', frame: [40, 10, 600, 20] }),
      node('2', 'AXWebArea', { url: 'https://accounts.example.com/signin?x=1', frame: [0, 60, 1200, 840] }),
      node('2.0', 'AXHeading', { title: 'Sign in', frame: [100, 80, 300, 30] }),
      node('2.1', 'AXStaticText', { value: 'Email', frame: [100, 130, 60, 18] }),
      node('2.2', 'AXTextField', { frame: [100, 150, 300, 30], hasValue: false }),
      node('2.3', 'AXTextField', { subrole: 'AXSecureTextField', secure: true, title: 'Password', frame: [100, 200, 300, 30] }),
      node('2.4', 'AXLink', { title: 'Forgot password?', frame: [100, 240, 120, 18] }),
      node('2.5', 'AXButton', { title: 'Next', frame: [300, 280, 100, 30] }),
    ]));
    expect(step.source).toEqual({ app: 'Google Chrome', window: 'Sign in', origin: 'https://accounts.example.com' });
    const interactive = step.controls.filter((control) => control.kind !== 'note');
    expect(interactive.map((control) => [control.kind, control.label])).toEqual([
      ['text', 'Email'],
      ['text', 'Password'],
      ['button', 'Forgot password?'],
      ['button', 'Next'],
    ]);
    const [account, password, forgot, next] = interactive as any[];
    expect(account.contentType).toBe('username');
    expect(password.contentType).toBe('password');
    expect(forgot.link).toBe(true);
    expect(next.primary).toBe(true);
    expect(step.controls[0]).toEqual({ id: expect.any(String), kind: 'note', tone: 'heading', text: 'Sign in' });
    expect(step.hasSecure).toBe(true);
    expect(step.bindings.get(password.id)).toMatchObject({ kind: 'text', ref: '2.3', fp: expect.any(String), secure: true });
    expect(JSON.stringify(step.controls)).not.toContain('Address and search bar');
    expect(step.shown.map((control) => control.kind === 'text' && control.label)).toEqual(['Email', 'Password']);
  });

  it('reads a native app choice screen but shows the owner nothing on it', () => {
    const step = extractStep(snapshot([
      node('0', 'AXButton', { subrole: 'AXCloseButton', desc: 'close' }),
      node('1', 'AXRadioGroup', { desc: 'Login method' }),
      node('1.0', 'AXRadioButton', { title: 'Personal', checked: true }),
      node('1.1', 'AXRadioButton', { title: 'Enterprise SSO', checked: false }),
      node('2', 'AXPopUpButton', { title: 'Region', value: 'Global', options: ['Global', 'China'] }),
      node('3', 'AXCheckBox', { title: 'Remember me', checked: false }),
      node('4', 'AXButton', { title: 'Continue' }),
    ], { app: 'Cindy', bundleId: 'com.example.cindy' }));
    expect(step.source.origin).toBeUndefined();
    expect(step.controls.map((control) => control.kind)).toEqual(['choice', 'choice', 'toggle', 'button']);
    const [method, region, remember] = step.controls as any[];
    expect(method).toMatchObject({ label: 'Login method', selected: 'o0', options: [{ id: 'o0', label: 'Personal' }, { id: 'o1', label: 'Enterprise SSO' }] });
    expect(region).toMatchObject({ label: 'Region', selected: 'o0' });
    expect(remember).toMatchObject({ checked: false });
    expect(step.shown).toEqual([]);
    expect(step.bindings.get(method.id)).toBeUndefined();
  });

  it('ignores hidden nodes and app content web areas keep no origin', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'file:///Applications/App.app/index.html', frame: [0, 0, 1200, 900] }),
      node('0.0', 'AXTextField', { title: 'Org code', frame: [0, 0, 1, 0] }),
      node('0.1', 'AXTextField', { title: 'Organization', frame: [10, 10, 200, 30] }),
    ], { app: 'App', bundleId: 'com.example.app' }));
    expect(step.controls.map((control: any) => control.label)).toEqual(['Organization']);
    expect(step.source.origin).toBeUndefined();
  });

  it('reports filled fields without values and keeps signatures stable', () => {
    const nodes = [node('0', 'AXTextField', { title: 'Name', hasValue: true }), node('1', 'AXButton', { title: 'Save' })];
    const a = extractStep(snapshot(nodes, { bundleId: 'x' }));
    const b = extractStep(snapshot(nodes, { bundleId: 'x' }));
    expect(a.controls[0]).toMatchObject({ kind: 'text', filled: true });
    expect(a.signature).toBe(b.signature);
  });

  it('caps crowded screens but keeps inputs and the primary action', () => {
    const nodes: NativeAxNode[] = [];
    for (let i = 0; i < 60; i++) nodes.push(node(String(i), 'AXLink', { title: `Footer ${i}`, frame: [10, 10 + i, 50, 10] }));
    nodes.push(node('60', 'AXTextField', { title: 'Code', frame: [10, 700, 100, 30] }));
    nodes.push(node('61', 'AXButton', { title: 'Verify', frame: [10, 740, 100, 30] }));
    const step = extractStep(snapshot(nodes, { bundleId: 'x' }));
    expect(step.controls.length).toBeLessThanOrEqual(40);
    expect(step.controls.some((control) => control.kind === 'text' && control.contentType === 'one-time-code')).toBe(false);
    expect(step.controls.some((control) => control.kind === 'text' && control.label === 'Code')).toBe(true);
    expect(step.controls.some((control) => control.kind === 'button' && control.primary)).toBe(true);
    expect(step.bindings.size).toBe(step.controls.filter((control) => control.kind !== 'note').length);
  });

  it('turns alert text into error notes', () => {
    const step = extractStep(snapshot([
      node('0', 'AXStaticText', { value: 'Wrong password', alert: true }),
      node('1', 'AXTextField', { secure: true, title: 'Password' }),
    ], { bundleId: 'x' }));
    expect(step.controls[0]).toMatchObject({ kind: 'note', tone: 'error', text: 'Wrong password' });
    expect(step.shown.map((control) => control.kind)).toEqual(['note', 'text']);
  });

  it('recognizes Chinese submit buttons while preserving English word boundaries and ignoring links', () => {
    const primaryOf = (button: NativeAxNode) => extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '账号', frame: [100, 200, 300, 30] }),
      button,
    ])).controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []));

    for (const label of [
      '下一步', '继续', '登录', '登入', '登陆', '提交', '确认', '确定',
      '允许', '授权', '同意', '验证', '完成', '发送', '进入',
      '  登录  ', '登录账号', '登录GitHub', '发送验证码', 'Sign in', 'Submit',
    ]) {
      expect(primaryOf(node('0.2', 'AXButton', { title: label }))).toEqual([label.trim()]);
    }

    for (const label of ['NextGen', 'Confirming', 'LoginHelp', 'login_help', 'Donee', 'Agreement', 'Agreeing', '取消提交', '暂不登录', '拒绝授权']) {
      expect(primaryOf(node('0.2', 'AXButton', { title: label }))).toEqual([]);
    }

    for (const label of ['登录', '登录帮助', '确认协议']) {
      expect(primaryOf(node('0.2', 'AXLink', { title: label }))).toEqual([]);
    }
  });

  it.each(['登录', '提交', '确定', '确认'])(
    'splits a second offscreen form after Chinese submit button %s',
    (submitLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: '密码', secure: true, frame: [100, 900, 300, 0] }),
        node('0.3', 'AXButton', { title: submitLabel, frame: [100, 900, 120, 0] }),
        node('0.4', 'AXTextField', { title: '订阅邮箱', frame: [100, 900, 300, 0] }),
        node('0.5', 'AXButton', { title: '发送', frame: [420, 900, 80, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '密码']);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it.each(['发送验证码', '验证', '验证手机号', '继续', '下一步'])(
    'keeps offscreen fields across Chinese intermediate action %s',
    (action) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: action }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 900, 300, 0] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 900, 100, 0] }),
        node('0.5', 'AXTextField', { title: '订阅邮箱', frame: [100, 900, 300, 0] }),
        node('0.6', 'AXButton', { title: '发送', frame: [100, 900, 100, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '密码']);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
    },
  );

  it.each([
    ['发送验证码', '登录账号'],
    ['发送验证码', '提交表单'],
    ['发送验证码', '确认提交'],
    ['获取验证码', '登录账号'],
    ['重新发送', '登录账号'],
    ['发送验证码', '下一步'],
  ])(
    'prefers final Chinese submit action %s -> %s over send-code helper',
    (helperLabel, submitLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: '验证码', frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: helperLabel, frame: [420, 250, 120, 30] }),
        node('0.4', 'AXButton', { title: submitLabel, frame: [100, 310, 200, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it('splits a second offscreen form after suffixed Chinese submit button while keeping send-code helper as fallback alone', () => {
    const twoForms = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXTextField', { title: '验证码', frame: [100, 900, 300, 0] }),
      node('0.3', 'AXButton', { title: '发送验证码', frame: [420, 900, 120, 0] }),
      node('0.4', 'AXButton', { title: '登录账号', frame: [100, 900, 200, 0] }),
      node('0.5', 'AXTextField', { title: '订阅邮箱', frame: [100, 900, 300, 0] }),
      node('0.6', 'AXButton', { title: '发送', frame: [420, 900, 80, 0] }),
    ]));
    expect(twoForms.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码']);
    expect(twoForms.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录账号']);

    const sendOnly = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
    ]));
    expect(sendOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
  });

  it.each([
    ['Send message', 'Continue editing'],
    ['Send email', 'Continue editing'],
    ['发送消息', '继续编辑'],
    ['发送邮件', '继续编辑'],
  ])(
    'keeps legitimate suffixed send submit %s over secondary action %s',
    (sendLabel, secondaryLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/compose', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Message', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: sendLabel, frame: [100, 260, 140, 36] }),
        node('0.3', 'AXButton', { title: secondaryLabel, frame: [260, 260, 160, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([sendLabel]);
    },
  );

  it.each([
    ['Send code', 'Sign in to Example'],
    ['Send verification code', 'Continue'],
    ['Send SMS code', 'Next'],
    ['Send OTP', 'Verify account'],
    ['发送短信验证码', '登录账号'],
    ['发送校验码', '提交表单'],
    ['发送动态码', '确认提交'],
    ['发送确认码', '下一步'],
  ])(
    'treats code-sending helper %s as secondary to %s',
    (helperLabel, submitLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: 'Code', frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: helperLabel, frame: [420, 250, 140, 30] }),
        node('0.4', 'AXButton', { title: submitLabel, frame: [100, 310, 200, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it.each(['登录选项', '登录方式', '登录帮助', '登录设置', '登录说明', '登录协议', '确认协议', '授权说明', '登录其他账号'])(
    'keeps offscreen password field and final login button across Chinese auxiliary button %s',
    (auxLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '账号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: auxLabel, frame: [100, 250, 120, 30] }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 900, 300, 0] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 900, 120, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['账号', '密码']);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
    },
  );

  it('does not select non-submit Chinese option or info buttons as primary action', () => {
    for (const label of ['登录选项', '登录方式', '登录帮助', '登录设置', '登录说明', '登录协议', '确认协议', '授权说明']) {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '账号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: label, frame: [100, 250, 120, 30] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    }
  });

  it.each([
    ['Phone', 'Send code', 'Continue with password'],
    ['Email', 'Send verification code', 'Continue with password'],
    ['手机号', '发送验证码', '继续使用密码登录'],
  ])(
    'keeps code-sending submit %s -> %s on initial phone-only OTP step over alternate %s',
    (fieldLabel, sendLabel, alternateLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: fieldLabel, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: sendLabel, frame: [100, 260, 160, 36] }),
        node('0.3', 'AXButton', { title: alternateLabel, frame: [100, 310, 220, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([sendLabel]);
    },
  );

  it.each([
    ['同意用户协议并登录', '发送验证码', '手机号', '验证码'],
    ['同意隐私政策并注册', '发送验证码', '手机号', '验证码'],
    ['确认协议并提交', '发送验证码', '手机号', '验证码'],
    ['同意《用户协议》并继续', '发送验证码', '手机号', '验证码'],
    ['Accept terms and continue', 'Send code', 'Phone', 'Verification code'],
  ])(
    'preserves consent-and-submit button %s over code-sending helper %s',
    (submitLabel, helperLabel, accountLabel, codeLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: accountLabel, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: codeLabel, frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: helperLabel, frame: [420, 250, 140, 30] }),
        node('0.4', 'AXButton', { title: submitLabel, frame: [100, 310, 240, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it('leaves primary unset for Agree and sign in after Send code matching main', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 250, 300, 30] }),
      node('0.3', 'AXButton', { title: 'Send code', frame: [420, 250, 140, 30] }),
      node('0.4', 'AXButton', { title: 'Agree and sign in', frame: [100, 310, 240, 36] }),
    ]));
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
  });

  it('keeps Send code as primary for multiline or non-OTP Code editors while still demoting resend on single-line OTP steps', () => {
    const multilineOnly = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/paste', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextArea', { title: 'Code', frame: [100, 200, 400, 160] }),
      node('0.2', 'AXButton', { title: 'Send code', frame: [100, 380, 140, 36] }),
      node('0.3', 'AXButton', { title: 'Continue editing', frame: [260, 380, 160, 36] }),
    ]));
    expect(multilineOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

    const multilineWithEmail = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/paste', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Email', frame: [100, 150, 300, 30] }),
      node('0.2', 'AXTextArea', { title: 'Code', frame: [100, 200, 400, 160] }),
      node('0.3', 'AXButton', { title: 'Send code', frame: [100, 380, 140, 36] }),
      node('0.4', 'AXButton', { title: 'Continue editing', frame: [260, 380, 160, 36] }),
    ]));
    expect(multilineWithEmail.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

    const plainSingleCode = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/share', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Code', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send code', frame: [100, 260, 140, 36] }),
      node('0.3', 'AXButton', { title: 'Continue editing', frame: [260, 260, 160, 36] }),
    ]));
    expect(plainSingleCode.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

    const singleOtpStep = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '验证码', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
      node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 160, 36] }),
    ]));
    expect(singleOtpStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);
  });

  it.each([
    ['验证码', '发送验证码'],
    ['Verification code', 'Send code'],
    ['验证码', '发送'],
  ])(
    'leaves primary unset on OTP step %s when only send-code helper %s is present',
    (codeLabel, helperLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: codeLabel, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: helperLabel, frame: [420, 200, 120, 30] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    },
  );

  it('keeps offscreen OTP field 手机号 across inline bare send button 发送 -> 验证码 while keeping English Send as boundary', () => {
    const zh = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: '发送', frame: [420, 200, 80, 30] }),
      node('0.3', 'AXTextField', { title: '验证码', frame: [100, 900, 300, 0] }),
      node('0.4', 'AXButton', { title: '登录', frame: [100, 900, 120, 0] }),
      node('0.5', 'AXTextField', { title: '订阅邮箱', frame: [100, 900, 300, 0] }),
      node('0.6', 'AXButton', { title: '发送', frame: [420, 900, 80, 0] }),
    ]));
    expect(zh.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码']);
    expect(zh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

    const en = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send', frame: [420, 200, 80, 30] }),
      node('0.3', 'AXTextField', { title: 'Verification code', frame: [100, 900, 300, 0] }),
      node('0.4', 'AXButton', { title: 'Sign in', frame: [100, 900, 120, 0] }),
      node('0.5', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
      node('0.6', 'AXButton', { title: 'Send', frame: [420, 900, 80, 0] }),
    ]));
    expect(en.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Phone']);
    expect(en.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
  });

  it('still splits a separate offscreen OTP form after bare Send when the current form has no contact field', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/contact', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextArea', { title: 'Message', frame: [100, 200, 400, 120] }),
      node('0.2', 'AXButton', { title: 'Send', frame: [100, 340, 100, 36] }),
      node('0.3', 'AXTextField', { title: 'Verification code', frame: [100, 900, 300, 0] }),
      node('0.4', 'AXButton', { title: 'Confirm', frame: [100, 900, 120, 0] }),
    ]));
    expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Message']);
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
  });

  it('keeps offscreen password field across bare send helper placed after OTP input', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/register', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXTextField', { title: '验证码', frame: [100, 250, 300, 30] }),
      node('0.3', 'AXButton', { title: '发送', frame: [420, 250, 80, 30] }),
      node('0.4', 'AXTextField', { title: '密码', secure: true, frame: [100, 900, 300, 0] }),
      node('0.5', 'AXButton', { title: '确认提交', frame: [100, 900, 140, 0] }),
    ]));
    expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码', '密码']);
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['确认提交']);
  });

  it.each([
    ['手机号', '验证码', '发送验证码', '继续使用密码登录', '下一步'],
    ['Phone', 'Verification code', 'Send code', 'Continue with password', 'Next'],
  ])(
    'prefers exact continuation %s -> %s over suffixed alternate-login button',
    (phoneLabel, codeLabel, resendLabel, alternateLabel, nextLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: phoneLabel, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: codeLabel, frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: resendLabel, frame: [420, 250, 120, 30] }),
        node('0.4', 'AXButton', { title: alternateLabel, frame: [100, 310, 200, 36] }),
        node('0.5', 'AXButton', { title: nextLabel, frame: [100, 360, 140, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([nextLabel]);
    },
  );

  it('preserves final Send boundary and submit action on standalone OTP form before an offscreen newsletter form', () => {
    const standalone = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send', frame: [100, 250, 100, 36] }),
      node('0.3', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
      node('0.4', 'AXButton', { title: 'Submit', frame: [100, 900, 120, 0] }),
    ]));
    expect(standalone.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Verification code']);
    expect(standalone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

    const singleClickOnly = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send', frame: [100, 250, 100, 36] }),
    ]));
    expect(singleClickOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

    const withPhone = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXTextField', { title: '验证码', frame: [100, 250, 300, 30] }),
      node('0.3', 'AXButton', { title: '发送', frame: [420, 250, 80, 30] }),
      node('0.4', 'AXTextField', { title: '订阅邮箱', frame: [100, 900, 300, 0] }),
      node('0.5', 'AXButton', { title: '提交', frame: [100, 900, 120, 0] }),
    ]));
    expect(withPhone.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码']);
    expect(withPhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
  });

  it('preserves non-OTP suffixed Send submit over an exact secondary Continue button', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/compose', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextArea', { title: 'Message', frame: [100, 200, 400, 120] }),
      node('0.2', 'AXButton', { title: 'Send message', frame: [100, 340, 140, 36] }),
      node('0.3', 'AXButton', { title: 'Continue', frame: [260, 340, 120, 36] }),
    ]));
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send message']);
  });

  it.each([
    ['手机号', '验证码', '发送验证码', '下一步'],
    ['Phone', 'Verification code', 'Send code', 'Next'],
    ['Phone', 'Verification code', 'Send', 'Sign in'],
    ['Phone', 'Verification code', 'Send', 'Next'],
  ])(
    'recognizes masked OTP field %s / %s so %s does not beat %s',
    (phoneLabel, codeLabel, resendLabel, submitLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: phoneLabel, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: codeLabel, secure: true, frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: resendLabel, frame: [420, 250, 120, 30] }),
        node('0.4', 'AXButton', { title: submitLabel, frame: [100, 310, 140, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it('recognizes standalone masked OTP field with resend helper', () => {
    const withNext = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '验证码', secure: true, frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
      node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
    ]));
    expect(withNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

    const resendOnly = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: '验证码', secure: true, frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
    ]));
    expect(resendOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
  });

  it.each([
    ['验证码已发送至 138****0000', '验证码', false, '发送', '新密码', '确认提交'],
    ['验证码已发送至 138****0000', '验证码', true, '发送', '新密码', '确认提交'],
  ])(
    'keeps offscreen password field across inline bare send on code-only recovery form (%s / %s, secure=%s)',
    (hintText, codeLabel, secureCode, sendLabel, passwordLabel, submitLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
        node('0.0', 'AXStaticText', { value: hintText, frame: [100, 150, 320, 24] }),
        node('0.1', 'AXTextField', { title: codeLabel, secure: secureCode, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: sendLabel, frame: [420, 200, 80, 30] }),
        node('0.3', 'AXTextField', { title: passwordLabel, secure: true, frame: [100, 900, 300, 0] }),
        node('0.4', 'AXButton', { title: submitLabel, frame: [100, 900, 140, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual([codeLabel, passwordLabel]);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
    },
  );

  it('keeps bare English Send as a form boundary on code-only recovery form matching main', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
      node('0.0', 'AXStaticText', { value: 'Code sent to user@example.test', frame: [100, 150, 320, 24] }),
      node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send', frame: [420, 200, 80, 30] }),
      node('0.3', 'AXTextField', { title: 'New password', secure: true, frame: [100, 900, 300, 0] }),
      node('0.4', 'AXButton', { title: 'Confirm', frame: [100, 900, 140, 0] }),
    ]));
    expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Verification code']);
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
  });

  it.each([
    ['AXTextArea', 'Message', 'Send'],
    ['AXTextArea', '消息', '发送'],
    ['AXTextField', '评论', '发送'],
  ])(
    'selects bare send submit on chat or comment form (%s %s -> %s)',
    (role, fieldLabel, sendLabel) => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/chat', frame: [0, 60, 1200, 840] }),
        node('0.1', role, { title: fieldLabel, frame: [100, 200, 400, 120] }),
        node('0.2', 'AXButton', { title: sendLabel, frame: [100, 340, 100, 36] }),
      ]));
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([sendLabel]);
    },
  );

  it('prefers Next over Send code on standalone English OTP step', () => {
    const step = extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
      node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 200, 300, 30] }),
      node('0.2', 'AXButton', { title: 'Send code', frame: [420, 200, 120, 30] }),
      node('0.3', 'AXButton', { title: 'Next', frame: [100, 260, 140, 36] }),
    ]));
    expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);
  });
});

describe('contentTypeFor', () => {
  it.each([
    ['验证码', 'one-time-code'],
    ['Enter the 6-digit verification code', 'one-time-code'],
    ['Enter your 6-digit code', 'one-time-code'],
    ['Enter the 5-digit ZIP code', 'text'],
    ['Last 4 digits of your card', 'text'],
    ['邮箱', 'email'],
    ['手机号', 'tel'],
    ['用户名', 'username'],
    ['Company website URL', 'url'],
    ['Organization code', 'text'],
  ])('%s → %s', (label, expected) => {
    expect(contentTypeFor({ ref: '0', role: 'AXTextField', depth: 1, fp: '' }, label)).toBe(expected);
  });
});

describe('classifyOrigin', () => {
  it.each([
    ['https://login.example.com/a', true, { origin: 'https://login.example.com' }],
    ['http://login.example.com/a', true, { origin: 'http://login.example.com', warning: 'insecure' }],
    ['http://127.0.0.1:8080/', true, { origin: 'http://127.0.0.1:8080', warning: 'local-host' }],
    ['https://10.0.0.3/login', true, { origin: 'https://10.0.0.3', warning: 'ip-address' }],
    ['https://xn--pple-43d.com/', true, { origin: 'https://xn--pple-43d.com', warning: 'punycode' }],
    ['file:///tmp/a.html', true, { origin: 'file://', warning: 'local-file' }],
    ['file:///tmp/a.html', false, {}],
    ['app://index.html', false, {}],
  ])('%s', (url, browser, expected) => {
    expect(classifyOrigin(url, browser)).toEqual(expected);
  });
});

describe('logical field plans', () => {
  const codeStep = () => extractStep(snapshot([
    node('0', 'AXWebArea', { url: 'https://example.com/device' }),
    ...[0, 1, 2, 3, 5, 6, 7, 8].map((n) => node(`0.${n}`, 'AXTextField', { title: `User code ${n}` })),
  ]));
  const plan = [{ label: '授权码', contentType: 'one-time-code' as const,
    targets: [0, 1, 2, 3, 5, 6, 7, 8].map((n) => ({ label: `User code ${n}`, length: 1 })) }];
  it('shows one code and keeps all eight host bindings in the declared order', () => {
    const step = codeStep();
    expect(applyFieldPlan(step, plan)).toBe(true);
    expect(step.shown).toMatchObject([{ label: '授权码', contentType: 'one-time-code' }]);
    const binding = step.bindings.get(step.shown[0].id);
    expect(binding?.kind === 'text' && binding.segments?.map((s) => s.ref)).toEqual(['0.0','0.1','0.2','0.3','0.5','0.6','0.7','0.8']);
  });
  it('rejects incomplete, duplicate and ambiguous matches without changing the form', () => {
    for (const targets of [plan[0].targets.slice(1), [...plan[0].targets, plan[0].targets[0]], [{ label: 'missing', length: 8 }], plan[0].targets.map(({ label }) => ({ label }))]) {
      const step = codeStep();
      const before = JSON.stringify(step.shown);
      expect(applyFieldPlan(step, [{ ...plan[0], targets }])).toBe(false);
      expect(JSON.stringify(step.shown)).toBe(before);
    }
    const ambiguous = extractStep(snapshot([
      node('0', 'AXTextField', { title: 'Code' }), node('1', 'AXTextField', { title: 'Code' }),
    ], { bundleId: 'com.example.native' }));
    expect(applyFieldPlan(ambiguous, [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Code' }] }])).toBe(false);
    expect(ambiguous.shown).toHaveLength(2);
  });
  it('never downgrades a native password field to ordinary text', () => {
    const step = extractStep(snapshot([node('0', 'AXTextField', { title: 'Password', secure: true })], { bundleId: 'com.example.native' }));
    expect(applyFieldPlan(step, [{ label: '系统密码', contentType: 'text', targets: [{ label: 'Password' }] }])).toBe(true);
    expect(step.shown[0]).toMatchObject({ contentType: 'password' });
  });

  describe('on a page with other forms', () => {
    const page = (extra: NativeAxNode[] = []) => extractStep(snapshot([
      node('0', 'AXWebArea', { url: 'https://www.registrar.example/myaccount/login/', frame: [0, 60, 1200, 840] }),
      node('0.0', 'AXTextField', { subrole: 'AXSearchField', desc: 'Search the site', frame: [700, 70, 300, 30] }),
      node('0.1', 'AXLink', { title: 'Sign In', frame: [1050, 70, 80, 30] }),
      node('0.2', 'AXHeading', { title: 'Sign in to your account', frame: [100, 200, 400, 40] }),
      node('0.3', 'AXTextField', { title: 'Your username', desc: 'Your username', placeholder: 'Username', fp: 'user', frame: [100, 260, 300, 30] }),
      node('0.4', 'AXTextField', { title: 'Your password', desc: 'Your password', placeholder: 'Password', fp: 'pass', secure: true, frame: [100, 300, 300, 30] }),
      ...extra,
      node('0.6', 'AXLink', { title: 'Forgot password?', frame: [100, 340, 200, 20] }),
      node('0.7', 'AXButton', { title: 'Sign in', frame: [100, 380, 120, 36] }),
      node('0.8', 'AXHeading', { title: 'Newsletter', frame: [100, 1500, 300, 30] }),
      node('0.9', 'AXTextField', { placeholder: 'you@yours.com', fp: 'news', frame: [100, 1540, 300, 30] }),
      node('0.10', 'AXButton', { title: 'Send', frame: [420, 1540, 80, 30] }),
    ]));
    const plan = [
      { label: 'Account username', contentType: 'username' as const, targets: [{ label: 'Username' }] },
      { label: 'Account password', contentType: 'password' as const, targets: [{ label: 'Password' }] },
    ];

    it('asks only for the planned fields and confirms with that form\'s own button', () => {
      const step = page();
      expect(step.shown.map((c) => c.kind === 'text' && c.contentType)).toEqual(['username', 'password']);
      expect(applyFieldPlan(step, plan)).toBe(true);
      expect(step.shown).toMatchObject([
        { kind: 'text', label: 'Account username', contentType: 'username' },
        { kind: 'text', label: 'Account password', contentType: 'password' },
      ]);
      expect(step.signIn).toBe(true);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in']);
      expect([...step.bindings.values()].filter((b) => b.kind === 'text')).toHaveLength(4);
    });

    it('matches labels that differ only in case or spacing, never two fields', () => {
      const step = page();
      expect(applyFieldPlan(step, [
        { ...plan[0], targets: [{ label: ' your USERNAME ' }] }, { ...plan[1], targets: [{ label: 'Your password' }] },
      ])).toBe(true);
      expect(step.shown).toHaveLength(2);
      const twice = page([node('0.5', 'AXTextField', { desc: 'Backup', placeholder: 'username', fp: 'user2', frame: [100, 330, 300, 30] })]);
      expect(applyFieldPlan(twice, [{ ...plan[0], targets: [{ label: 'Username' }] }])).toBe(false);
    });

    it('keeps all discovered fields when a plan omits one across a recovery link or a toggle', () => {
      const step = page([
        node('0.4.1', 'AXCheckBox', { title: 'Remember me' }),
        node('0.5', 'AXTextField', { title: 'Company code', fp: 'company', frame: [100, 340, 300, 30] }),
      ]);
      expect(applyFieldPlan(step, plan)).toBe(false);
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Your username', 'Your password', 'Company code']);
      const recovery = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Username' }),
        node('0.2', 'AXLink', { title: 'Forgot username?' }),
        node('0.3', 'AXTextField', { title: 'Password', secure: true }),
        node('0.4', 'AXButton', { title: 'Sign in' }),
      ]));
      expect(applyFieldPlan(recovery, [plan[1]])).toBe(false);
      expect(recovery.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Username', 'Password']);
    });

    it('selects the submit action after the original last field, not the send-code button', () => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signin', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Phone' }),
        node('0.2', 'AXButton', { title: 'Send code' }),
        node('0.3', 'AXTextField', { title: 'Verification code', frame: [100, 900, 300, 0] }),
        node('0.4', 'AXButton', { title: 'Sign in', frame: [100, 900, 100, 0] }),
        node('0.5', 'AXTextField', { title: 'Newsletter', frame: [100, 900, 300, 0] }),
        node('0.6', 'AXButton', { title: 'Send', frame: [100, 900, 100, 0] }),
      ]));
      expect(applyFieldPlan(step, [
        { label: 'Phone number', contentType: 'text', targets: [{ label: 'Phone' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Verification code' }] },
      ])).toBe(true);
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Phone number', 'Code']);
      expect(step.controls.flatMap((c) => c.kind === 'button' && c.primary ? [c.label] : [])).toEqual(['Sign in']);
    });

    it('recomputes primary action after applying an OTP field plan over a send-code helper', () => {
      const withNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Code 1', frame: [100, 200, 60, 30] }),
        node('0.2', 'AXTextField', { title: 'Code 2', frame: [180, 200, 60, 30] }),
        node('0.3', 'AXButton', { title: '发送验证码', frame: [260, 200, 120, 30] }),
        node('0.4', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
      ]));
      const otpPlan = [{
        label: 'Code',
        contentType: 'one-time-code' as const,
        targets: [{ label: 'Code 1', length: 3 }, { label: 'Code 2', length: 3 }],
      }];
      expect(applyFieldPlan(withNext, otpPlan)).toBe(true);
      expect(withNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const resendOnly = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Code 1', frame: [100, 200, 60, 30] }),
        node('0.2', 'AXTextField', { title: 'Code 2', frame: [180, 200, 60, 30] }),
        node('0.3', 'AXButton', { title: '发送验证码', frame: [260, 200, 120, 30] }),
      ]));
      expect(applyFieldPlan(resendOnly, otpPlan)).toBe(true);
      expect(resendOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    });

    it.each([
      ['验证码', '发送验证码', '下一步'],
      ['Verification code', 'Send code', 'Next'],
    ])(
      'preserves masked OTP semantics after applyFieldPlan renames %s to bare Code (%s / %s)',
      (origLabel, resendLabel, nextLabel) => {
        const withNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: origLabel, secure: true, frame: [100, 200, 300, 30] }),
          node('0.2', 'AXButton', { title: resendLabel, frame: [420, 200, 120, 30] }),
          node('0.3', 'AXButton', { title: nextLabel, frame: [100, 260, 140, 36] }),
        ]));
        expect(applyFieldPlan(withNext, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: origLabel }],
        }])).toBe(true);
        expect(withNext.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'password' }]);
        expect(withNext.hasSecure).toBe(true);
        expect(withNext.bindings.get(withNext.shown[0].id)).toMatchObject({ kind: 'text', secure: true, nativeSecure: true });
        expect(withNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([nextLabel]);

        const textTypedPlan = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: origLabel, secure: true, frame: [100, 200, 300, 30] }),
          node('0.2', 'AXButton', { title: resendLabel, frame: [420, 200, 120, 30] }),
          node('0.3', 'AXButton', { title: nextLabel, frame: [100, 260, 140, 36] }),
        ]));
        expect(applyFieldPlan(textTypedPlan, [{
          label: 'Code',
          contentType: 'text',
          targets: [{ label: origLabel }],
        }])).toBe(true);
        expect(textTypedPlan.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'password' }]);
        expect(textTypedPlan.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([nextLabel]);

        const resendOnly = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: origLabel, secure: true, frame: [100, 200, 300, 30] }),
          node('0.2', 'AXButton', { title: resendLabel, frame: [420, 200, 120, 30] }),
        ]));
        expect(applyFieldPlan(resendOnly, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: origLabel }],
        }])).toBe(true);
        expect(resendOnly.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'password' }]);
        expect(resendOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      },
    );

    it('treats a masked field without OTP wording as OTP when the plan declares one-time-code while preserving security and signature', () => {
      const withNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Passcode', secure: true, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
      ]));
      const baseline = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Code', secure: true, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
      ]));
      expect(applyFieldPlan(withNext, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: 'Passcode' }],
      }])).toBe(true);
      expect(withNext.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'password' }]);
      expect(withNext.hasSecure).toBe(true);
      expect(withNext.bindings.get(withNext.shown[0].id)).toMatchObject({ kind: 'text', secure: true, nativeSecure: true });
      expect(withNext.signature).toBe(baseline.signature);
      expect(withNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const resendOnly = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Passcode', secure: true, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
      ]));
      expect(applyFieldPlan(resendOnly, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: 'Passcode' }],
      }])).toBe(true);
      expect(resendOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      const embedded = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXWebArea', { url: 'https://other.example/otp', frame: [100, 180, 400, 100] }),
        node('0.1.1', 'AXTextField', { title: 'Passcode', secure: true, frame: [120, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
      ]));
      expect(applyFieldPlan(embedded, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: 'Passcode' }],
      }])).toBe(true);
      expect(embedded.source.warning).toBe('embedded-frame');
      expect(embedded.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);
    });

    it('keeps plain OTP, phone-plus-OTP, and ordinary password field plans consistent', () => {
      const plainOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 200, 120, 30] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 260, 140, 36] }),
      ]));
      expect(applyFieldPlan(plainOtp, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: '验证码' }],
      }])).toBe(true);
      expect(plainOtp.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'one-time-code' }]);
      expect(plainOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const withPhone = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 200, 300, 30] }),
        node('0.2', 'AXTextField', { title: '验证码', secure: true, frame: [100, 250, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送验证码', frame: [420, 250, 120, 30] }),
        node('0.4', 'AXButton', { title: '下一步', frame: [100, 310, 140, 36] }),
      ]));
      expect(applyFieldPlan(withPhone, [
        { label: 'Phone number', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
      ])).toBe(true);
      expect(withPhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const passwordAsCode = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/share', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Password', secure: true, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send code', frame: [100, 260, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue editing', frame: [260, 260, 160, 36] }),
      ]));
      expect(applyFieldPlan(passwordAsCode, [{
        label: 'Code',
        contentType: 'text',
        targets: [{ label: 'Password' }],
      }])).toBe(true);
      expect(passwordAsCode.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'password' }]);
      expect(passwordAsCode.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

      const ordinaryPassword = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Password', secure: true, frame: [100, 200, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Sign in', frame: [100, 260, 140, 36] }),
      ]));
      expect(applyFieldPlan(ordinaryPassword, [{
        label: 'Password',
        contentType: 'password',
        targets: [{ label: 'Password' }],
      }])).toBe(true);
      expect(ordinaryPassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in']);
    });

    it('preserves uncapped form boundaries when applyFieldPlan recomputes primary action over INPUT_HANDOFF_MAX_CONTROLS', () => {
      const navLinks = (count: number) => Array.from({ length: count }, (_, i) =>
        node(`0.${i + 1}`, 'AXLink', { title: `Nav ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));

      for (const linkCount of [36, 37]) {
        const english = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          ...navLinks(linkCount),
          node('0.100', 'AXTextField', { title: 'Verification code', frame: [200, 300, 300, 30] }),
          node('0.101', 'AXButton', { title: 'Send', frame: [520, 300, 80, 30] }),
          node('0.102', 'AXTextField', { title: 'Newsletter', frame: [200, 2500, 300, 30] }),
          node('0.103', 'AXButton', { title: 'Submit', frame: [520, 2500, 80, 30] }),
        ]));
        expect(english.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
        expect(applyFieldPlan(english, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: 'Verification code' }],
        }])).toBe(true);
        expect(english.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'one-time-code' }]);
        expect(english.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
      }

      const chineseReturn = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        ...navLinks(37),
        node('0.100', 'AXTextField', { title: '验证码', frame: [200, 300, 300, 30] }),
        node('0.101', 'AXButton', { title: '发送', frame: [520, 300, 120, 30] }),
        node('0.102', 'AXTextField', { title: '订阅邮箱', frame: [200, 2500, 300, 30] }),
        node('0.103', 'AXButton', { title: '提交', frame: [520, 2500, 80, 30] }),
      ]));
      expect(applyFieldPlan(chineseReturn, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: '验证码' }],
      }])).toBe(true);
      expect(chineseReturn.shown).toMatchObject([{ kind: 'text', label: 'Code', contentType: 'one-time-code' }]);
      expect(chineseReturn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      const chineseWithNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        ...navLinks(37),
        node('0.100', 'AXTextField', { title: '验证码', secure: true, frame: [200, 300, 300, 30] }),
        node('0.101', 'AXButton', { title: '发送验证码', frame: [520, 300, 120, 30] }),
        node('0.102', 'AXButton', { title: '下一步', frame: [200, 360, 120, 36] }),
      ]));
      expect(applyFieldPlan(chineseWithNext, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: '验证码' }],
      }])).toBe(true);
      expect(chineseWithNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const chineseWithLoginAndOffscreen = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        ...navLinks(37),
        node('0.100', 'AXTextField', { title: '验证码', secure: true, frame: [200, 300, 300, 30] }),
        node('0.101', 'AXButton', { title: '发送验证码', frame: [520, 300, 120, 30] }),
        node('0.102', 'AXButton', { title: '登录', frame: [200, 360, 120, 36] }),
        node('0.103', 'AXTextField', { title: '订阅邮箱', frame: [200, 2500, 300, 30] }),
        node('0.104', 'AXButton', { title: '提交', frame: [520, 2500, 80, 30] }),
      ]));
      expect(applyFieldPlan(chineseWithLoginAndOffscreen, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: '验证码' }],
      }])).toBe(true);
      expect(chineseWithLoginAndOffscreen.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const extraButtons = Array.from({ length: 38 }, (_, i) =>
        node(`0.b${i + 1}`, 'AXButton', { title: `Action ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));
      const cappedOutPrimary = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        ...extraButtons,
        node('0.100', 'AXTextField', { title: 'Code 1', frame: [200, 300, 60, 30] }),
        node('0.101', 'AXTextField', { title: 'Code 2', frame: [280, 300, 60, 30] }),
        node('0.102', 'AXButton', { title: 'Send code', frame: [360, 300, 120, 30] }),
        node('0.103', 'AXButton', { title: 'Next', frame: [200, 360, 120, 36] }),
      ]));
      expect(cappedOutPrimary.controls.some((c) => c.kind === 'button' && c.label === 'Next')).toBe(false);
      expect(applyFieldPlan(cappedOutPrimary, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: 'Code 1', length: 3 }, { label: 'Code 2', length: 3 }],
      }])).toBe(true);
      const nextPrimary = cappedOutPrimary.controls.find((c) => c.kind === 'button' && c.primary);
      expect(nextPrimary?.kind === 'button' ? nextPrimary.label : undefined).toBe('Next');
      expect(nextPrimary ? cappedOutPrimary.bindings.has(nextPrimary.id) : false).toBe(true);
      expect(cappedOutPrimary.controls.length).toBeLessThanOrEqual(40);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps bare Send boundary before an offscreen nested AXWebArea (%s) across extractStep, applyFieldPlan, and capping',
      (iframeUrl) => {
        const navLinks = Array.from({ length: 37 }, (_, i) =>
          node(`0.n${i + 1}`, 'AXLink', { title: `Nav ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));

        const english = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextArea', { title: 'Message', frame: [100, 150, 300, 60] }),
          node('0.3', 'AXButton', { title: 'Send', frame: [100, 230, 140, 36] }),
          node('0.4', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 2000, 600, 300] }),
          node('0.4.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [100, 2020, 300, 30] }),
          node('0.4.2', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 2070, 140, 36] }),
        ]));
        expect(english.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Email', 'Message']);
        expect(english.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
        expect(applyFieldPlan(english, [
          { label: 'Contact email', contentType: 'text', targets: [{ label: 'Email' }] },
          { label: 'Body', contentType: 'text', targets: [{ label: 'Message' }] },
        ])).toBe(true);
        expect(english.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

        const chinese = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [100, 160, 140, 36] }),
          node('0.4', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 2000, 600, 300] }),
          node('0.4.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 2020, 300, 30] }),
          node('0.4.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 2070, 140, 36] }),
        ]));
        expect(chinese.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号']);
        expect(chinese.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);
        expect(applyFieldPlan(chinese, [
          { label: 'Phone', contentType: 'text', targets: [{ label: '手机号' }] },
        ])).toBe(true);
        expect(chinese.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

        const capped = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          ...navLinks,
          node('0.100', 'AXTextField', { title: 'Email', frame: [200, 100, 300, 30] }),
          node('0.101', 'AXTextArea', { title: 'Message', frame: [200, 150, 300, 60] }),
          node('0.102', 'AXButton', { title: 'Send', frame: [200, 230, 140, 36] }),
          node('0.200', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 2000, 600, 300] }),
          node('0.200.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [200, 2020, 300, 30] }),
          node('0.200.2', 'AXButton', { title: 'Confirm', depth: 3, frame: [200, 2070, 140, 36] }),
        ]));
        expect(capped.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Email', 'Message']);
        expect(capped.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
        expect(applyFieldPlan(capped, [
          { label: 'Contact email', contentType: 'text', targets: [{ label: 'Email' }] },
          { label: 'Body', contentType: 'text', targets: [{ label: 'Message' }] },
        ])).toBe(true);
        expect(capped.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
      },
    );

    it('still keeps an inline bare send helper when the entire OTP form lives inside the same nested AXWebArea', () => {
      const step = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/host', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXWebArea', { url: 'https://auth.example.test/login', depth: 2, frame: [100, 100, 600, 700] }),
        node('0.1.1', 'AXTextField', { title: '手机号', depth: 3, frame: [140, 200, 300, 30] }),
        node('0.1.2', 'AXButton', { title: '发送', depth: 3, frame: [460, 200, 80, 30] }),
        node('0.1.3', 'AXTextField', { title: '验证码', depth: 3, frame: [140, 900, 300, 0] }),
        node('0.1.4', 'AXButton', { title: '登录', depth: 3, frame: [140, 900, 120, 0] }),
      ]));
      expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码']);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
      expect(applyFieldPlan(step, [
        { label: 'Phone', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
      ])).toBe(true);
      expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
    });

    it.each([
      '登录其他账号',
      '登录其它账号',
      '登录另一个账号',
      '登录已有账号',
      '继续使用其他账号',
    ])(
      'excludes Chinese account-switch button %s with and without Next or OTP field',
      (switchLabel) => {
        const phoneWithNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: switchLabel, frame: [100, 150, 160, 36] }),
          node('0.3', 'AXButton', { title: '下一步', frame: [100, 200, 140, 36] }),
        ]));
        expect(phoneWithNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

        const phoneOnlySwitch = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: switchLabel, frame: [100, 150, 160, 36] }),
        ]));
        expect(phoneOnlySwitch.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

        const otpWithNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送验证码', frame: [420, 150, 120, 30] }),
          node('0.4', 'AXButton', { title: switchLabel, frame: [100, 200, 160, 36] }),
          node('0.5', 'AXButton', { title: '下一步', frame: [100, 250, 140, 36] }),
        ]));
        expect(otpWithNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

        const otpOnlySwitch = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送验证码', frame: [420, 150, 120, 30] }),
          node('0.4', 'AXButton', { title: switchLabel, frame: [100, 200, 160, 36] }),
        ]));
        expect(otpOnlySwitch.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      },
    );

    it('prefers exact Chinese continuation over suffixed Chinese button without OTP while preserving normal submits and English main behavior', () => {
      const chineseExact = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '继续使用密码登录', frame: [100, 150, 180, 36] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 200, 140, 36] }),
      ]));
      expect(chineseExact.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      for (const label of ['登录账号', '登录系统']) {
        const normalSubmit = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: label, frame: [100, 150, 140, 36] }),
        ]));
        expect(normalSubmit.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([label]);
      }

      const englishMain = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Sign in with another account', frame: [100, 150, 220, 36] }),
        node('0.3', 'AXButton', { title: 'Next', frame: [100, 200, 140, 36] }),
      ]));
      expect(englishMain.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in with another account']);
    });

    it.each([
      {
        name: 'Email / Message(multiline) / Send',
        fields: [
          { role: 'AXTextField', title: 'Email' },
          { role: 'AXTextArea', title: 'Message' },
        ],
        sendLabel: 'Send',
        offCode: 'Verification code',
        offSubmit: 'Confirm',
      },
      {
        name: 'Message(multiline) / Email / Send',
        fields: [
          { role: 'AXTextArea', title: 'Message' },
          { role: 'AXTextField', title: 'Email' },
        ],
        sendLabel: 'Send',
        offCode: 'Verification code',
        offSubmit: 'Confirm',
      },
      {
        name: 'Email / Subject / Send',
        fields: [
          { role: 'AXTextField', title: 'Email' },
          { role: 'AXTextField', title: 'Subject' },
        ],
        sendLabel: 'Send',
        offCode: 'Verification code',
        offSubmit: 'Confirm',
      },
      {
        name: '邮箱 / 留言(multiline) / 发送',
        fields: [
          { role: 'AXTextField', title: '邮箱' },
          { role: 'AXTextArea', title: '留言' },
        ],
        sendLabel: '发送',
        offCode: '验证码',
        offSubmit: '确认',
      },
    ])(
      'keeps same-document Send boundary before offscreen OTP form for $name across extractStep, applyFieldPlan, and capping',
      ({ fields, sendLabel, offCode, offSubmit }) => {
        const navLinks = Array.from({ length: 37 }, (_, i) =>
          node(`0.n${i + 1}`, 'AXLink', { title: `Nav ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));
        for (const extra of [[], navLinks]) {
          const step = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
            ...extra,
            ...fields.map((f, i) => node(`0.1.${i + 1}`, f.role, { title: f.title, depth: 2, frame: [100, 110 + i * 50, 300, 30] })),
            node('0.1.9', 'AXButton', { title: sendLabel, depth: 2, frame: [100, 230, 140, 36] }),
            node('0.2.1', 'AXTextField', { title: offCode, depth: 2, frame: [100, 2000, 300, 30] }),
            node('0.2.2', 'AXButton', { title: offSubmit, depth: 2, frame: [100, 2050, 140, 36] }),
          ]));
          expect(step.shown.map((c) => c.kind === 'text' && c.label)).toEqual(fields.map((f) => f.title));
          expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([sendLabel]);
          expect(applyFieldPlan(step, fields.map((f, i) => ({
            label: `Field ${i + 1}`,
            contentType: i === 1 ? 'username' : 'text',
            targets: [{ label: f.title }],
          })))).toBe(true);
          expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([sendLabel]);
        }
      },
    );

    it('keeps inline bare send nonterminal for phone, name-plus-phone, and phone-plus-password OTP forms before and after applyFieldPlan', () => {
      const phoneOnly = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 120, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 120, 80, 30] }),
        node('0.3', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 2050, 140, 36] }),
      ]));
      expect(phoneOnly.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '验证码']);
      expect(phoneOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
      expect(applyFieldPlan(phoneOnly, [
        { label: 'Phone', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
      ])).toBe(true);
      expect(phoneOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const namePhone = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signup', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '姓名', frame: [100, 120, 300, 30] }),
        node('0.2', 'AXTextField', { title: '手机号', frame: [100, 170, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 170, 80, 30] }),
        node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXButton', { title: '提交', frame: [100, 2050, 140, 36] }),
      ]));
      expect(namePhone.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['姓名', '手机号', '验证码']);
      expect(namePhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['提交']);
      expect(applyFieldPlan(namePhone, [
        { label: 'Name', contentType: 'text', targets: [{ label: '姓名' }] },
        { label: 'Phone', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
      ])).toBe(true);
      expect(namePhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['提交']);

      const phonePassword = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/register', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 120, 300, 30] }),
        node('0.2', 'AXTextField', { title: '密码', secure: true, frame: [100, 170, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 170, 80, 30] }),
        node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXButton', { title: '注册', frame: [100, 2050, 140, 36] }),
      ]));
      expect(phonePassword.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['手机号', '密码', '验证码']);
      expect(phonePassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      expect(applyFieldPlan(phonePassword, [
        { label: 'Phone', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: 'Password', contentType: 'password', targets: [{ label: '密码' }] },
        { label: 'Code', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
      ])).toBe(true);
      expect(phonePassword.shown.map((c) => c.kind === 'text' && c.label)).toEqual(['Phone', 'Password', 'Code']);
      expect(phonePassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    });

    it('scopes OTP hints to each original form when an earlier form has an email field', () => {
      const twoVisibleFormsEn = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/share', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Submit', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: 'Code', frame: [100, 220, 300, 30] }),
        node('0.4', 'AXButton', { title: 'Send code', frame: [100, 270, 140, 36] }),
        node('0.5', 'AXButton', { title: 'Continue editing', frame: [260, 270, 160, 36] }),
      ]));
      expect(twoVisibleFormsEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);
      expect(applyFieldPlan(twoVisibleFormsEn, [
        { label: 'Email', contentType: 'text', targets: [{ label: 'Email' }] },
        { label: 'Code', contentType: 'text', targets: [{ label: 'Code' }] },
      ])).toBe(true);
      expect(twoVisibleFormsEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

      const twoVisibleFormsZh = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/share', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '邮箱', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '提交', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '口令', frame: [100, 220, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送验证码', frame: [100, 270, 140, 36] }),
        node('0.5', 'AXButton', { title: '继续编辑', frame: [260, 270, 160, 36] }),
      ]));
      expect(twoVisibleFormsZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
      expect(applyFieldPlan(twoVisibleFormsZh, [
        { label: '邮箱', contentType: 'text', targets: [{ label: '邮箱' }] },
        { label: '口令', contentType: 'text', targets: [{ label: '口令' }] },
      ])).toBe(true);
      expect(twoVisibleFormsZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
    });

    it('preserves interleaved-button boundaries when merging split OTP controls and keeps identity plans stable', () => {
      const interleavedEn = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Code 1', frame: [100, 100, 60, 30] }),
        node('0.2', 'AXButton', { title: 'Continue with password', frame: [100, 150, 220, 36] }),
        node('0.3', 'AXTextField', { title: 'Code 2', frame: [180, 100, 60, 30] }),
        node('0.4', 'AXButton', { title: 'Verify code', frame: [100, 220, 140, 36] }),
      ]));
      expect(interleavedEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Verify code']);
      expect(applyFieldPlan(interleavedEn, [{
        label: 'Code',
        contentType: 'one-time-code',
        targets: [{ label: 'Code 1', length: 1 }, { label: 'Code 2', length: 1 }],
      }])).toBe(true);
      expect(interleavedEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Verify code']);
      expect(applyFieldPlan(interleavedEn, [{
        label: 'OTP',
        contentType: 'one-time-code',
        targets: [{ label: 'Code' }],
      }])).toBe(true);
      expect(interleavedEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Verify code']);

      const interleavedZh = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码 1', frame: [100, 100, 60, 30] }),
        node('0.2', 'AXButton', { title: '继续使用密码登录', frame: [100, 150, 220, 36] }),
        node('0.3', 'AXTextField', { title: '验证码 2', frame: [180, 100, 60, 30] }),
        node('0.4', 'AXButton', { title: '验证并登录', frame: [100, 220, 140, 36] }),
      ]));
      expect(interleavedZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['验证并登录']);
      expect(applyFieldPlan(interleavedZh, [{
        label: '验证码',
        contentType: 'one-time-code',
        targets: [{ label: '验证码 1', length: 1 }, { label: '验证码 2', length: 1 }],
      }])).toBe(true);
      expect(interleavedZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['验证并登录']);

      const identitySteps = [
        snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送验证码', frame: [420, 150, 120, 30] }),
          node('0.4', 'AXButton', { title: '下一步', frame: [100, 200, 140, 36] }),
        ]),
        snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '验证码', secure: true, frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 100, 120, 30] }),
          node('0.3', 'AXButton', { title: '下一步', frame: [100, 160, 140, 36] }),
        ]),
      ];
      for (const snap of identitySteps) {
        const step = extractStep(snap);
        const beforePrimary = step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []));
        const identityPlan = step.shown.flatMap((c) => (c.kind === 'text' ? [{
          label: c.label,
          contentType: (c.contentType === 'password' || c.contentType === 'one-time-code' || c.contentType === 'username'
            ? c.contentType
            : 'text') as 'text' | 'username' | 'password' | 'one-time-code',
          targets: [{ label: c.label }],
        }] : []));
        expect(applyFieldPlan(step, identityPlan)).toBe(true);
        expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(beforePrimary);
      }
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'scopes OTP and contact context to the active web area (%s) while keeping embedded OTP inputs working',
      (iframeUrl) => {
        for (const verifyButton of ['Verify', 'Continue', 'Next']) {
          const enPhone = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 80, 600, 150] }),
            node('0.1.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [100, 100, 300, 30] }),
            node('0.1.2', 'AXButton', { title: verifyButton, depth: 3, frame: [100, 150, 140, 36] }),
            node('0.2', 'AXTextField', { title: 'Phone', frame: [100, 300, 300, 30] }),
            node('0.3', 'AXButton', { title: 'Send code', frame: [100, 350, 140, 36] }),
            node('0.4', 'AXButton', { title: 'Continue with password', frame: [100, 400, 220, 36] }),
          ]));
          expect(enPhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);
          expect(applyFieldPlan(enPhone, [
            { label: 'OTP', contentType: 'text', targets: [{ label: 'Verification code' }] },
            { label: 'Phone', contentType: 'text', targets: [{ label: 'Phone' }] },
          ])).toBe(true);
          expect(enPhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);
        }

        for (const verifyButton of ['验证', '下一步']) {
          const zhPhone = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 80, 600, 150] }),
            node('0.1.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 100, 300, 30] }),
            node('0.1.2', 'AXButton', { title: verifyButton, depth: 3, frame: [100, 150, 140, 36] }),
            node('0.2', 'AXTextField', { title: '手机号', frame: [100, 300, 300, 30] }),
            node('0.3', 'AXButton', { title: '发送验证码', frame: [100, 350, 140, 36] }),
            node('0.4', 'AXButton', { title: '继续使用密码登录', frame: [100, 400, 220, 36] }),
          ]));
          expect(zhPhone.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
        }

        const promoEmailIframe = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 80, 600, 150] }),
          node('0.1.1', 'AXTextField', { title: 'Email', depth: 3, frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Code', frame: [100, 300, 300, 30] }),
          node('0.3', 'AXButton', { title: 'Send code', frame: [100, 350, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Next', frame: [100, 400, 140, 36] }),
        ]));
        expect(promoEmailIframe.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

        const embeddedOtpZh = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 50] }),
          node('0.2.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 160, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送验证码', frame: [100, 250, 140, 36] }),
          node('0.4', 'AXButton', { title: '登录', frame: [100, 300, 140, 36] }),
        ]));
        expect(embeddedOtpZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const embeddedOtpEn = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 50] }),
          node('0.2.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [100, 160, 300, 30] }),
          node('0.3', 'AXButton', { title: 'Send code', frame: [100, 250, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Next', frame: [100, 300, 140, 36] }),
        ]));
        expect(embeddedOtpEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);

        const standaloneOtpZh = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 50] }),
          node('0.1.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 160, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送验证码', frame: [100, 250, 140, 36] }),
          node('0.3', 'AXButton', { title: '下一步', frame: [100, 300, 140, 36] }),
        ]));
        expect(standaloneOtpZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

        const standaloneOtpEn = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 50] }),
          node('0.1.1', 'AXTextField', { title: 'Verification code', depth: 3, frame: [100, 160, 300, 30] }),
          node('0.2', 'AXButton', { title: 'Send code', frame: [100, 250, 140, 36] }),
          node('0.3', 'AXButton', { title: 'Next', frame: [100, 300, 140, 36] }),
        ]));
        expect(standaloneOtpEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);
      },
    );

    it('starts a new form context on the same page when a contact field follows an OTP step submit button', () => {
      const samePageEn = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Verify', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: 'Phone', frame: [100, 300, 300, 30] }),
        node('0.4', 'AXButton', { title: 'Send code', frame: [100, 350, 140, 36] }),
        node('0.5', 'AXButton', { title: 'Continue with password', frame: [100, 400, 220, 36] }),
      ]));
      expect(samePageEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

      const samePageZh = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '验证', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '手机号', frame: [100, 300, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送验证码', frame: [100, 350, 140, 36] }),
        node('0.5', 'AXButton', { title: '继续使用密码登录', frame: [100, 400, 220, 36] }),
      ]));
      expect(samePageZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);

      const phoneSendCodeOtpLogin = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [420, 100, 120, 30] }),
        node('0.3', 'AXTextField', { title: '验证码', frame: [100, 160, 300, 30] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 220, 140, 36] }),
      ]));
      expect(phoneSendCodeOtpLogin.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const twoFormsSend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 250, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 300, 140, 36] }),
      ]));
      expect(twoFormsSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

      const twoFormsNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '下一步', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '手机号', frame: [100, 250, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 300, 140, 36] }),
      ]));
      expect(twoFormsNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);
    });

    it('looks past same-area password fields after inline bare send before ending an OTP form', () => {
      const phoneSendOffscreenPwdOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 120, 30] }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2060, 300, 30] }),
        node('0.5', 'AXButton', { title: '登录', frame: [100, 2120, 140, 36] }),
      ]));
      expect(phoneSendOffscreenPwdOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '密码', '验证码']);
      expect(phoneSendOffscreenPwdOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const nameSendOffscreenPwd = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '姓名', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [100, 150, 120, 36] }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 2000, 300, 30] }),
      ]));
      expect(nameSendOffscreenPwd.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['姓名']);
      expect(nameSendOffscreenPwd.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

      const phoneSendOffscreenPwdNoOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [100, 150, 120, 36] }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
      ]));
      expect(phoneSendOffscreenPwdNoOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '密码']);
      expect(phoneSendOffscreenPwdNoOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const phoneSendOffscreenNameOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [100, 150, 120, 36] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2060, 300, 30] }),
        node('0.5', 'AXButton', { title: '登录', frame: [100, 2120, 140, 36] }),
      ]));
      expect(phoneSendOffscreenNameOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '姓名', '验证码']);
      expect(phoneSendOffscreenNameOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps foreign web area buttons from clearing main-page OTP context (%s)',
      (iframeUrl) => {
        for (const foreignButton of ['Confirm', '确认', 'Submit']) {
          const resetZh = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
            node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
            node('0.3.1', 'AXButton', { title: foreignButton, depth: 3, frame: [100, 220, 140, 36] }),
            node('0.4', 'AXTextField', { title: '新密码', secure: true, frame: [100, 300, 300, 30] }),
            node('0.5', 'AXButton', { title: '发送验证码', frame: [100, 350, 140, 36] }),
          ]));
          expect(resetZh.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
        }

        const resetEn = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 220, 140, 36] }),
          node('0.4', 'AXTextField', { title: 'New password', secure: true, frame: [100, 300, 300, 30] }),
          node('0.5', 'AXButton', { title: 'Send code', frame: [100, 350, 140, 36] }),
          node('0.6', 'AXButton', { title: 'Reset password', frame: [100, 400, 180, 36] }),
        ]));
        expect(resetEn.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'checks both last-field and button web areas for OTP context when an iframe field is last (%s)',
      (iframeUrl) => {
        for (const sendButton of ['发送', '发送验证码']) {
          const mainOtpIframePwd = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 80] }),
            node('0.2.1', 'AXTextField', { title: '密码', secure: true, depth: 3, frame: [100, 170, 300, 30] }),
            node('0.3', 'AXButton', { title: sendButton, frame: [100, 260, 140, 36] }),
          ]));
          expect(mainOtpIframePwd.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
        }

        const mainOtpIframePwdNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 150, 600, 80] }),
          node('0.2.1', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 170, 300, 30] }),
          node('0.3', 'AXButton', { title: 'Send code', frame: [100, 260, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Next', frame: [100, 310, 140, 36] }),
        ]));
        expect(mainOtpIframePwdNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'ignores detached CJK button-only embedded web areas when splitting offscreen forms and picking main-page submits while keeping English iframe behavior (%s)',
      (iframeUrl) => {
        for (const foreignButton of ['确认', '确定', '提交', '登录', '发送']) {
          const resetWithOffscreenPwd = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
            node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
            node('0.3.1', 'AXButton', { title: foreignButton, depth: 3, frame: [100, 220, 140, 36] }),
            node('0.4', 'AXTextField', { title: '新密码', secure: true, frame: [100, 2000, 300, 30] }),
            node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
          ]));
          expect(resetWithOffscreenPwd.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码', '新密码']);
          expect(resetWithOffscreenPwd.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
        }

        for (const foreignButton of ['Confirm', 'Submit']) {
          const zhWithEnglishFrame = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
            node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
            node('0.3.1', 'AXButton', { title: foreignButton, depth: 3, frame: [100, 220, 140, 36] }),
            node('0.4', 'AXTextField', { title: '新密码', secure: true, frame: [100, 2000, 300, 30] }),
            node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
          ]));
          expect(zhWithEnglishFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码']);
          expect(zhWithEnglishFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([foreignButton]);
        }

        const enOffscreenPwd = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 220, 140, 36] }),
          node('0.4', 'AXTextField', { title: 'New password', secure: true, frame: [100, 2000, 300, 30] }),
          node('0.5', 'AXButton', { title: 'Sign in', frame: [100, 2060, 140, 36] }),
        ]));
        expect(enOffscreenPwd.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Email', 'Verification code']);
        expect(enOffscreenPwd.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

        const visibleWithMainLogin = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: '确认', depth: 3, frame: [100, 220, 140, 36] }),
          node('0.4', 'AXButton', { title: '发送验证码', frame: [100, 300, 140, 36] }),
          node('0.5', 'AXButton', { title: '登录', frame: [100, 350, 140, 36] }),
        ]));
        expect(visibleWithMainLogin.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const standaloneButtonIframe = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: '确认', depth: 3, frame: [100, 220, 140, 36] }),
        ]));
        expect(standaloneButtonIframe.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['确认']);
      },
    );

    it('resets same-page OTP context before a following multiline editor after a post-OTP submit', () => {
      const codeEditorAfterVerify = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Verify', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextArea', { title: 'Code', frame: [100, 220, 300, 80] }),
        node('0.4', 'AXButton', { title: 'Send code', frame: [100, 320, 140, 36] }),
        node('0.5', 'AXButton', { title: 'Continue editing', frame: [100, 370, 180, 36] }),
      ]));
      expect(codeEditorAfterVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);
      expect(applyFieldPlan(codeEditorAfterVerify, [
        { label: 'Verification code', contentType: 'one-time-code', targets: [{ label: 'Verification code' }] },
        { label: 'Code', contentType: 'text', targets: [{ label: 'Code' }] },
      ])).toBe(true);
      expect(codeEditorAfterVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send code']);

      const messageEditorAfterVerify = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Verify', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextArea', { title: 'Message', frame: [100, 220, 300, 80] }),
        node('0.4', 'AXButton', { title: 'Send', frame: [100, 320, 140, 36] }),
        node('0.5', 'AXButton', { title: 'Continue editing', frame: [100, 370, 180, 36] }),
      ]));
      expect(messageEditorAfterVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

      const zhEditorAfterVerify = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '验证', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextArea', { title: '留言', frame: [100, 220, 300, 80] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 320, 140, 36] }),
        node('0.5', 'AXButton', { title: '继续编辑', frame: [100, 370, 180, 36] }),
      ]));
      expect(zhEditorAfterVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

      const singleLineNameAfterNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '下一步', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 220, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 270, 140, 36] }),
      ]));
      expect(singleLineNameAfterNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'prefers own-area final and exact continuation actions over button-only iframe buttons (%s)',
      (iframeUrl) => {
        const cases: Array<[string, string, string[], string]> = [
          ['Phone', '确认', ['Continue'], 'Continue'],
          ['手机号', '确认', ['下一步'], '下一步'],
          ['手机号', '确认', ['继续'], '继续'],
          ['手机号', '确认', ['发送验证码', '下一步'], '下一步'],
          ['验证码', '确认', ['发送验证码', '下一步'], '下一步'],
          ['Phone', 'Confirm', ['Continue'], 'Confirm'],
          ['Phone', 'Confirm', ['Next'], 'Confirm'],
          ['手机号', 'Confirm', ['登录'], 'Confirm'],
          ['Password', 'Next', ['Send code'], 'Next'],
          ['手机号', '确认', ['登录账号'], '登录账号'],
          ['手机号', '确认', ['同意用户协议并登录'], '同意用户协议并登录'],
          ['Phone', '下一步', ['Continue'], 'Continue'],
          ['Phone', '提交', ['Continue with password'], 'Continue with password'],
          ['Phone', 'Submit', ['Continue with password'], 'Submit'],
          ['手机号', '提交', ['使用密码登录'], '提交'],
          ['Phone', 'Submit', ['Send code'], 'Submit'],
          ['手机号', '提交', ['取消'], '提交'],
          ['手机号', '下一步', ['取消'], '下一步'],
        ];
        for (const [field, framed, ownButtons, expected] of cases) {
          const step = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: field, frame: [100, 100, 300, 30] }),
            node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
            node('0.3.1', 'AXButton', { title: framed, depth: 3, frame: [100, 220, 140, 36] }),
            ...ownButtons.map((label, i) => node(`0.${5 + i}`, 'AXButton', { title: label, frame: [100, 320 + i * 50, 180, 36] })),
          ]));
          expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([expected]);
        }
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps English button-only iframe behavior aligned with main while deferring detached CJK iframe buttons (%s)',
      (iframeUrl) => {
        const suffixedEnOverCjkFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Password', secure: true, frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: '确认', depth: 3, frame: [100, 220, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Sign in to Example', frame: [100, 320, 220, 36] }),
        ]));
        expect(suffixedEnOverCjkFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in to Example']);

        const phoneConfirmOffscreenNewsletter = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.3', 'AXTextField', { title: 'Newsletter', frame: [100, 2000, 300, 30] }),
          node('0.4', 'AXButton', { title: 'Submit', frame: [100, 2060, 140, 36] }),
        ]));
        expect(phoneConfirmOffscreenNewsletter.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Phone']);
        expect(phoneConfirmOffscreenNewsletter.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

        const zhPhoneCjkFrameOffscreenNewsletter = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: '确认', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.3', 'AXTextField', { title: '订阅邮箱', frame: [100, 2000, 300, 30] }),
          node('0.4', 'AXButton', { title: '提交', frame: [100, 2060, 140, 36] }),
        ]));
        expect(zhPhoneCjkFrameOffscreenNewsletter.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '订阅邮箱']);
        expect(zhPhoneCjkFrameOffscreenNewsletter.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['提交']);

        const standaloneOrderSubmit = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/order', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: '提交订单', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.3', 'AXButton', { title: '返回', frame: [100, 260, 140, 36] }),
        ]));
        expect(standaloneOrderSubmit.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['提交订单']);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'skips foreign web areas during inline-send lookahead and keeps main-page runs across input-bearing CJK frames (%s)',
      (iframeUrl) => {
        const inlineSendAcrossButtonFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 120, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.3.1', 'AXButton', { title: '确认', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
          node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
        ]));
        expect(inlineSendAcrossButtonFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码']);
        expect(inlineSendAcrossButtonFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const inlineSendAcrossCaptchaFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 120, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 100] }),
          node('0.3.1', 'AXTextField', { title: '图形验证码', depth: 3, frame: [100, 170, 200, 30] }),
          node('0.3.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 210, 140, 36] }),
          node('0.4', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
          node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
        ]));
        expect(inlineSendAcrossCaptchaFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '图形验证码', '验证码']);
        expect(inlineSendAcrossCaptchaFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const enSendAcrossConfirmFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: 'Send', frame: [420, 100, 120, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.3.1', 'AXButton', { title: 'Confirm', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.4', 'AXTextField', { title: 'Verification code', frame: [100, 2000, 300, 30] }),
          node('0.5', 'AXButton', { title: 'Sign in', frame: [100, 2060, 140, 36] }),
        ]));
        expect(enSendAcrossConfirmFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Phone']);
        expect(enSendAcrossConfirmFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

        const resetAcrossCaptchaFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 100] }),
          node('0.3.1', 'AXTextField', { title: '图形验证码', depth: 3, frame: [100, 210, 200, 30] }),
          node('0.3.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 250, 140, 36] }),
          node('0.4', 'AXTextField', { title: '新密码', secure: true, frame: [100, 2000, 300, 30] }),
          node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
        ]));
        expect(resetAcrossCaptchaFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码', '图形验证码', '新密码']);
        expect(resetAcrossCaptchaFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const frameOwnedLoginBeforeOffscreenNewsletter = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 100, 600, 160] }),
          node('0.1.1', 'AXTextField', { title: '手机号', depth: 3, frame: [100, 110, 300, 30] }),
          node('0.1.2', 'AXTextField', { title: '密码', secure: true, depth: 3, frame: [100, 150, 300, 30] }),
          node('0.1.3', 'AXButton', { title: '登录', depth: 3, frame: [100, 190, 140, 36] }),
          node('0.2', 'AXTextField', { title: '订阅邮箱', frame: [100, 2000, 300, 30] }),
          node('0.3', 'AXButton', { title: '提交', frame: [100, 2060, 140, 36] }),
        ]));
        expect(frameOwnedLoginBeforeOffscreenNewsletter.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '密码']);
        expect(frameOwnedLoginBeforeOffscreenNewsletter.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const phoneSendFrameOtpLogin = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 120, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 100] }),
          node('0.3.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 170, 200, 30] }),
          node('0.3.2', 'AXButton', { title: '登录', depth: 3, frame: [100, 210, 140, 36] }),
        ]));
        expect(phoneSendFrameOtpLogin.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码']);
        expect(phoneSendFrameOtpLogin.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const visibleCaptchaWidgetBeforeEnSubmit = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Password', secure: true, frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 100] }),
          node('0.3.1', 'AXTextField', { title: '图形验证码', depth: 3, frame: [100, 210, 200, 30] }),
          node('0.3.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 250, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Sign in to Example', frame: [100, 340, 220, 36] }),
        ]));
        expect(visibleCaptchaWidgetBeforeEnSubmit.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in to Example']);

        const visibleCaptchaWidgetBeforeZhSubmit = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 100] }),
          node('0.3.1', 'AXTextField', { title: '图形验证码', depth: 3, frame: [100, 210, 200, 30] }),
          node('0.3.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 250, 140, 36] }),
          node('0.4', 'AXButton', { title: '登录', frame: [100, 340, 140, 36] }),
        ]));
        expect(visibleCaptchaWidgetBeforeZhSubmit.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'checks only the leading character for foreign nested CJK buttons (%s)',
      (iframeUrl) => {
        for (const site of ['腾讯', 'Acme']) {
          const withIframePassword = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 100] }),
            node('0.2.1', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 170, 300, 30] }),
            node('0.2.2', 'AXButton', { title: `Sign in to ${site}`, depth: 3, frame: [100, 210, 180, 36] }),
            node('0.3', 'AXButton', { title: 'Continue with another account', frame: [100, 300, 240, 36] }),
          ]));
          expect(withIframePassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([`Sign in to ${site}`]);

          const buttonOnlyIframe = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
            node('0.2.1', 'AXButton', { title: `Sign in to ${site}`, depth: 3, frame: [100, 180, 180, 36] }),
            node('0.3', 'AXButton', { title: 'Continue with another account', frame: [100, 300, 240, 36] }),
          ]));
          expect(buttonOnlyIframe.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([`Sign in to ${site}`]);
        }

        const cjkPrefixWithAsciiSuffix = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Password', secure: true, frame: [100, 150, 300, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 200, 600, 80] }),
          node('0.3.1', 'AXButton', { title: '登录 Example', depth: 3, frame: [100, 220, 180, 36] }),
          node('0.4', 'AXButton', { title: 'Sign in to Example', frame: [100, 320, 220, 36] }),
        ]));
        expect(cjkPrefixWithAsciiSuffix.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in to Example']);
      },
    );

    it('keeps bare English Send as a form boundary before offscreen secure OTP or password+OTP while keeping Chinese 发送 inline', () => {
      const emailSubjectSendSecureOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: 'Subject', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: 'Send', frame: [100, 200, 140, 36] }),
        node('0.4', 'AXTextField', { title: 'Verification code', secure: true, frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXButton', { title: 'Confirm', frame: [100, 2060, 140, 36] }),
      ]));
      expect(emailSubjectSendSecureOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Email', 'Subject']);
      expect(emailSubjectSendSecureOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

      const emailSubjectSendPwdOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Email', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: 'Subject', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: 'Send', frame: [100, 200, 140, 36] }),
        node('0.4', 'AXTextField', { title: 'Password', secure: true, frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXTextField', { title: 'Verification code', frame: [100, 2060, 300, 30] }),
        node('0.6', 'AXButton', { title: 'Confirm', frame: [100, 2120, 140, 36] }),
      ]));
      expect(emailSubjectSendPwdOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Email', 'Subject']);
      expect(emailSubjectSendPwdOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

      const zhInlineSendOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 120, 30] }),
        node('0.3', 'AXTextField', { title: '验证码', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
      ]));
      expect(zhInlineSendOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码']);
      expect(zhInlineSendOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps English final submits ahead of foreign exact continuations and keeps main-recognized iframe labels (%s)',
      (iframeUrl) => {
        const otpSignInBeforeIframeNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: 'Sign in to Example', frame: [100, 150, 200, 36] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 220, 600, 80] }),
          node('0.3.1', 'AXButton', { title: 'Next', depth: 3, frame: [100, 240, 140, 36] }),
        ]));
        expect(otpSignInBeforeIframeNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in to Example']);

        const phoneOtpSendCodeNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: 'Send code', frame: [100, 200, 140, 36] }),
          node('0.4', 'AXButton', { title: 'Next', frame: [100, 250, 140, 36] }),
        ]));
        expect(phoneOtpSendCodeNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);

        const phoneOtpAltNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/v', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: 'Continue with password', frame: [100, 200, 220, 36] }),
          node('0.4', 'AXButton', { title: 'Next', frame: [100, 250, 140, 36] }),
        ]));
        expect(phoneOtpAltNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);

        const mainRecognizedMixedLabel = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 100] }),
          node('0.2.1', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 170, 300, 30] }),
          node('0.2.2', 'AXButton', { title: '登录GitHub', depth: 3, frame: [100, 210, 180, 36] }),
          node('0.3', 'AXButton', { title: 'Continue with another account', frame: [100, 300, 240, 36] }),
        ]));
        expect(mainRecognizedMixedLabel.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录GitHub']);

        const spacedCjkLabelStillDeferred = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 100] }),
          node('0.2.1', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 170, 300, 30] }),
          node('0.2.2', 'AXButton', { title: '登录 Example', depth: 3, frame: [100, 210, 180, 36] }),
          node('0.3', 'AXButton', { title: 'Continue with another account', frame: [100, 300, 240, 36] }),
        ]));
        expect(spacedCjkLabelStillDeferred.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Continue with another account']);
      },
    );

    it('leaves Return fallback when OTP form only has method-switch or non-submit Chinese buttons', () => {
      const passwordSwitchAfterResend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送验证码', frame: [100, 200, 140, 36] }),
        node('0.4', 'AXButton', { title: '继续使用密码登录', frame: [100, 250, 180, 36] }),
      ]));
      expect(passwordSwitchAfterResend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      for (const nonSubmitLabel of ['验证码登录', '继续用微信登录', '登录中', '验证手机号', '允许通知']) {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: nonSubmitLabel, frame: [100, 200, 180, 36] }),
        ]));
        expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      }
    });

    it('leaves Return fallback for countdown or in-progress send buttons while keeping explicit Chinese submits', () => {
      for (const countdownLabel of ['发送 (30s)', '发送(59s)', '发送中']) {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: countdownLabel, frame: [100, 200, 140, 36] }),
        ]));
        expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      }

      for (const submitLabel of ['登录/注册', '验证并登录', '确认支付', '同意用户协议并登录', '下一步 >']) {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: submitLabel, frame: [100, 200, 180, 36] }),
        ]));
        expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([submitLabel]);
      }

      const phoneOnlySendCode = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [100, 150, 140, 36] }),
      ]));
      expect(phoneOnlySendCode.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps Agree in a foreign iframe from cutting off offscreen login fields matching main (%s)',
      (iframeUrl) => {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: 'Agree', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.3', 'AXTextField', { title: 'Password', secure: true, frame: [100, 2000, 300, 30] }),
          node('0.4', 'AXButton', { title: 'Sign in', frame: [100, 2060, 140, 36] }),
        ]));
        expect(step.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['Phone', 'Password']);
        expect(step.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in']);
      },
    );

    it('excludes alternate sign-in buttons on OTP forms while preserving Send, code sign-in, and Send message over 继续', () => {
      const otpSendBeforeAlt = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue with password', frame: [100, 200, 220, 36] }),
      ]));
      expect(otpSendBeforeAlt.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

      const otpSendCodeAndAlt = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send code', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue with password', frame: [100, 200, 220, 36] }),
      ]));
      expect(otpSendCodeAndAlt.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      const otpSignInWithCode = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Sign in with code', frame: [100, 150, 180, 36] }),
      ]));
      expect(otpSignInWithCode.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Sign in with code']);

      const composeBeforeCjkContinue = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/chat', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextArea', { title: 'Message', frame: [100, 100, 300, 90] }),
        node('0.2', 'AXButton', { title: 'Send message', frame: [100, 210, 160, 36] }),
        node('0.3', 'AXButton', { title: '继续', frame: [100, 260, 120, 36] }),
      ]));
      expect(composeBeforeCjkContinue.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send message']);

      const phoneOtpAltBeforeNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: 'Verification code', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: 'Continue with password', frame: [100, 200, 220, 36] }),
        node('0.4', 'AXButton', { title: 'Next', frame: [100, 250, 140, 36] }),
      ]));
      expect(phoneOtpAltBeforeNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);

      const phoneSendCodeBeforeNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: '下一步', frame: [100, 200, 140, 36] }),
      ]));
      expect(phoneSendCodeBeforeNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['下一步']);

      const phoneOnlyResend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送验证码', frame: [100, 150, 140, 36] }),
      ]));
      expect(phoneOnlyResend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送验证码']);
    });

    it('keeps offscreen plain password and trailing fields across inline Chinese 发送 while splitting new forms', () => {
      const plainPasswordReset = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/reset', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '新密码', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: 'Confirm', frame: [100, 2060, 140, 36] }),
      ]));
      expect(plainPasswordReset.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码', '新密码']);
      expect(plainPasswordReset.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);
      expect(applyFieldPlan(plainPasswordReset, [
        { label: '验证码', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
        { label: '新密码', contentType: 'password', targets: [{ label: '新密码' }] },
      ])).toBe(true);
      expect(plainPasswordReset.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码', '新密码']);
      expect(plainPasswordReset.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

      const otpNicknameConfirm = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signup', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '昵称', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '确认', frame: [100, 2060, 140, 36] }),
      ]));
      expect(otpNicknameConfirm.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码', '昵称']);
      expect(otpNicknameConfirm.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['确认']);

      const phoneOtpNicknamePassword = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/signup', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
        node('0.4', 'AXTextField', { title: '昵称', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXTextField', { title: '密码', secure: true, frame: [100, 2060, 300, 30] }),
        node('0.6', 'AXButton', { title: '注册', frame: [100, 2120, 140, 36] }),
      ]));
      expect(phoneOtpNicknamePassword.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码', '昵称', '密码']);
      expect(phoneOtpNicknamePassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      const otpSplitBeforeSendForm = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 2060, 140, 36] }),
      ]));
      expect(otpSplitBeforeSendForm.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码']);

      const otpSplitBeforeOffscreenPhone = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '手机号', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '确认', frame: [100, 2060, 140, 36] }),
      ]));
      expect(otpSplitBeforeOffscreenPhone.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码']);
    });

    it('keeps bare Send ahead of guest-mode continuations while honoring exact Verify/Next and Accept terms', () => {
      const otpSendBeforeGuest = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue as guest', frame: [100, 200, 200, 36] }),
      ]));
      expect(otpSendBeforeGuest.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);

      const otpSendGuestNext = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue as guest', frame: [100, 200, 200, 36] }),
        node('0.4', 'AXButton', { title: 'Next', frame: [100, 250, 140, 36] }),
      ]));
      expect(otpSendGuestNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);

      const otpSendCodeGuest = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send code', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Continue as guest', frame: [100, 200, 200, 36] }),
      ]));
      expect(otpSendCodeGuest.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

      const otpSendVerify = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Verify', frame: [100, 200, 140, 36] }),
      ]));
      expect(otpSendVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Verify']);

      const otpSendCodeAcceptTerms = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: 'Send code', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: 'Accept terms and continue', frame: [100, 200, 220, 36] }),
      ]));
      expect(otpSendCodeAcceptTerms.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Accept terms and continue']);
    });

    it('keeps additional offscreen OTP fields across inline Chinese 发送 while preserving non-OTP boundaries', () => {
      const dualOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '短信验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '邮箱验证码', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: 'Confirm', frame: [100, 2060, 140, 36] }),
      ]));
      expect(dualOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['短信验证码', '邮箱验证码']);
      expect(dualOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);
      expect(applyFieldPlan(dualOtp, [
        { label: '短信验证码', contentType: 'one-time-code', targets: [{ label: '短信验证码' }] },
        { label: '邮箱验证码', contentType: 'one-time-code', targets: [{ label: '邮箱验证码' }] },
      ])).toBe(true);
      expect(dualOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['短信验证码', '邮箱验证码']);
      expect(dualOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

      const dualOtpWithSecondSend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '短信验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '邮箱验证码', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [420, 2000, 100, 30] }),
        node('0.5', 'AXButton', { title: 'Confirm', frame: [100, 2060, 140, 36] }),
      ]));
      expect(dualOtpWithSecondSend.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['短信验证码', '邮箱验证码']);
      expect(dualOtpWithSecondSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

      const otpBeforeOffscreenPhone = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '手机号', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '确认', frame: [100, 2060, 140, 36] }),
      ]));
      expect(otpBeforeOffscreenPhone.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码']);

      const otpBeforeNameSendForm = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [420, 2000, 100, 30] }),
      ]));
      expect(otpBeforeNameSendForm.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['验证码']);
    });

    it('retains submit buttons and bindings when capping crowded pages so OTP field plans pick the real submit', () => {
      const navButtons = Array.from({ length: 39 }, (_, i) =>
        node(`0.n${i + 1}`, 'AXButton', { title: `Nav ${i + 1}`, frame: [10, 70 + i * 4, 80, 4] }));

      for (const [sendLabel, submitLabel] of [['发送', 'Next'], ['Send', 'Verify']] as const) {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          ...navButtons,
          node('0.100', 'AXTextField', { title: 'Entry', frame: [200, 300, 300, 30] }),
          node('0.101', 'AXButton', { title: sendLabel, frame: [200, 340, 120, 36] }),
          node('0.102', 'AXButton', { title: submitLabel, frame: [200, 380, 120, 36] }),
        ]));
        expect(applyFieldPlan(step, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: 'Entry' }],
        }])).toBe(true);
        const primary = step.controls.find((c) => c.kind === 'button' && c.primary);
        expect(primary?.kind === 'button' ? primary.label : undefined).toBe(submitLabel);
        expect(primary ? step.bindings.has(primary.id) : false).toBe(true);
      }
    });

    it('keeps second contact+OTP pair across inline 发送 while splitting non-OTP trailing email forms', () => {
      const dualContactOtp = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: '短信验证码', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
        node('0.4', 'AXTextField', { title: '邮箱', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXTextField', { title: '邮箱验证码', frame: [100, 2050, 300, 30] }),
        node('0.6', 'AXButton', { title: 'Confirm', frame: [100, 2110, 140, 36] }),
      ]));
      expect(dualContactOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '短信验证码', '邮箱', '邮箱验证码']);
      expect(dualContactOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);
      expect(applyFieldPlan(dualContactOtp, [
        { label: '手机号', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: '短信验证码', contentType: 'one-time-code', targets: [{ label: '短信验证码' }] },
        { label: '邮箱', contentType: 'text', targets: [{ label: '邮箱' }] },
        { label: '邮箱验证码', contentType: 'one-time-code', targets: [{ label: '邮箱验证码' }] },
      ])).toBe(true);
      expect(dualContactOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '短信验证码', '邮箱', '邮箱验证码']);
      expect(dualContactOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

      const dualContactOtpWithSecondSend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: '短信验证码', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
        node('0.4', 'AXTextField', { title: '邮箱', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXButton', { title: '发送', frame: [420, 2000, 100, 30] }),
        node('0.6', 'AXTextField', { title: '邮箱验证码', frame: [100, 2050, 300, 30] }),
        node('0.7', 'AXButton', { title: 'Confirm', frame: [100, 2110, 140, 36] }),
      ]));
      expect(dualContactOtpWithSecondSend.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '短信验证码', '邮箱', '邮箱验证码']);
      expect(dualContactOtpWithSecondSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

      const trailingNewsletterSplit = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
        node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
        node('0.4', 'AXTextField', { title: '订阅邮箱', frame: [100, 2000, 300, 30] }),
        node('0.5', 'AXButton', { title: '提交', frame: [100, 2060, 140, 36] }),
      ]));
      expect(trailingNewsletterSplit.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', '验证码']);
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps OTP skipped-action replacements within the form or skipped-button web area (%s)',
      (iframeUrl) => {
        for (const foreignLabel of ['Next', 'Submit']) {
          const sendWithForeignAction = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXButton', { title: 'Send', frame: [100, 150, 140, 36] }),
            node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 220, 600, 80] }),
            node('0.3.1', 'AXButton', { title: foreignLabel, depth: 3, frame: [100, 240, 140, 36] }),
          ]));
          expect(sendWithForeignAction.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Send']);
        }

        const sendCodeWithForeignNext = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: 'Send code', frame: [100, 150, 140, 36] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 220, 600, 80] }),
          node('0.3.1', 'AXButton', { title: 'Next', depth: 3, frame: [100, 240, 140, 36] }),
        ]));
        expect(sendCodeWithForeignNext.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);

        const iframeSendWithTopLevelVerify = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: 'Send', depth: 3, frame: [100, 180, 140, 36] }),
          node('0.3', 'AXButton', { title: 'Verify', frame: [100, 260, 140, 36] }),
        ]));
        expect(iframeSendWithTopLevelVerify.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Verify']);
      },
    );

    it('treats decorated Chinese 发送 buttons as send helpers on OTP forms while keeping phone-only 发送 →', () => {
      for (const decorated of ['发送 →', '发送!']) {
        const otpOnlyDecoratedSend = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: decorated, frame: [100, 150, 140, 36] }),
        ]));
        expect(otpOnlyDecoratedSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      }

      const otpDecoratedSendBeforeLogin = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送 →', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXButton', { title: '登录', frame: [100, 200, 140, 36] }),
      ]));
      expect(otpDecoratedSendBeforeLogin.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const phoneOnlyDecoratedSend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送 →', frame: [100, 150, 140, 36] }),
      ]));
      expect(phoneOnlyDecoratedSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送 →']);
    });

    it('keeps offscreen split-OTP digit inputs across inline 发送 while preserving contact and non-destination splits', () => {
      const splitDigitsWithLogin = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: 'Digit 1', frame: [100, 2000, 80, 30] }),
        node('0.4', 'AXTextField', { title: 'Digit 2', frame: [200, 2000, 80, 30] }),
        node('0.5', 'AXButton', { title: '登录', frame: [100, 2060, 140, 36] }),
      ]));
      expect(splitDigitsWithLogin.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', 'Digit 1', 'Digit 2']);
      expect(applyFieldPlan(splitDigitsWithLogin, [
        { label: '手机号', contentType: 'text', targets: [{ label: '手机号' }] },
        { label: '验证码', contentType: 'one-time-code', targets: [{ label: 'Digit 1', length: 3 }, { label: 'Digit 2', length: 3 }] },
      ])).toBe(true);
      expect(splitDigitsWithLogin.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

      const splitDigitsWithoutSubmit = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: 'Digit 1', frame: [100, 2000, 80, 30] }),
        node('0.4', 'AXTextField', { title: 'Digit 2', frame: [200, 2000, 80, 30] }),
      ]));
      expect(splitDigitsWithoutSubmit.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号', 'Digit 1', 'Digit 2']);

      const phoneSendOffscreenEmail = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '邮箱', frame: [100, 2000, 300, 30] }),
        node('0.4', 'AXButton', { title: '提交', frame: [100, 2060, 140, 36] }),
      ]));
      expect(phoneSendOffscreenEmail.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号']);
      expect(phoneSendOffscreenEmail.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

      const nameSendOffscreenPassword = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/form', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '姓名', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
        node('0.3', 'AXTextField', { title: '密码', secure: true, frame: [100, 2000, 300, 30] }),
      ]));
      expect(nameSendOffscreenPassword.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['姓名']);
      expect(nameSendOffscreenPassword.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

      const otpNextNameSend = extractStep(snapshot([
        node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
        node('0.1', 'AXTextField', { title: '验证码', frame: [100, 100, 300, 30] }),
        node('0.2', 'AXButton', { title: '下一步', frame: [100, 150, 140, 36] }),
        node('0.3', 'AXTextField', { title: '姓名', frame: [100, 200, 300, 30] }),
        node('0.4', 'AXButton', { title: '发送', frame: [100, 250, 140, 36] }),
      ]));
      expect(otpNextNameSend.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
    });

    it('restores a capped-out recomputed primary button and binding when 38 checkboxes fill the control cap', () => {
      const checkboxes = Array.from({ length: 38 }, (_, i) =>
        node(`0.c${i + 1}`, 'AXCheckBox', { title: `Option ${i + 1}`, value: '0', frame: [10, 70 + i * 4, 80, 4] }));

      for (const [sendLabel, submitLabel] of [['发送', 'Next'], ['Send', 'Verify']] as const) {
        const step = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          ...checkboxes,
          node('0.100', 'AXTextField', { title: 'Entry', frame: [200, 300, 300, 30] }),
          node('0.101', 'AXButton', { title: sendLabel, frame: [200, 340, 120, 36] }),
          node('0.102', 'AXButton', { title: submitLabel, frame: [200, 380, 120, 36] }),
        ]));
        const oldPrimary = step.controls.find((c) => c.kind === 'button' && c.primary);
        expect(oldPrimary?.kind === 'button' ? oldPrimary.label : undefined).toBe(sendLabel);
        expect(step.controls.some((c) => c.kind === 'button' && c.label === submitLabel)).toBe(false);

        expect(applyFieldPlan(step, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: 'Entry' }],
        }])).toBe(true);
        const restored = step.controls.find((c) => c.kind === 'button' && c.primary);
        expect(restored?.kind === 'button' ? restored.label : undefined).toBe(submitLabel);
        expect(restored ? step.bindings.has(restored.id) : false).toBe(true);
        expect(step.controls.length).toBeLessThanOrEqual(40);
        expect(oldPrimary ? step.bindings.has(oldPrimary.id) : true).toBe(false);

        expect(applyFieldPlan(step, [{
          label: 'Code',
          contentType: 'one-time-code',
          targets: [{ label: 'Code' }],
        }])).toBe(true);
        const repeated = step.controls.find((c) => c.kind === 'button' && c.primary);
        expect(repeated?.kind === 'button' ? repeated.label : undefined).toBe(submitLabel);
        expect(repeated ? step.bindings.has(repeated.id) : false).toBe(true);
        expect(step.controls.length).toBeLessThanOrEqual(40);
      }
    });

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps iframe Next after a trailing checkbox and defers newly added 登陆QQ in foreign frames (%s)',
      (iframeUrl) => {
        for (const earlierButton of ['Continue with password', 'Send code']) {
          const withCheckbox = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: 'Verification code', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXButton', { title: earlierButton, frame: [100, 150, 220, 36] }),
            node('0.3', 'AXCheckBox', { title: 'Remember this device', value: '0', frame: [100, 200, 220, 30] }),
            node('0.4', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 260, 600, 80] }),
            node('0.4.1', 'AXButton', { title: 'Next', depth: 3, frame: [100, 280, 140, 36] }),
          ]));
          expect(withCheckbox.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Next']);
        }

        const foreignAddedDengLu = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: '登陆QQ', depth: 3, frame: [100, 180, 160, 36] }),
          node('0.3', 'AXButton', { title: 'Continue', frame: [100, 260, 160, 36] }),
        ]));
        expect(foreignAddedDengLu.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Continue']);

        const foreignLegacyDengLu = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: 'Phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 160, 600, 80] }),
          node('0.2.1', 'AXButton', { title: '登录QQ', depth: 3, frame: [100, 180, 160, 36] }),
          node('0.3', 'AXButton', { title: 'Continue', frame: [100, 260, 160, 36] }),
        ]));
        expect(foreignLegacyDengLu.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录QQ']);

        const topLevelDengLu = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '密码', secure: true, frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '登陆', frame: [100, 210, 140, 36] }),
        ]));
        expect(topLevelDengLu.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登陆']);
      },
    );

    it(
      'keeps offscreen OTP fields past bare 发送 after revealed password inputs while splitting non-contact forms',
      () => {
        for (const passwordTitle of ['密码', 'Password']) {
          const revealedPasswordStep = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXTextField', { title: passwordTitle, secure: false, frame: [100, 150, 300, 30] }),
            node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
            node('0.4', 'AXTextField', { title: '验证码', frame: [100, 1000, 300, 30] }),
            node('0.5', 'AXButton', { title: 'Confirm', frame: [100, 1060, 140, 36] }),
          ]));
          expect(revealedPasswordStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual([
            '手机号',
            passwordTitle,
            '验证码',
          ]);
          expect(revealedPasswordStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);
        }

        const nonContactBeforeSendStep = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/contact', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '姓名', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [100, 150, 100, 30] }),
          node('0.3', 'AXTextField', { title: '验证码', frame: [100, 1000, 300, 30] }),
        ]));
        expect(nonContactBeforeSendStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['姓名']);
        expect(nonContactBeforeSendStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);
      },
    );

    it(
      'keeps trailing multi-field sections past bare 发送 on OTP forms regardless of contact order while splitting a lone trailing destination',
      () => {
        const splitSecondOtpStep = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', fp: 'phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '短信验证码', fp: 'sms', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送', fp: 'send', frame: [420, 150, 100, 30] }),
          node('0.4', 'AXTextField', { title: '邮箱', fp: 'email', frame: [100, 1000, 300, 30] }),
          node('0.5', 'AXTextField', { title: 'Digit 1', fp: 'digit1', frame: [100, 1050, 120, 30] }),
          node('0.6', 'AXTextField', { title: 'Digit 2', fp: 'digit2', frame: [240, 1050, 120, 30] }),
          node('0.7', 'AXButton', { title: 'Confirm', fp: 'confirm', frame: [100, 1110, 140, 36] }),
        ]));
        expect(splitSecondOtpStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual([
          '手机号',
          '短信验证码',
          '邮箱',
          'Digit 1',
          'Digit 2',
        ]);
        expect(applyFieldPlan(splitSecondOtpStep, [
          {
            label: '手机号',
            contentType: 'text',
            targets: [{ label: '手机号' }],
          },
          {
            label: '短信验证码',
            contentType: 'one-time-code',
            targets: [{ label: '短信验证码' }],
          },
          {
            label: '邮箱',
            contentType: 'text',
            targets: [{ label: '邮箱' }],
          },
          {
            label: '邮箱验证码',
            contentType: 'one-time-code',
            targets: [
              { label: 'Digit 1', length: 3 },
              { label: 'Digit 2', length: 3 },
            ],
          },
        ])).toBe(true);
        expect(splitSecondOtpStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['Confirm']);

        for (const trailingTitles of [['姓名', '邮箱'], ['邮箱', '姓名']] as const) {
          const orderedStep = extractStep(snapshot([
            node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
            node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
            node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
            node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
            node('0.4', 'AXTextField', { title: trailingTitles[0], frame: [100, 1000, 300, 30] }),
            node('0.5', 'AXTextField', { title: trailingTitles[1], frame: [100, 1050, 300, 30] }),
            node('0.6', 'AXButton', { title: '提交', frame: [100, 1110, 140, 36] }),
          ]));
          expect(orderedStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual([
            '手机号',
            '验证码',
            trailingTitles[0],
            trailingTitles[1],
          ]);
          expect(orderedStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['提交']);
        }

        const trailingNewsletterStep = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/verify', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXTextField', { title: '验证码', frame: [100, 150, 300, 30] }),
          node('0.3', 'AXButton', { title: '发送', frame: [420, 150, 100, 30] }),
          node('0.4', 'AXTextField', { title: '订阅邮箱', frame: [100, 1000, 300, 30] }),
          node('0.5', 'AXButton', { title: '提交', frame: [100, 1060, 140, 36] }),
        ]));
        expect(trailingNewsletterStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual([
          '手机号',
          '验证码',
        ]);
        expect(trailingNewsletterStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([]);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'keeps offscreen embedded OTP inputs past bare 发送 when the frame has no own submit while splitting self-submitted frames and non-contact forms (%s)',
      (iframeUrl) => {
        const embeddedOtpStep = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', fp: 'phone', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', fp: 'send', frame: [420, 100, 100, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, fp: 'frame', frame: [0, 950, 600, 200] }),
          node('0.3.1', 'AXTextField', { title: '验证码', depth: 3, fp: 'code', frame: [100, 1000, 300, 30] }),
          node('0.4', 'AXButton', { title: '登录', fp: 'login', frame: [100, 1180, 140, 36] }),
        ]));
        expect(embeddedOtpStep.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual([
          '手机号',
          '验证码',
        ]);
        expect(embeddedOtpStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);
        expect(applyFieldPlan(embeddedOtpStep, [
          { label: '手机号', contentType: 'text', targets: [{ label: '手机号' }] },
          { label: '验证码', contentType: 'one-time-code', targets: [{ label: '验证码' }] },
        ])).toBe(true);
        expect(embeddedOtpStep.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['登录']);

        const selfSubmittedFrame = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '手机号', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 950, 600, 200] }),
          node('0.3.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 1000, 300, 30] }),
          node('0.3.2', 'AXButton', { title: '确认', depth: 3, frame: [100, 1060, 140, 36] }),
        ]));
        expect(selfSubmittedFrame.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['手机号']);
        expect(selfSubmittedFrame.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);

        const nonContactBeforeEmbeddedOtp = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/contact', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXTextField', { title: '姓名', frame: [100, 100, 300, 30] }),
          node('0.2', 'AXButton', { title: '发送', frame: [420, 100, 100, 30] }),
          node('0.3', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 950, 600, 200] }),
          node('0.3.1', 'AXTextField', { title: '验证码', depth: 3, frame: [100, 1000, 300, 30] }),
          node('0.4', 'AXButton', { title: '登录', frame: [100, 1180, 140, 36] }),
        ]));
        expect(nonContactBeforeEmbeddedOtp.shown.flatMap((c) => (c.kind === 'text' ? [c.label] : []))).toEqual(['姓名']);
        expect(nonContactBeforeEmbeddedOtp.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual(['发送']);
      },
    );

    it.each(['https://example.test/f', 'https://other.test/f'])(
      'defers outer-page added submit actions behind an iframe form own submit while keeping outer fallback when alone (%s)',
      (iframeUrl) => {
        const iframeWithOwnSubmit = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 80, 600, 300] }),
          node('0.1.1', 'AXTextField', { title: 'Email', depth: 3, frame: [100, 100, 300, 30] }),
          node('0.1.2', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 150, 300, 30] }),
          node('0.1.3', 'AXButton', { title: 'Sign in to Example', depth: 3, frame: [100, 210, 200, 36] }),
          node('0.2', 'AXButton', { title: '确认', frame: [100, 420, 140, 36] }),
        ]));
        expect(iframeWithOwnSubmit.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([
          'Sign in to Example',
        ]);

        const iframeWithOuterOnly = extractStep(snapshot([
          node('0', 'AXWebArea', { url: 'https://example.test/login', frame: [0, 60, 1200, 840] }),
          node('0.1', 'AXWebArea', { url: iframeUrl, depth: 2, frame: [0, 80, 600, 240] }),
          node('0.1.1', 'AXTextField', { title: 'Email', depth: 3, frame: [100, 100, 300, 30] }),
          node('0.1.2', 'AXTextField', { title: 'Password', secure: true, depth: 3, frame: [100, 150, 300, 30] }),
          node('0.2', 'AXButton', { title: '确认', frame: [100, 360, 140, 36] }),
        ]));
        expect(iframeWithOuterOnly.controls.flatMap((c) => (c.kind === 'button' && c.primary ? [c.label] : []))).toEqual([
          '确认',
        ]);
      },
    );

    it('rejects a plan that leaves out a field of the same form, or a secret anywhere', () => {
      const sameForm = page([node('0.5', 'AXTextField', { desc: 'Company', fp: 'company', frame: [100, 340, 300, 30] })]);
      const before = JSON.stringify(sameForm.shown);
      expect(applyFieldPlan(sameForm, plan)).toBe(false);
      expect(JSON.stringify(sameForm.shown)).toBe(before);
      const secret = page();
      expect(applyFieldPlan(secret, [plan[0]])).toBe(false);
    });
  });
});
