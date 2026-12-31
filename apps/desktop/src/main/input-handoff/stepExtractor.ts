import {
  INPUT_HANDOFF_LABEL_MAX_CHARS,
  INPUT_HANDOFF_MAX_CONTROLS,
  INPUT_HANDOFF_MAX_OPTIONS,
  type InputHandoffContentType,
  type InputHandoffControl,
  type InputHandoffDeviceCode,
  type InputHandoffSource,
} from '@cindy/device-link';
import type { ControlBinding, HandoffFieldPlan, NativeAxNode, NativeAxSnapshot, ScreenControl } from './types.js';
import { classifyOrigin, isBrowserBundle } from './originPolicy.js';
import { findDeviceCode } from './deviceCode.js';

export interface ExtractedStep {
  controls: ScreenControl[];
  shown: InputHandoffControl[];
  bindings: Map<string, ControlBinding>;
  source: InputHandoffSource;
  signature: string;
  hasSecure: boolean;
  url?: string;
  texts: string[];
  deviceCode?: InputHandoffDeviceCode;
  pageMissing?: boolean;
  signIn?: boolean;
  hiddenFields?: string[];
  hiddenTaken?: number;
  hiddenCandidates?: string[];
  uncappedControls?: ScreenControl[];
  cappedBindings?: ReadonlyMap<string, ControlBinding>;
  planControls?: ScreenControl[];
  awayFieldIds?: ReadonlySet<string>;
  controlAreas?: ReadonlyMap<string, string>;
}

export class IncompleteFormError extends Error {
  constructor(readonly page: Pick<ExtractedStep, 'source' | 'url' | 'signIn'>) {
    super('Incomplete form');
  }
}

const SKIPPED_SUBROLES = new Set([
  'AXCloseButton',
  'AXMinimizeButton',
  'AXZoomButton',
  'AXFullScreenButton',
  'AXToolbarButton',
  'AXSortButton',
  'AXIncrementArrow',
  'AXDecrementArrow',
]);
const TEXT_ROLES = new Set(['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox', 'AXDateTimeArea']);
const BUTTON_ROLES = new Set(['AXButton', 'AXLink', 'AXMenuButton', 'AXDisclosureTriangle', 'AXMenuItem']);
const SIGN_IN_SECRETS = new Set<InputHandoffContentType>(['password', 'one-time-code']);
const SIGN_IN_ACCOUNTS = new Set<InputHandoffContentType>(['username', 'email']);
const LOGIN_WORDS = /\b(?:sign ?in|log ?in|log ?on)\b|登录|登入|登陆/i;
const LOGIN_ADDRESS = /(?:^|[./_-])(?:login|log-in|signin|sign-in|sso|auth|oauth\d*|passport|accounts?)(?=$|[./_-])/i;
const OTP_LABEL =
  /(one[- ]?time|\botp\b|verification code|security code|auth(entication)? code|2fa|two[- ]?(factor|step)|\d+[- ]?digit\s+(?:(?:verification|security|login|sign-?in|authentication|auth|confirmation|one-time|access)\s+)*(?:code|pin|otp)|验证码|动态码|校验码|安全码)/i;
const PRIMARY_LABEL =
  /^(?:(?:next|continue|sign ?in|log ?in|login|submit|confirm|allow|authori[sz]e|accept|approve|ok|done|verify|send|proceed)\b|下一步|继续|登录|登入|登陆|提交|确认|确定|允许|授权|同意|验证|完成|发送|进入)/i;
const ASCII_BOUNDED_LABEL =
  /^(?:next|continue|sign ?in|log ?in|login|submit|confirm|allow|authori[sz]e|accept|approve|ok|done|verify|send|proceed|下一步|继续|登录|登入|提交|确认|确定|允许|授权|同意|验证|完成|发送|进入)\b/i;
const ALTERNATE_SIGN_IN_LABEL =
  /^(?:continue|sign ?in|log ?in|login) (?:with|using|via|without|as(?: a)? guest|(?:in )?another way)\b(?!.*\b(?:code|otp|pin)\b)/i;
const INTERMEDIATE_LABEL = /^(?:(?:next|continue|verify|proceed)\b|下一步|继续|验证)/i;
const PASSWORD_LABEL = /\bpassword\b|密码/i;
const CJK_BARE_SEND_LABEL = /^发送\s*[!！>›→]*$/;
const BARE_SEND_LABEL = /^(?:send|发送\s*[!！>›→]*)$/i;
const SEND_CODE_HELPER_LABEL =
  /^(?:send\s+(?:(?:a|new|the|me)\s+)*(?:(?:verification|security|confirmation|auth(?:entication)?|login|sign-?in|one[- ]time|sms|text|email|\d+[- ]?digit)\s+)*(?:code|otp|pin)\b|发送.*(?:验证码|校验码|动态码|安全码|确认码|(?<![A-Za-z0-9_])otp\b))/i;
const CJK_SUBMIT_LABEL =
  /^(?:下一步|继续|登录|登入|登陆|提交|确认|确定|允许|授权|同意|验证|完成|发送|进入|(?:登录|登入|登陆)\s*(?:[/|｜]|或|并|和)?\s*注册|(?:验证|继续|授权)并?(?:登录|登入|登陆|注册|提交|继续)|(?:确认|确定)并?(?:支付|付款|修改|重置|授权|注册)|提交(?:审核|订单|留言|评论|反馈)|允许访问|发送(?:消息|信息|邮件|留言|反馈|(?:短信|语音|手机|邮箱|邮件)?(?:验证码|校验码|动态码|安全码|确认码)))\s*[!！>›→]*$/;
const CJK_FINAL_SUBMIT_LABEL =
  /^(?:(?:登录|登入|登陆)(?:账号|帐号|账户|系统|应用)|提交(?:表单|申请|订单|信息|内容)|(?:确认|确定)并?(?:提交|登录|登入|登陆|授权|支付|继续)|(?:同意|授权)并?(?:登录|登入|登陆|继续|提交|授权)|(?:同意|确认|确定|授权).{1,20}并(?:登录|登入|登陆|注册|提交|继续|授权|进入)|完成(?:登录|注册|验证|提交|设置)|进入(?:系统|应用|首页|主页))$/;

const clip = (text: string) =>
  text.replace(/\s+/g, ' ').trim().slice(0, INPUT_HANDOFF_LABEL_MAX_CHARS);

function visible(node: NativeAxNode, windowFrame: number[]): boolean {
  const frame = node.frame;
  if (!frame || frame.length !== 4) return false;
  const [x, y, w, h] = frame;
  if (w < 2 || h < 2) return false;
  if (windowFrame.length !== 4) return true;
  const [wx, wy, ww, wh] = windowFrame;
  return x + w > wx && y + h > wy && x < wx + ww && y < wy + wh;
}

function laidOutInPage(node: NativeAxNode, page: NativeAxNode, takenHidden: (node: NativeAxNode) => boolean): boolean {
  if (visible(node, [])) return true;
  if (!node.frame || !page.frame) return false;
  if (takenHidden(node)) return true;
  const [x, y, w, h] = node.frame;
  const [px, py, pw, ph] = page.frame;
  const edge = (value: number, start: number, size: number) => Math.abs(value - start) < 2 || Math.abs(value - start - size) < 2;
  return (w >= 2 && h >= 0 && h < 2 && (edge(y, py, ph) || edge(y + h, py, ph))) ||
    (h >= 2 && w >= 0 && w < 2 && (edge(x, px, pw) || edge(x + w, px, pw)));
}

function hiddenFieldInPage(node: NativeAxNode, page: NativeAxNode): boolean {
  if (!TEXT_ROLES.has(node.role) || node.frame?.length !== 4 || page.frame?.length !== 4) return false;
  const [x, y, w, h] = node.frame;
  const [px, py, pw, ph] = page.frame;
  return w >= 0 && h >= 0 && x >= px && y >= py && x <= px + pw && y <= py + ph;
}

export const hiddenFieldKeys = (field: { fp: string; domId?: string }, document: string): string[] =>
  [JSON.stringify(['hidden', document, field.domId ?? null, field.fp])];

const isWithin = (ref: string, scope: string) => ref === scope || ref.startsWith(`${scope}.`);
const parentRef = (ref: string) => ref.slice(0, Math.max(0, ref.lastIndexOf('.')));

function area(node: NativeAxNode): number {
  return node.frame && node.frame.length === 4 ? node.frame[2] * node.frame[3] : 0;
}

function ownLabel(node: NativeAxNode): string | undefined {
  for (const candidate of [node.titleElement, node.title, node.desc, node.placeholder, node.help]) {
    if (candidate && candidate.trim()) return clip(candidate);
  }
  return undefined;
}

function buttonLabel(node: NativeAxNode): string | undefined {
  for (const candidate of [node.title, node.desc, node.value, node.titleElement, node.help]) {
    if (candidate && candidate.trim()) return clip(candidate);
  }
  return undefined;
}

function textOf(node: NativeAxNode): string | undefined {
  for (const candidate of [node.value, node.title, node.desc]) {
    if (candidate && candidate.trim()) return clip(candidate);
  }
  return undefined;
}

function nearbyLabel(field: NativeAxNode, texts: Array<{ node: NativeAxNode; index: number }>, index: number) {
  const frame = field.frame!;
  let best: { text: string; distance: number } | undefined;
  for (const entry of texts) {
    if (entry.index >= index) break;
    const label = textOf(entry.node);
    const other = entry.node.frame;
    if (!label || !other || label.length > 80) continue;
    const above = other[1] + other[3] <= frame[1] + 4 && frame[1] - (other[1] + other[3]) <= 48 &&
      other[0] < frame[0] + frame[2] && other[0] + other[2] > frame[0] - 8;
    const left = Math.abs(other[1] + other[3] / 2 - (frame[1] + frame[3] / 2)) <= frame[3] &&
      other[0] + other[2] <= frame[0] + 4 && frame[0] - (other[0] + other[2]) <= 240;
    if (!above && !left) continue;
    const distance = above ? frame[1] - (other[1] + other[3]) : frame[0] - (other[0] + other[2]);
    if (!best || distance <= best.distance) best = { text: label, distance };
  }
  return best?.text;
}

export function contentTypeFor(node: NativeAxNode, label: string): InputHandoffContentType {
  if (node.secure) return 'password';
  const hint = [label, node.placeholder, node.domId, node.desc, node.title].filter(Boolean).join(' ');
  if (OTP_LABEL.test(hint)) return 'one-time-code';
  if (/(e-?mail|邮箱|邮件)/i.test(hint)) return 'email';
  if (/(phone|mobile|\btel\b|手机|电话)/i.test(hint)) return 'tel';
  if (/(user ?name|\blogin\b|account|用户名|账号|帐号|工号|登录名)/i.test(hint)) return 'username';
  if (/(\burl\b|website|网址|域名)/i.test(hint)) return 'url';
  if (node.role === 'AXSearchField' || node.subrole === 'AXSearchField' || /(search|搜索)/i.test(hint))
    return 'search';
  return 'text';
}

function signatureOf(source: InputHandoffSource, controls: ScreenControl[]): string {
  return JSON.stringify([
    source.app,
    source.window ?? '',
    source.origin ?? '',
    controls.map((control) =>
      control.kind === 'note'
        ? ['n', control.tone, control.text]
        : control.kind === 'choice'
          ? ['c', control.label, control.selected ?? '', control.options.length]
          : control.kind === 'toggle'
            ? ['t', control.label, control.checked]
            : control.kind === 'text'
              ? ['x', control.label, control.contentType, control.filled ?? false]
              : ['b', control.label],
    ),
  ]);
}

export function extractStep(snapshot: NativeAxSnapshot, confirmedHidden?: ReadonlySet<string>): ExtractedStep {
  const windowFrame = snapshot.window.frame ?? [];
  const browser = isBrowserBundle(snapshot.bundleId);
  const nodes = snapshot.nodes.filter((node) => visible(node, windowFrame));

  const webAreas = nodes.filter((node) => node.role === 'AXWebArea');
  const topWeb = webAreas
    .filter((area) => !webAreas.some((other) => other !== area && isWithin(area.ref, other.ref)))
    .sort((a, b) => area(b) - area(a))[0];
  const pageMissing = browser && !topWeb;
  const documentNames = new Map<NativeAxNode, string>();
  for (const node of snapshot.nodes) {
    if (node.role !== 'AXWebArea') continue;
    const address = node.url?.split('#')[0];
    documentNames.set(node, address === undefined ? `ref:${node.ref}` : address);
  }
  const documents = [...documentNames.keys()].sort((a, b) => b.ref.length - a.ref.length);
  const documentOf = (node: NativeAxNode) => {
    const area = documents.find((candidate) => isWithin(node.ref, candidate.ref));
    return area ? documentNames.get(area)! : '';
  };
  const keysOf = (node: NativeAxNode) => hiddenFieldKeys(node, documentOf(node));
  const hiddenCandidates = topWeb
    ? snapshot.nodes.filter((node) => isWithin(node.ref, topWeb.ref) && !visible(node, []) && hiddenFieldInPage(node, topWeb))
    : [];
  const readers = new Map<string, number>();
  for (const node of hiddenCandidates) for (const key of keysOf(node)) readers.set(key, (readers.get(key) ?? 0) + 1);
  const takenHidden = (node: NativeAxNode) => !!topWeb && hiddenFieldInPage(node, topWeb) &&
    (!!node.focused || keysOf(node).some((key) => readers.get(key) === 1 && confirmedHidden?.has(key)));
  const scoped = topWeb ? snapshot.nodes.filter((node) => isWithin(node.ref, topWeb.ref) && laidOutInPage(node, topWeb, takenHidden)) : pageMissing ? [] : nodes;
  const hiddenNodes = scoped.filter((node) => !visible(node, []) && takenHidden(node));
  const hiddenFields = hiddenNodes.flatMap(keysOf).filter((key) => readers.get(key) === 1);

  const sheet = scoped.find((node) => node.role === 'AXSheet');
  const inScope = sheet ? scoped.filter((node) => isWithin(node.ref, sheet.ref)) : scoped;

  const origin = topWeb?.url && (browser || /^https?:/i.test(topWeb.url))
    ? classifyOrigin(topWeb.url, browser)
    : undefined;
  const nestedAreas = topWeb ? snapshot.nodes.filter((node) =>
    node.role === 'AXWebArea' && node !== topWeb && isWithin(node.ref, topWeb.ref)) : [];

  const textNodes: Array<{ node: NativeAxNode; index: number }> = [];
  inScope.forEach((node, index) => {
    if (node.role === 'AXStaticText') textNodes.push({ node, index });
  });
  const domIds = new Map<string, number>();
  const fingerprints = new Map<string, number>();
  for (const node of inScope) {
    if (!TEXT_ROLES.has(node.role) || (node.subrole && SKIPPED_SUBROLES.has(node.subrole))) continue;
    if (node.domId) domIds.set(node.domId, (domIds.get(node.domId) ?? 0) + 1);
    fingerprints.set(node.fp, (fingerprints.get(node.fp) ?? 0) + 1);
  }

  const controls: ScreenControl[] = [];
  const bindings = new Map<string, ControlBinding>();
  const usedLabels = new Set<string>();
  const radioGroups = new Map<string, { label: string; members: NativeAxNode[] }>();
  let next = 0;
  const id = () => `c${next++}`;
  const refs = new Map<string, string>();
  let hasSecure = false;
  let lastTextControl: Extract<InputHandoffControl, { kind: 'text' }> | undefined;
  const offscreen = new Set<string>();
  const viewport = topWeb?.frame ?? windowFrame;

  const groupOf = (radio: NativeAxNode): string => {
    const group = inScope
      .filter((node) => (node.role === 'AXRadioGroup' || node.role === 'AXTabGroup') && isWithin(radio.ref, node.ref))
      .sort((a, b) => b.ref.length - a.ref.length)[0];
    return group?.ref ?? parentRef(radio.ref);
  };

  inScope.forEach((node, index) => {
    if (node.subrole && SKIPPED_SUBROLES.has(node.subrole)) return;
    if (TEXT_ROLES.has(node.role)) {
      const label = ownLabel(node) ?? nearbyLabel(node, textNodes, index) ?? '';
      if (label) usedLabels.add(label);
      let contentType = contentTypeFor(node, label);
      if (contentType === 'password') {
        hasSecure = true;
        if (lastTextControl && (lastTextControl.contentType === 'text' || lastTextControl.contentType === 'email'))
          lastTextControl.contentType = 'username';
      }
      const controlId = id();
      const suggestions = node.role === 'AXComboBox' && node.options?.length
        ? node.options.slice(0, INPUT_HANDOFF_MAX_OPTIONS).map((option, i) => ({ id: `o${i}`, label: clip(option) }))
        : undefined;
      const control: Extract<InputHandoffControl, { kind: 'text' }> = {
        id: controlId,
        kind: 'text',
        label,
        contentType,
        ...(node.placeholder && node.placeholder !== label ? { placeholder: clip(node.placeholder) } : {}),
        ...(node.role === 'AXTextArea' ? { multiline: true as const } : {}),
        ...(node.hasValue ? { filled: true as const } : {}),
        ...(suggestions ? { suggestions } : {}),
      };
      controls.push(control);
      lastTextControl = control;
      if (!takenHidden(node) && !visible(node, viewport)) offscreen.add(controlId);
      const stable = (node.domId && domIds.get(node.domId) === 1) || fingerprints.get(node.fp) === 1;
      const frameArea = nestedAreas.filter((area) => isWithin(node.ref, area.ref))
        .sort((a, b) => b.ref.length - a.ref.length)[0];
      const frameOrigin = frameArea?.url ? classifyOrigin(frameArea.url, browser).origin : undefined;
      const identity = JSON.stringify([node.domId, node.fp, label, stable ? null : node.ref, frameOrigin]);
      const names = [...new Set([node.titleElement, node.title, node.desc, node.placeholder, node.help, nearbyLabel(node, textNodes, index)]
        .filter((name): name is string => !!name?.trim()).map(clip))];
      bindings.set(controlId, { kind: 'text', ref: node.ref, fp: node.fp, identity, secure: !!node.secure, names, ...(frameOrigin ? { frameOrigin } : {}) });
      refs.set(controlId, node.ref);
      return;
    }
    if (node.role === 'AXPopUpButton' && (node.options?.length || node.value)) {
      const label = ownLabel(node) ?? nearbyLabel(node, textNodes, index) ?? '';
      const options = (node.options ?? []).slice(0, INPUT_HANDOFF_MAX_OPTIONS).map((option, i) => ({
        id: `o${i}`,
        label: clip(option),
      }));
      const controlId = id();
      const selected = options.find((option) => option.label === node.value)?.id;
      controls.push({ id: controlId, kind: 'choice', label, options, ...(selected ? { selected } : {}) });
      refs.set(controlId, node.ref);
      return;
    }
    if (node.role === 'AXCheckBox') {
      const label = buttonLabel(node) ?? nearbyLabel(node, textNodes, index);
      if (!label) return;
      const controlId = id();
      controls.push({ id: controlId, kind: 'toggle', label, checked: !!node.checked });
      refs.set(controlId, node.ref);
      return;
    }
    if (node.role === 'AXRadioButton') {
      const key = groupOf(node);
      const groupNode = inScope.find((candidate) => candidate.ref === key);
      const existing = radioGroups.get(key);
      if (existing) {
        existing.members.push(node);
        return;
      }
      const label = (groupNode && ownLabel(groupNode)) ?? '';
      radioGroups.set(key, { label, members: [node] });
      controls.push({ id: `radio:${key}`, kind: 'choice', label, options: [] });
      return;
    }
    if (BUTTON_ROLES.has(node.role) || (node.role === 'AXPopUpButton')) {
      const label = buttonLabel(node);
      if (!label) return;
      const controlId = id();
      controls.push({
        id: controlId,
        kind: 'button',
        label,
        ...(node.role === 'AXLink' ? { link: true as const } : {}),
      });
      bindings.set(controlId, { kind: 'press', ref: node.ref, fp: node.fp });
      refs.set(controlId, node.ref);
      return;
    }
    if (node.role === 'AXHeading') {
      const text = textOf(node);
      if (text) controls.push({ id: id(), kind: 'note', tone: 'heading', text });
      return;
    }
    if (node.role === 'AXStaticText' && node.alert) {
      const text = textOf(node);
      if (text) controls.push({ id: id(), kind: 'note', tone: 'error', text });
    }
  });

  for (let i = 0; i < controls.length; i++) {
    const control = controls[i];
    if (control.kind !== 'choice' || !control.id.startsWith('radio:')) continue;
    const group = radioGroups.get(control.id.slice('radio:'.length))!;
    const controlId = id();
    const shown = group.members
      .map((member) => ({ member, label: buttonLabel(member) }))
      .filter((entry): entry is { member: NativeAxNode; label: string } => !!entry.label)
      .slice(0, INPUT_HANDOFF_MAX_OPTIONS)
      .map((entry, index) => ({ id: `o${index}`, label: entry.label, checked: !!entry.member.checked }));
    if (shown.length === 0) {
      controls.splice(i--, 1);
      continue;
    }
    const selected = shown.find((option) => option.checked)?.id;
    controls[i] = {
      id: controlId,
      kind: 'choice',
      label: group.label,
      options: shown.map(({ id: optionId, label }) => ({ id: optionId, label })),
      ...(selected ? { selected } : {}),
    };
    refs.set(controlId, group.members[0].ref);
  }

  const controlAreas = new Map<string, string>();
  if (nestedAreas.length) {
    for (const [controlId, ref] of refs) {
      const area = documents.find((candidate) => isWithin(ref, candidate.ref));
      controlAreas.set(controlId, area && area !== topWeb ? area.ref : '');
    }
  }

  const away = fieldsOutOfView(controls, offscreen, controlAreas);

  const interactive = controls.filter((control) => control.kind !== 'note').length;
  if (interactive <= 12 && textNodes.length <= 24) {
    let added = 0;
    for (const { node, index } of textNodes) {
      if (added >= 3 || node.alert) continue;
      const text = textOf(node);
      if (!text || text.length < 4 || usedLabels.has(text)) continue;
      if (controls.some((control) => control.kind !== 'note' && control.label === text)) continue;
      const position = controlIndexAfter(inScope, controls, refs, index);
      controls.splice(position, 0, { id: id(), kind: 'note', tone: 'info', text });
      added++;
    }
  }

  const primary = primaryActionIndex(controls, away, undefined, controlAreas);
  if (primary >= 0) (controls[primary] as Extract<ScreenControl, { kind: 'button' }>).primary = true;

  const source: InputHandoffSource = {
    app: clip(snapshot.app) || snapshot.bundleId || 'App',
    ...(snapshot.window.title ? { window: clip(snapshot.window.title) } : {}),
    ...(origin?.origin ? { origin: origin.origin } : {}),
    ...(origin?.warning ? { warning: origin.warning } : {}),
  };
  warnForEmbeddedPasswords(source, controls, bindings);
  const texts = inScope.map((node) => textOf(node)).filter((text): text is string => !!text);
  const fieldTypes = controls.flatMap((control) => (control.kind === 'text' ? [control.contentType] : []));
  const askedFields = controls.filter((control) => isOwnerField(control) && !away.has(control.id)).length;
  const labels = inScope.filter((node) => !TEXT_ROLES.has(node.role)).map((node) => textOf(node)).filter((text): text is string => !!text);
  let addressSaysLogin = false;
  try {
    if (topWeb?.url) addressSaysLogin = LOGIN_ADDRESS.test(new URL(topWeb.url).host + new URL(topWeb.url).pathname);
  } catch { }
  const looksLikeLogin = addressSaysLogin || labels.some((text) => LOGIN_WORDS.test(text));
  const signIn =
    (!browser || /^https?:/i.test(topWeb?.url ?? '')) &&
    (fieldTypes.some((type) => SIGN_IN_SECRETS.has(type)) ||
      (looksLikeLogin && fieldTypes.some((type) => SIGN_IN_ACCOUNTS.has(type))));
  if (snapshot.truncated || askedFields > INPUT_HANDOFF_MAX_CONTROLS) {
    throw new IncompleteFormError({
      source,
      ...(topWeb?.url ? { url: topWeb.url } : {}),
      signIn: signIn || (!!snapshot.truncated && /^https?:/i.test(topWeb?.url ?? '')),
    });
  }
  const uncappedBindings = controls.length > INPUT_HANDOFF_MAX_CONTROLS ? new Map(bindings) : undefined;
  const capped = capControls(controls, bindings, away);
  const deviceCode = findDeviceCode(inScope, controls.some((control) => control.kind === 'text'));
  return {
    controls: capped,
    shown: deviceCode ? [] : ownerControls(capped).filter((control) => !away.has(control.id)),
    bindings,
    source,
    signature: signatureOf(source, capped),
    hasSecure,
    ...(topWeb?.url ? { url: topWeb.url } : {}),
    texts,
    ...(deviceCode ? { deviceCode } : {}),
    ...(pageMissing ? { pageMissing } : {}),
    ...(signIn ? { signIn } : {}),
    ...(hiddenFields.length ? { hiddenFields } : {}),
    ...(hiddenNodes.length ? { hiddenTaken: hiddenNodes.length } : {}),
    ...(hiddenCandidates.length ? { hiddenCandidates: hiddenCandidates.map((node) => JSON.stringify([node.domId ?? null, node.fp])) } : {}),
    ...(capped !== controls && uncappedBindings ? { uncappedControls: controls, cappedBindings: uncappedBindings } : {}),
    ...(away.size ? { awayFieldIds: away } : {}),
    ...(controlAreas.size ? { controlAreas } : {}),
  };
}

function isOwnerField(control: ScreenControl): control is Extract<InputHandoffControl, { kind: 'text' }> {
  return control.kind === 'text' && control.contentType !== 'search';
}

function ownerControls(controls: ScreenControl[]): InputHandoffControl[] {
  const shown = (control: ScreenControl): control is InputHandoffControl =>
    isOwnerField(control) || (control.kind === 'note' && control.tone === 'error');
  if (!controls.some(isOwnerField)) return [];
  return controls.filter(shown);
}

function controlIndexAfter(
  nodes: NativeAxNode[],
  controls: ScreenControl[],
  refs: Map<string, string>,
  nodeIndex: number,
): number {
  const order = new Map(nodes.map((node, index) => [node.ref, index]));
  for (let i = 0; i < controls.length; i++) {
    const ref = refs.get(controls[i].id);
    if (ref !== undefined && (order.get(ref) ?? -1) > nodeIndex) return i;
  }
  return controls.length;
}

function isSubmitAction(control: ScreenControl): control is Extract<ScreenControl, { kind: 'button' }> {
  return control.kind === 'button' && !control.link &&
    (ASCII_BOUNDED_LABEL.test(control.label) || CJK_SUBMIT_LABEL.test(control.label) || CJK_FINAL_SUBMIT_LABEL.test(control.label));
}

function isAddedSubmitAction(control: ScreenControl): boolean {
  return isSubmitAction(control) && !ASCII_BOUNDED_LABEL.test(control.label);
}

function isExactFormEndAction(control: ScreenControl): boolean {
  return isSubmitAction(control) && PRIMARY_LABEL.exec(control.label)?.[0] === control.label &&
    !INTERMEDIATE_LABEL.test(control.label);
}

function isFormEndAction(control: ScreenControl): boolean {
  return isExactFormEndAction(control) ||
    (isSubmitAction(control) && CJK_FINAL_SUBMIT_LABEL.test(control.label));
}

function isContactField(control: ScreenControl): boolean {
  return isOwnerField(control) && !control.multiline &&
    (control.contentType === 'tel' || control.contentType === 'email' || control.contentType === 'username');
}

function isCodeDestination(control: ScreenControl): boolean {
  return isContactField(control) && control.kind === 'text' && control.contentType !== 'username';
}

function isPasswordField(control: Extract<InputHandoffControl, { kind: 'text' }>): boolean {
  return control.contentType === 'password' || PASSWORD_LABEL.test(control.label);
}

function isOtpCodeField(
  control: ScreenControl,
  hasContact: boolean,
  otpFieldIds?: ReadonlySet<string>,
): boolean {
  return isOwnerField(control) && !control.multiline && (
    control.contentType === 'one-time-code' ||
    !!otpFieldIds?.has(control.id) ||
    OTP_LABEL.test(control.label) ||
    (!!control.placeholder && OTP_LABEL.test(control.placeholder)) ||
    (hasContact && /^(?:code|pin|otp|口令)$/i.test(control.label))
  );
}

function isBareSendAction(control: ScreenControl): boolean {
  return control.kind === 'button' && !control.link && BARE_SEND_LABEL.test(control.label);
}

function isSendCodeHelper(control: ScreenControl): boolean {
  return isSubmitAction(control) &&
    (SEND_CODE_HELPER_LABEL.test(control.label) || CJK_BARE_SEND_LABEL.test(control.label));
}

function areaOf(control: ScreenControl, controlAreas?: ReadonlyMap<string, string>): string {
  return controlAreas?.size ? (controlAreas.get(control.id) ?? '') : '';
}

function sameWebArea(a: ScreenControl, b: ScreenControl, controlAreas?: ReadonlyMap<string, string>): boolean {
  return areaOf(a, controlAreas) === areaOf(b, controlAreas);
}

function formContext(
  fields: Array<Extract<InputHandoffControl, { kind: 'text' }>>,
  anchor: ScreenControl | undefined,
  otpFieldIds?: ReadonlySet<string>,
  controlAreas?: ReadonlyMap<string, string>,
) {
  const scoped = anchor ? fields.filter((field) => sameWebArea(field, anchor, controlAreas)) : fields;
  const hasContact = scoped.some(isContactField);
  const hasCodeField = scoped.some((field) => isOtpCodeField(field, hasContact, otpFieldIds));
  return { scoped, hasContact, hasCodeField };
}

function isEmbeddedOtpContinuation(
  controls: readonly ScreenControl[],
  index: number,
  otpFieldIds?: ReadonlySet<string>,
  controlAreas?: ReadonlyMap<string, string>,
): boolean {
  const candidate = controls[index];
  return isOtpCodeField(candidate, false, otpFieldIds) && !controls.some((control, j) =>
    j > index && sameWebArea(control, candidate, controlAreas) &&
    isSubmitAction(control) && !isSendCodeHelper(control) && !isBareSendAction(control));
}

function isInlineOtpSend(
  controls: ScreenControl[],
  index: number,
  run: Array<Extract<InputHandoffControl, { kind: 'text' }>>,
  otpFieldIds?: ReadonlySet<string>,
  controlAreas?: ReadonlyMap<string, string>,
): boolean {
  const button = controls[index];
  if (button.kind !== 'button' || button.link || button.label !== '发送' || !run.length) return false;
  const { scoped: runInArea, hasContact, hasCodeField: hasOtp } = formContext(run, button, otpFieldIds, controlAreas);
  if (!runInArea.length || (!hasContact && !hasOtp)) return false;
  if (!hasOtp) {
    if (runInArea.some((field) => field.multiline)) return false;
    const previous = runInArea[runInArea.length - 1];
    if (!isContactField(previous) && !isPasswordField(previous)) return false;
  }
  const sendsCode = hasOtp || runInArea.some(isCodeDestination);
  let sawField = false;
  let loneDestination = false;
  for (let i = index + 1; i < controls.length; i++) {
    const candidate = controls[i];
    if (!sameWebArea(candidate, button, controlAreas)) {
      if (!hasOtp && isEmbeddedOtpContinuation(controls, i, otpFieldIds, controlAreas)) return true;
      continue;
    }
    if (isOwnerField(candidate)) {
      if (isOtpCodeField(candidate, true, otpFieldIds)) return true;
      if (candidate.multiline) return false;
      if (isCodeDestination(candidate)) loneDestination = !hasOtp || !sawField;
      else if (hasOtp && !loneDestination && isPasswordField(candidate)) return true;
      else if (hasOtp) loneDestination = false;
      sawField = true;
      continue;
    }
    if ((!sawField || loneDestination) && isBareSendAction(candidate)) continue;
    if (sendsCode && sawField && !loneDestination && isSubmitAction(candidate) && !isSendCodeHelper(candidate) && !isBareSendAction(candidate)) return true;
    if (isFormEndAction(candidate)) return false;
  }
  return sendsCode && sawField && !loneDestination;
}

function isForeignNestedAddedAction(
  control: ScreenControl,
  fields: readonly ScreenControl[],
  controlAreas?: ReadonlyMap<string, string>,
): boolean {
  return isAddedSubmitAction(control) && !!areaOf(control, controlAreas) &&
    fields.some((field) => !sameWebArea(field, control, controlAreas));
}

function isDetachedAddedAction(
  control: ScreenControl,
  fields: readonly ScreenControl[],
  controlAreas?: ReadonlyMap<string, string>,
): boolean {
  return isForeignNestedAddedAction(control, fields, controlAreas) ||
    (isAddedSubmitAction(control) && fields.length > 0 && fields.every((field) => !sameWebArea(field, control, controlAreas)));
}

function primaryActionIndex(
  controls: ScreenControl[],
  away: ReadonlySet<string>,
  otpFieldIds?: ReadonlySet<string>,
  controlAreas?: ReadonlyMap<string, string>,
): number {
  const lastField = controls.reduce((last, control, i) =>
    isOwnerField(control) && !away.has(control.id) ? i : last, -1);
  const nextField = lastField < 0 ? -1 : controls.findIndex((control, i) =>
    i > lastField && isOwnerField(control));
  const end = nextField < 0 ? controls.length : nextField;
  const areaForms = new Map<string, { fields: Array<Extract<InputHandoffControl, { kind: 'text' }>>; sawPostOtpSubmit: boolean }>();
  const formOf = (control: ScreenControl) => {
    const area = areaOf(control, controlAreas);
    let form = areaForms.get(area);
    if (!form) {
      form = { fields: [], sawPostOtpSubmit: false };
      areaForms.set(area, form);
    }
    return form;
  };
  for (let i = 0; i <= lastField; i++) {
    const control = controls[i];
    const form = formOf(control);
    if (isOwnerField(control) && !away.has(control.id)) {
      if (form.sawPostOtpSubmit && (isContactField(control) || control.multiline)) {
        form.fields.length = 0;
        form.sawPostOtpSubmit = false;
      }
      form.fields.push(control);
    } else if (isFormEndAction(control) && !isInlineOtpSend(controls, i, form.fields, otpFieldIds, controlAreas)) {
      form.fields.length = 0;
      form.sawPostOtpSubmit = false;
    } else if (
      isSubmitAction(control) && !isSendCodeHelper(control) && !isBareSendAction(control) &&
      formContext(form.fields, undefined, otpFieldIds).hasCodeField
    ) {
      form.sawPostOtpSubmit = true;
    }
  }
  const areaHasCode = (control: ScreenControl) => {
    const fields = areaForms.get(areaOf(control, controlAreas))?.fields;
    return !!fields?.length && formContext(fields, undefined, otpFieldIds).hasCodeField;
  };
  const lastAreaHasCode = lastField >= 0 && areaHasCode(controls[lastField]);
  const hasCodeFor = (control: ScreenControl) => lastAreaHasCode || areaHasCode(control);
  const lastInput = controls.reduce((last, control, i) =>
    i > lastField && i < end && (control.kind === 'choice' || control.kind === 'toggle') ? i : last, lastField);
  const activeFields = controls.filter((control) => isOwnerField(control) && !away.has(control.id));
  const choose = (allowed: (control: ScreenControl) => boolean): number => {
    const search = (from: number, match: (control: ScreenControl) => boolean) =>
      controls.findIndex((control, i) => i > from && i < end && allowed(control) && match(control));
    const isSkipped = (control: ScreenControl) => hasCodeFor(control) && control.kind === 'button' &&
      (isSendCodeHelper(control) || isBareSendAction(control) || ALTERNATE_SIGN_IN_LABEL.test(control.label));
    const isAscii = (control: ScreenControl) => isSubmitAction(control) && !isAddedSubmitAction(control);
    const exactAscii = search(lastField, (control) => isAscii(control) && isExactFormEndAction(control));
    const usual = exactAscii >= 0 ? exactAscii : search(lastInput, isAscii);
    const replaced = usual >= 0 && isSkipped(controls[usual]) ? controls[usual] : undefined;
    const find = (from: number, match: (control: ScreenControl) => boolean) =>
      search(from, (control) => match(control) && (!replaced || sameWebArea(control, replaced, controlAreas) ||
        (lastField >= 0 && sameWebArea(control, controls[lastField], controlAreas))));
    if (lastField >= 0) {
      const canEnd = (control: ScreenControl) => !hasCodeFor(control) || !isBareSendAction(control);
      const exact = find(lastField, (control) => isExactFormEndAction(control) && canEnd(control));
      if (exact >= 0) return exact;
      const submit = find(lastField, (control) => isFormEndAction(control) && canEnd(control));
      if (submit >= 0) return submit;
    }
    const isCandidate = (control: ScreenControl): control is Extract<ScreenControl, { kind: 'button' }> =>
      isSubmitAction(control) && !isSkipped(control);
    const bareSend = find(lastField, (control) =>
      hasCodeFor(control) && isBareSendAction(control) && !isSendCodeHelper(control));
    if (bareSend >= 0) {
      const exact = find(lastInput, (control) =>
        isCandidate(control) && PRIMARY_LABEL.exec(control.label)?.[0] === control.label);
      return exact >= 0 ? exact : bareSend;
    }
    const submitAction = find(lastInput, (control) =>
      isCandidate(control) && !(isSendCodeHelper(control) && isAddedSubmitAction(control)));
    if (submitAction >= 0) return submitAction;
    return find(lastInput, isCandidate);
  };
  const attached = choose((control) => !isDetachedAddedAction(control, activeFields, controlAreas));
  return attached >= 0 ? attached : choose(() => true);
}

function fieldsOutOfView(
  controls: ScreenControl[],
  offscreen: ReadonlySet<string>,
  controlAreas?: ReadonlyMap<string, string>,
): Set<string> {
  const fields = controls.filter(isOwnerField);
  if (!offscreen.size || !fields.some((field) => !offscreen.has(field.id))) return new Set();
  const away = new Set<string>();
  let run: typeof fields = [];
  const finish = () => {
    if (run.every((field) => offscreen.has(field.id))) for (const field of run) away.add(field.id);
    run = [];
  };
  for (let i = 0; i < controls.length; i++) {
    const control = controls[i];
    if (isOwnerField(control)) run.push(control);
    else if (
      isFormEndAction(control) &&
      !isForeignNestedAddedAction(control, run, controlAreas) &&
      !isInlineOtpSend(controls, i, run, undefined, controlAreas)
    ) finish();
  }
  finish();
  return away;
}

function capControls(
  controls: ScreenControl[],
  bindings: Map<string, ControlBinding>,
  away: ReadonlySet<string>,
): ScreenControl[] {
  if (controls.length <= INPUT_HANDOFF_MAX_CONTROLS) return controls;
  const rank = (control: ScreenControl) =>
    control.kind === 'text' ? (away.has(control.id) || !isOwnerField(control) ? 3 : 0)
      : control.kind === 'button' && control.primary ? 1
        : control.kind === 'choice' ? 1
        : control.kind === 'note' && control.tone !== 'info' ? 1
          : control.kind === 'toggle' ? 1
            : control.kind === 'button' && !control.link ? 2
              : 3;
  const keep = new Set(
    controls
      .map((control, index) => ({ control, index }))
      .sort((a, b) => rank(a.control) - rank(b.control) || a.index - b.index)
      .slice(0, INPUT_HANDOFF_MAX_CONTROLS)
      .map((entry) => entry.control.id),
  );
  for (const control of controls) if (!keep.has(control.id) && control.kind !== 'text') bindings.delete(control.id);
  return controls.filter((control) => keep.has(control.id));
}

function warnForEmbeddedPasswords(source: InputHandoffSource, controls: ScreenControl[], bindings: Map<string, ControlBinding>): void {
  if (source.warning || !source.origin) return;
  if (controls.some(control => {
    if (control.kind !== 'text' || control.contentType !== 'password') return false;
    const binding = bindings.get(control.id);
    return binding?.kind === 'text' && !!binding.frameOrigin && binding.frameOrigin !== source.origin;
  })) source.warning = 'embedded-frame';
}

const sameLabel = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

function planTargets(fields: Array<Extract<InputHandoffControl, { kind: 'text' }>>, label: string, bindings: Map<string, ControlBinding>) {
  const exact = fields.filter((c) => c.label === label);
  if (exact.length) return exact;
  const loose = fields.filter((c) => sameLabel(c.label, label));
  if (loose.length) return loose;
  return fields.filter((c) => {
    const binding = bindings.get(c.id);
    return binding?.kind === 'text' && !!binding.names?.some((name) => sameLabel(name, label));
  });
}

export function applyFieldPlan(step: ExtractedStep, plan: HandoffFieldPlan[]): boolean {
  const fields = step.shown.filter((c): c is Extract<InputHandoffControl, { kind: 'text' }> => c.kind === 'text');
  const used = new Set<string>();
  const plannedOtpFieldIds = new Set<string>();
  const replacements: Array<{ control: typeof fields[number]; binding: ControlBinding }> = [];
  for (const field of plan) {
    const matches = field.targets.map((target) => planTargets(fields, target.label, step.bindings));
    if (!matches.length || matches.some((items) => items.length !== 1)) return false;
    const originals = matches.map((items) => items[0]);
    const bindings = originals.map((c) => step.bindings.get(c.id));
    if (bindings.some((b) => b?.kind !== 'text')) return false;
    const textBindings = bindings as Array<ControlBinding & { kind: 'text' }>;
    for (const original of originals) {
      if (used.has(original.id)) return false;
      used.add(original.id);
    }
    const split = originals.length > 1;
    if (split && (field.contentType !== 'one-time-code' || textBindings.some((b) => b.secure) ||
      field.targets.some((t) => !Number.isSafeInteger(t.length) || t.length! < 1 || t.length! > 64))) return false;
    const secure = textBindings.some((b) => b.secure) || field.contentType === 'password';
    const control = { ...originals[0], label: clip(field.label), contentType: secure ? 'password' as const : field.contentType };
    if (!originals.every((c) => c.filled)) delete control.filled;
    if (field.contentType === 'one-time-code') {
      for (const original of originals) plannedOtpFieldIds.add(original.id);
    }
    replacements.push({ control, binding: {
      ...textBindings[0], secure, nativeSecure: textBindings[0].secure,
      ...(split ? { segments: textBindings.map((b, i) => ({ ...b, length: field.targets[i].length! })) } : {}),
    } });
  }
  if (!used.size || used.size !== fields.length) return false;
  const originalControls = step.planControls ?? step.uncappedControls ?? step.controls;
  const shownIds = new Set(step.shown.map((control) => control.id));
  const away = step.awayFieldIds ?? new Set(
    originalControls.filter((control) => isOwnerField(control) && !shownIds.has(control.id)).map((control) => control.id),
  );
  const primaryIndex = primaryActionIndex(originalControls, away, plannedOtpFieldIds, step.controlAreas);
  const primaryId = primaryIndex >= 0 ? originalControls[primaryIndex].id : undefined;
  if (!step.uncappedControls) step.planControls = originalControls;
  step.awayFieldIds ??= away;
  const replacementById = new Map(replacements.map((r) => [r.control.id, r.control]));
  step.controls = step.controls.flatMap((c) => {
    if (!used.has(c.id)) return [c];
    const replacement = replacementById.get(c.id);
    return replacement ? [replacement] : [];
  });
  step.shown = step.shown.flatMap((c) => {
    if (!used.has(c.id)) return [c];
    const replacement = replacementById.get(c.id);
    return replacement ? [replacement] : [];
  });
  for (const id of used) step.bindings.delete(id);
  for (const { control, binding } of replacements) step.bindings.set(control.id, binding);
  step.hasSecure ||= replacements.some((r) => r.control.contentType === 'password');
  if (step.hasSecure || replacements.some((r) => r.control.contentType === 'one-time-code')) step.signIn = true;
  const previous = step.controls.find((control) => control.kind === 'button' && control.primary);
  for (const control of step.controls) if (control.kind === 'button') delete control.primary;
  const primaryBinding = primaryId ? step.cappedBindings?.get(primaryId) : undefined;
  if (primaryId && primaryBinding && !step.controls.some((control) => control.id === primaryId)) {
    const dropped = previous ?? step.controls.findLast((control) => control.kind !== 'text');
    if (dropped && step.controls.length >= INPUT_HANDOFF_MAX_CONTROLS) {
      step.controls = step.controls.filter((control) => control !== dropped);
      step.bindings.delete(dropped.id);
    }
    const order = new Map(originalControls.map((control, index) => [control.id, index]));
    const at = step.controls.findIndex((control) => (order.get(control.id) ?? -1) > primaryIndex);
    step.controls.splice(at < 0 ? step.controls.length : at, 0, { ...originalControls[primaryIndex] });
    step.bindings.set(primaryId, primaryBinding);
  }
  if (primaryId) {
    const target = step.controls.find((control): control is Extract<ScreenControl, { kind: 'button' }> =>
      control.id === primaryId && control.kind === 'button');
    if (target) target.primary = true;
  }
  warnForEmbeddedPasswords(step.source, step.controls, step.bindings);
  step.signature = signatureOf(step.source, step.controls);
  return true;
}
