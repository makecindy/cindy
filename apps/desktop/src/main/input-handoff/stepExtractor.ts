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

/**
 * Maps one native accessibility snapshot to a card step.
 *
 * Generic by design: no site or product knowledge. Web pages are scoped to
 * their visible page area (not the browser toolbar); native windows use every
 * visible control. Text-field values are never part of the input.
 */

export interface ExtractedStep {
  /** Everything readable on the step; the Host keeps it to act and to detect changes. */
  controls: ScreenControl[];
  /**
   * What the owner is asked for: the text fields to type into and any error
   * about them. Empty when the step has nothing to type; buttons, pick lists,
   * boxes, headings and links stay with the agent.
   */
  shown: InputHandoffControl[];
  bindings: Map<string, ControlBinding>;
  source: InputHandoffSource;
  /** Stable when the visible structure is unchanged; used for settle and change detection. */
  signature: string;
  hasSecure: boolean;
  /** Full page URL of the scoped web content, for completion hints only. */
  url?: string;
  /** All visible text, for completion hints only. Never shown to the agent. */
  texts: string[];
  /** A sign-in code plus a link to open elsewhere, when that is all the step asks for. */
  deviceCode?: InputHandoffDeviceCode;
  /** A browser window whose page is not readable yet; only its own toolbar could be seen. */
  pageMissing?: boolean;
  /**
   * The step asks for an account, a password or a code. The owner signs in on
   * the window itself; mistaking another form for this only sends them there.
   */
  signIn?: boolean;
  /** Keys (`hiddenFieldKeys`) of shrunken fields this step took in; passed back to keep them once focus moves. */
  hiddenFields?: string[];
  /** How many shrunken fields this step took in, remembered by key or not (an ambiguous key is not remembered). */
  hiddenTaken?: number;
  /**
   * Shrunken fields the page lays out, taken in or not, each as its page id and fingerprint (`[domId, fp]`): a code
   * field whose keys stopped matching may be among them.
   */
  hiddenCandidates?: string[];
}

/** Keep verified page metadata even when its controls cannot form a complete step. */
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
/** A password or a one-time code is a sign-in on its own; an account or an email only when the page says it is one. */
const SIGN_IN_SECRETS = new Set<InputHandoffContentType>(['password', 'one-time-code']);
const SIGN_IN_ACCOUNTS = new Set<InputHandoffContentType>(['username', 'email']);
// Whole words only: "Design inspiration" must not read as "sign in", nor "/authors" as an auth page.
const LOGIN_WORDS = /\b(?:sign ?in|log ?in|log ?on)\b|登录|登入|登陆/i;
const LOGIN_ADDRESS = /(?:^|[./_-])(?:login|log-in|signin|sign-in|sso|auth|oauth\d*|passport|accounts?)(?=$|[./_-])/i;
const PRIMARY_LABEL =
  /^(next|continue|sign ?in|log ?in|login|submit|confirm|allow|authori[sz]e|accept|approve|ok|done|verify|send|proceed|下一步|继续|登录|登入|提交|确认|确定|允许|授权|同意|验证|完成|发送|进入)\b/i;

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

/** Chrome clips offscreen AX bounds at the viewport edge, while retaining the field's identity. */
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

/**
 * Split code boxes ("请输入短信验证码" with six drawn digits) type into one real input the page
 * shrinks to a pixel and focuses. Only a focused one is found: unfocused hidden fields are often
 * traps for bots, never the owner's to fill (2026-11-25, a payment SMS code read as nothing to fill).
 * Once found, re-reading the same step keeps it by place and fingerprint, since typing into an
 * earlier field moves the focus away from it.
 */
function hiddenFieldInPage(node: NativeAxNode, page: NativeAxNode): boolean {
  if (!TEXT_ROLES.has(node.role) || node.frame?.length !== 4 || page.frame?.length !== 4) return false;
  const [x, y, w, h] = node.frame;
  const [px, py, pw, ph] = page.frame;
  return w >= 0 && h >= 0 && x >= px && y >= py && x <= px + pw && y <= py + ph;
}

/**
 * A hidden field found focused earlier in this step: its page id (if any) with its fingerprint, within the document
 * that holds it (named by its address). It survives text the page inserts after an earlier field is typed, which
 * shifts tree positions; an id is unique only in its own document, so a frame's field of the same id is another field.
 * The tree position is left out: another field (of another frame, say) may take that place.
 * A key counts only while exactly one hidden field reads with it, and is remembered only then: two frames at one
 * address, two fields without ids, or two ids read alike (they are read cut off) cannot tell whose the field was.
 */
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

/** Nearest preceding static text above or to the left of the field. */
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
  if (/(one[- ]?time|\botp\b|verification code|security code|auth(entication)? code|2fa|two[- ]?(factor|step)|\d+[- ]?digit\s+(?:(?:verification|security|login|sign-?in|authentication|auth|confirmation|one-time|access)\s+)*(?:code|pin|otp)|验证码|动态码|校验码|安全码)/i.test(hint))
    return 'one-time-code';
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

/** `confirmedHidden`: hidden fields this step already found focused (`hiddenFieldKeys`), kept when focus moved. */
export function extractStep(snapshot: NativeAxSnapshot, confirmedHidden?: ReadonlySet<string>): ExtractedStep {
  const windowFrame = snapshot.window.frame ?? [];
  const browser = isBrowserBundle(snapshot.bundleId);
  const nodes = snapshot.nodes.filter((node) => visible(node, windowFrame));

  // Scope web pages to their largest visible web area (drops browser toolbars and tab strips).
  const webAreas = nodes.filter((node) => node.role === 'AXWebArea');
  const topWeb = webAreas
    .filter((area) => !webAreas.some((other) => other !== area && isWithin(area.ref, other.ref)))
    .sort((a, b) => area(b) - area(a))[0];
  // Without a page, a browser window shows only its toolbar: its address bar is never the owner's to fill.
  const pageMissing = browser && !topWeb;
  // A page's accessibility tree includes laid-out fields below the viewport.
  // Scrolling must not turn one form into unrelated partial steps. Zero-size
  // nodes are excluded unless their bounds were clipped at the viewport edge.
  // The document a node belongs to: its nearest web area (the page itself or a frame inside it), by its address;
  // inserting text above a frame shifts the frame's tree position, not its address.
  // Two frames may load the same address, each its own document with its own ids; their keys read alike, so neither
  // is kept (see `hiddenFieldKeys`).
  const documentNames = new Map<NativeAxNode, string>();
  for (const node of snapshot.nodes) {
    if (node.role !== 'AXWebArea') continue;
    // A frame that only rewrites its fragment (`#sent`) is still the same document.
    const address = node.url?.split('#')[0];
    documentNames.set(node, address === undefined ? `ref:${node.ref}` : address);
  }
  const documents = [...documentNames.keys()].sort((a, b) => b.ref.length - a.ref.length);
  const documentOf = (node: NativeAxNode) => {
    const area = documents.find((candidate) => isWithin(node.ref, candidate.ref));
    return area ? documentNames.get(area)! : '';
  };
  const keysOf = (node: NativeAxNode) => hiddenFieldKeys(node, documentOf(node));
  // Every hidden field the page lays out, focused or not, and how many read with each key.
  const hiddenCandidates = topWeb
    ? snapshot.nodes.filter((node) => isWithin(node.ref, topWeb.ref) && !visible(node, []) && hiddenFieldInPage(node, topWeb))
    : [];
  const readers = new Map<string, number>();
  for (const node of hiddenCandidates) for (const key of keysOf(node)) readers.set(key, (readers.get(key) ?? 0) + 1);
  // Taken in by the hidden-field rule itself: focused now, or found focused earlier in this step and alone in its key.
  const takenHidden = (node: NativeAxNode) => !!topWeb && hiddenFieldInPage(node, topWeb) &&
    (!!node.focused || keysOf(node).some((key) => readers.get(key) === 1 && confirmedHidden?.has(key)));
  const scoped = topWeb ? snapshot.nodes.filter((node) => isWithin(node.ref, topWeb.ref) && laidOutInPage(node, topWeb, takenHidden)) : pageMissing ? [] : nodes;
  // Only fields the hidden-field rule took in are remembered, never zero-size fields kept for the viewport edge.
  const hiddenNodes = scoped.filter((node) => !visible(node, []) && takenHidden(node));
  // Remembered only when unambiguous now: a key two fields read with names neither once the focus moves.
  const hiddenFields = hiddenNodes.flatMap(keysOf).filter((key) => readers.get(key) === 1);

  // Modal sheets take over the window.
  const sheet = scoped.find((node) => node.role === 'AXSheet');
  const inScope = sheet ? scoped.filter((node) => isWithin(node.ref, sheet.ref)) : scoped;

  const origin = topWeb?.url && (browser || /^https?:/i.test(topWeb.url))
    ? classifyOrigin(topWeb.url, browser)
    : undefined;
  // Included fields can be offscreen; keep their closest ancestor's verified
  // origin even while they are plain inputs that a field plan may later mask.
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
  /** Where each control sits in the tree, to place explanatory lines in reading order. */
  const refs = new Map<string, string>();
  let hasSecure = false;
  let lastTextControl: Extract<InputHandoffControl, { kind: 'text' }> | undefined;
  /** Text fields laid out outside the page's visible area (a hidden code field the step took in is not one). */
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
        // Pair the preceding field as the account for password managers.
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
      // Static validation text can shift AX indices without changing a field.
      // Only depend on position when neither DOM id nor fingerprint is unique.
      const stable = (node.domId && domIds.get(node.domId) === 1) || fingerprints.get(node.fp) === 1;
      const frameArea = nestedAreas.filter((area) => isWithin(node.ref, area.ref))
        .sort((a, b) => b.ref.length - a.ref.length)[0];
      const frameOrigin = frameArea?.url ? classifyOrigin(frameArea.url, browser).origin : undefined;
      // Read back by position in `keptHidden` (session.ts), which leaves the name out.
      const identity = JSON.stringify([node.domId, node.fp, label, stable ? null : node.ref, frameOrigin]);
      // The browser's own view of the page (what the agent reads) may name the field by its placeholder or its visible
      // label, where accessibility here names it by its title ("Username" there, "Your username" here).
      const names = [...new Set([node.titleElement, node.title, node.desc, node.placeholder, node.help, nearbyLabel(node, textNodes, index)]
        .filter((name): name is string => !!name?.trim()).map(clip))];
      bindings.set(controlId, { kind: 'text', ref: node.ref, fp: node.fp, identity, secure: !!node.secure, names, ...(frameOrigin ? { frameOrigin } : {}) });
      refs.set(controlId, node.ref);
      return;
    }
    // Pop-ups, boxes and radios are the agent's to operate; they are read only to tell steps apart.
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
      // Placeholder keeps document order; filled in below.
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

  // Resolve radio placeholders into choices.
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

  const away = fieldsOutOfView(controls, offscreen);

  // Short pages: a few explanatory lines that are not field labels, so a changed message counts as a new step.
  const interactive = controls.filter((control) => control.kind !== 'note').length;
  if (interactive <= 12 && textNodes.length <= 24) {
    let added = 0;
    for (const { node, index } of textNodes) {
      if (added >= 3 || node.alert) continue;
      const text = textOf(node);
      if (!text || text.length < 4 || usedLabels.has(text)) continue;
      if (controls.some((control) => control.kind !== 'note' && control.label === text)) continue;
      // Insert before the first control that comes after this text in document order.
      const position = controlIndexAfter(inScope, controls, refs, index);
      controls.splice(position, 0, { id: id(), kind: 'note', tone: 'info', text });
      added++;
    }
  }

  // Exactly one primary action: the first labelled like a submit, after the last input the owner is asked for.
  const lastInput = controls.reduce((last, control, i) => (
    (control.kind === 'text' && !away.has(control.id)) || control.kind === 'choice' || control.kind === 'toggle' ? i : last
  ), -1);
  const primary = controls.findIndex(
    (control, i) => control.kind === 'button' && !control.link && i > lastInput && PRIMARY_LABEL.test(control.label),
  );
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
  const askedFields = controls.filter((control) => control.kind === 'text' && !away.has(control.id)).length;
  const labels = inScope.filter((node) => !TEXT_ROLES.has(node.role)).map((node) => textOf(node)).filter((text): text is string => !!text);
  let addressSaysLogin = false;
  try {
    if (topWeb?.url) addressSaysLogin = LOGIN_ADDRESS.test(new URL(topWeb.url).host + new URL(topWeb.url).pathname);
  } catch { /* an address that does not parse says nothing */ }
  const looksLikeLogin = addressSaysLogin || labels.some((text) => LOGIN_WORDS.test(text));
  // A browser page is covered by its web address: without one (or on file:, data:, blob:) it stays an ordinary form.
  const signIn =
    (!browser || /^https?:/i.test(topWeb?.url ?? '')) &&
    (fieldTypes.some((type) => SIGN_IN_SECRETS.has(type)) ||
      (looksLikeLogin && fieldTypes.some((type) => SIGN_IN_ACCOUNTS.has(type))));
  // Never expose a partial form, but retain its verified source for picture
  // input and page-read protection. A truncated tree may hide the password.
  if (snapshot.truncated || askedFields > INPUT_HANDOFF_MAX_CONTROLS) {
    throw new IncompleteFormError({
      source,
      ...(topWeb?.url ? { url: topWeb.url } : {}),
      signIn: signIn || (!!snapshot.truncated && /^https?:/i.test(topWeb?.url ?? '')),
    });
  }
  const capped = capControls(controls, bindings, away);
  const deviceCode = findDeviceCode(inScope, capped.some((control) => control.kind === 'text'));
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
  };
}

/**
 * Only what needs the owner: the text fields to type into, plus any error the
 * page shows about them. Buttons, pick lists and boxes stay with the agent, so
 * a step without a text field asks the owner for nothing.
 */
function ownerControls(controls: ScreenControl[]): InputHandoffControl[] {
  const shown = (control: ScreenControl): control is InputHandoffControl =>
    (control.kind === 'text' && control.contentType !== 'search') || (control.kind === 'note' && control.tone === 'error');
  // A search box alone (a page after sign-in) is not something the owner was asked for.
  if (!controls.some((control) => control.kind === 'text' && control.contentType !== 'search')) return [];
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

/**
 * Fields out of view that are not the owner's to fill: the owner is asked for what the window shows. A field scrolled
 * out of view next to a shown one (no button, link or option between them) is the rest of the same form and stays;
 * a newsletter box at the foot of a sign-in page does not. With nothing in view, the whole form is asked for.
 */
function fieldsOutOfView(controls: ScreenControl[], offscreen: ReadonlySet<string>): Set<string> {
  const order = controls.filter((control) => control.kind !== 'note');
  const inView = order.filter((control) => control.kind === 'text' && !offscreen.has(control.id));
  if (!offscreen.size || !inView.length) return new Set();
  const away = new Set<string>();
  // Each run of fields with nothing between them is one form: it is asked for whole if any of it is in view.
  for (let start = 0; start < order.length;) {
    if (order[start].kind !== 'text') { start++; continue; }
    let end = start;
    while (end < order.length && order[end].kind === 'text') end++;
    const run = order.slice(start, end);
    if (run.every((control) => offscreen.has(control.id))) for (const control of run) away.add(control.id);
    start = end;
  }
  return away;
}

/** Keep inputs and primary actions when a screen is crowded; links go first. */
function capControls(
  controls: ScreenControl[],
  bindings: Map<string, ControlBinding>,
  away: ReadonlySet<string>,
): ScreenControl[] {
  if (controls.length <= INPUT_HANDOFF_MAX_CONTROLS) return controls;
  const rank = (control: ScreenControl) =>
    control.kind === 'text' ? (away.has(control.id) ? 3 : 0)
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
  for (const control of controls) if (!keep.has(control.id)) bindings.delete(control.id);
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

/**
 * The field the agent named: its exact label, else the one label that differs only in case or spacing, else the one
 * field that goes by that name another way (placeholder, title, visible label). Two candidates are never a match.
 */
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

/**
 * Fields the plan leaves out stay on the page and off the card, but only fields of another form: a page
 * also lays out a search box, a newsletter address or a footer form (2026-12-07, a sign-in page whose
 * newsletter box at the bottom turned a username-and-password plan into a screenshot). A field next to a
 * planned one, with no button, link or option between them, is part of the same form, and a password or
 * a code is never left for nobody to fill: either rejects the plan.
 */
function leftOutFieldsElsewhere(controls: ScreenControl[], fields: Array<Extract<InputHandoffControl, { kind: 'text' }>>, used: Set<string>): boolean {
  const order = controls.filter((c) => c.kind !== 'note');
  for (const field of fields) {
    if (used.has(field.id)) continue;
    if (field.contentType === 'password' || field.contentType === 'one-time-code') return false;
    const at = order.findIndex((c) => c.id === field.id);
    for (const step of [-1, 1]) {
      for (let i = at + step; i >= 0 && i < order.length && order[i].kind === 'text'; i += step) {
        if (used.has(order[i].id)) return false;
      }
    }
  }
  return true;
}

/**
 * The planned form's own button: the first submit-like one after its last field, before any other field.
 * The page-wide pick follows the page's last input, which may be the left-out form's (its "Send").
 * None found: the host confirms with Return in the last field, which submits that field's own form.
 */
function markPlannedPrimary(controls: ScreenControl[], planned: Set<string>): void {
  for (const control of controls) if (control.kind === 'button') delete control.primary;
  const last = controls.reduce((at, control, i) => (planned.has(control.id) ? i : at), -1);
  for (let i = last + 1; i < controls.length; i++) {
    const control = controls[i];
    if (control.kind === 'text') return;
    if (control.kind === 'button' && !control.link && PRIMARY_LABEL.test(control.label)) {
      control.primary = true;
      return;
    }
  }
}

/** Validate the entire plan before replacing any field. Ambiguous labels never guess a target. */
export function applyFieldPlan(step: ExtractedStep, plan: HandoffFieldPlan[]): boolean {
  const fields = step.shown.filter((c): c is Extract<InputHandoffControl, { kind: 'text' }> => c.kind === 'text');
  const used = new Set<string>();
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
    // Splitting is meaningful only for codes; passwords must stay intact.
    if (split && (field.contentType !== 'one-time-code' || textBindings.some((b) => b.secure) ||
      field.targets.some((t) => !Number.isSafeInteger(t.length) || t.length! < 1 || t.length! > 64))) return false;
    const secure = textBindings.some((b) => b.secure) || field.contentType === 'password';
    const control = { ...originals[0], label: clip(field.label), contentType: secure ? 'password' as const : field.contentType };
    // One field can be partially filled; don't imply the whole code is present.
    if (!originals.every((c) => c.filled)) delete control.filled;
    replacements.push({ control, binding: {
      ...textBindings[0], secure, nativeSecure: textBindings[0].secure,
      ...(split ? { segments: textBindings.map((b, i) => ({ ...b, length: field.targets[i].length! })) } : {}),
    } });
  }
  if (!used.size || !leftOutFieldsElsewhere(step.controls, fields, used)) return false;
  const leftOut = new Set(fields.filter((c) => !used.has(c.id)).map((c) => c.id));
  const first = step.controls.findIndex((c) => used.has(c.id));
  step.controls = step.controls.filter((c) => !used.has(c.id));
  step.controls.splice(first, 0, ...replacements.map((r) => r.control));
  for (const id of used) step.bindings.delete(id);
  for (const { control, binding } of replacements) step.bindings.set(control.id, binding);
  step.hasSecure ||= replacements.some((r) => r.control.contentType === 'password');
  if (step.hasSecure || replacements.some((r) => r.control.contentType === 'one-time-code')) step.signIn = true;
  // The left-out fields keep their bindings, so a re-read still compares the whole page, but the owner is not asked.
  const planned = new Set(replacements.map((r) => r.control.id));
  // Every field the card showed is now planned or left out; fields out of view stay off it.
  step.shown = ownerControls(step.controls).filter((c) => c.kind !== 'text' || planned.has(c.id));
  if (leftOut.size) markPlannedPrimary(step.controls, planned);
  warnForEmbeddedPasswords(step.source, step.controls, step.bindings);
  step.signature = signatureOf(step.source, step.controls);
  return true;
}
