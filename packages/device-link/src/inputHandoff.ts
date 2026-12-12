export const INPUT_HANDOFF_GHOST_ID = "cindy-input-handoff";
export const INPUT_HANDOFF_LOCAL_CHANNEL = "input-handoff:submit";
export const INPUT_HANDOFF_REMOTE_LOCAL_CHANNEL = "plugin-oauth:submit-input";
export const INPUT_HANDOFF_LOCAL_PICTURE_CHANNEL = "input-handoff:picture";
export const INPUT_HANDOFF_LOCAL_RAISE_CHANNEL = "input-handoff:raise";
export const INPUT_HANDOFF_REMOTE_PICTURE_CHANNEL = "plugin-oauth:open-input-picture";
export const INPUT_HANDOFF_REMOTE_PICTURE_ANSWER_CHANNEL = "plugin-oauth:answer-input-picture";
export const INPUT_HANDOFF_VALUE_MAX_CHARS = 4096;
export const INPUT_HANDOFF_MAX_CONTROLS = 40;
export const INPUT_HANDOFF_MAX_OPTIONS = 200;
export const INPUT_HANDOFF_LABEL_MAX_CHARS = 300;
export const INPUT_HANDOFF_TOTAL_VALUE_MAX_CHARS = 8192;
export const INPUT_HANDOFF_PRESENTATION_LABEL_CHARS = 80;
export const INPUT_HANDOFF_ACTION_ID = "step";
export const INPUT_HANDOFF_PICTURE_MAX_BYTES = 330_000;
export const INPUT_HANDOFF_PICTURE_MAX_SIDE = 4096;
export const INPUT_HANDOFF_PICTURE_TEXT_ID = "typed";
export const INPUT_HANDOFF_QR_TEXT_MAX_CHARS = 2048;

export type InputHandoffContentType =
  | "text"
  | "username"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "password"
  | "one-time-code"
  | "search";

export interface InputHandoffOption {
  id: string;
  label: string;
}

export type InputHandoffControl =
  | {
      id: string;
      kind: "text";
      label: string;
      contentType: InputHandoffContentType;
      placeholder?: string;
      multiline?: true;
      filled?: true;
      suggestions?: InputHandoffOption[];
    }
  | { id: string; kind: "note"; text: string; tone: "error" };

export type InputHandoffPhase =
  | "reading"
  | "ready"
  | "working"
  | "finishing"
  | "succeeded"
  | "cancelled"
  | "failed"
  | "expired";

export type InputHandoffOriginWarning =
  | "insecure"
  | "ip-address"
  | "local-host"
  | "local-file"
  | "punycode"
  | "embedded-frame";

export type InputHandoffFailure =
  | "permission"
  | "target_gone"
  | "unreadable"
  | "action_failed"
  | "timeout"
  | "unsupported"
  | "origin_changed"
  | "picture_unavailable"
  | "nothing_to_fill"
  | "screen_locked";

export interface InputHandoffSource {
  app: string;
  window?: string;
  origin?: string;
  warning?: InputHandoffOriginWarning;
}

export interface InputHandoffHolder {
  local?: true;
  deviceId?: string;
  name?: string;
  platform?: "mobile" | "desktop";
}

export interface InputHandoffSnapshot {
  kind: "input_handoff";
  requestId: string;
  revision: number;
  phase: InputHandoffPhase;
  purpose: string;
  note?: string;
  holder?: InputHandoffHolder;
  requester?: string;
  command?: string;
  source: InputHandoffSource;
  stepNumber: number;
  controls: InputHandoffControl[];
  finishingUntil?: number;
  failure?: InputHandoffFailure;
  agentControlled?: true;
  agentPicture?: true;
  accountVerification?: true;
  remoteInput?: true;
  terminal?: true;
  picture?: true;
  liveView?: true;
  directSignIn?: true;
  preferRemoteForm?: true;
  deviceCode?: InputHandoffDeviceCode;
  qr?: "scan" | "scanned";
}

export interface InputHandoffQr {
  text: string;
  url?: string;
}

export interface InputHandoffQrLink {
  url: string;
  site: string;
  web: boolean;
}

export interface InputHandoffDeviceCode {
  code: string;
  url: string;
  origin: string;
}

export interface InputHandoffPicture {
  mime: "image/jpeg";
  width: number;
  height: number;
  data: string;
  qr?: InputHandoffQr;
}

export type InputHandoffValues = Record<string, string>;

export type InputHandoffAction =
  | { kind: "submit" }
  | { kind: "fill" }
  | { kind: "tap"; x: number; y: number };

export interface InputHandoffSubmission {
  expectedRevision: number;
  values: InputHandoffValues;
  action: InputHandoffAction;
}

export type InputHandoffDecision = {
  kind: "input_handoff";
  action: "done" | "cancel" | "stay" | "refresh" | "claim" | "picture";
  expectedRevision: number;
};

export interface InputHandoffPresentation {
  requestId: string;
  revision: number;
  purpose: string;
  source: InputHandoffSource;
  command: string | null;
  controls: Array<{ id: string; kind: string; label: string }>;
  picture: boolean;
  qr: boolean;
}

export interface InputHandoffOffer {
  kind: "input-entry";
  state: string;
  presentation: InputHandoffPresentation;
  picture?: InputHandoffPicture;
}

export interface InputHandoffValueReply {
  kind: "input-value";
  state: string;
  submission: InputHandoffSubmission;
}

const fail = () => new Error("INPUT_HANDOFF_UNAVAILABLE");

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail();
  return raw as Record<string, unknown>;
}

function keysWithin(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key));
}

const fraction = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

const controlId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value);

const label = (value: unknown, allowEmpty = false): value is string =>
  typeof value === "string" &&
  value.length <= INPUT_HANDOFF_LABEL_MAX_CHARS &&
  (allowEmpty || value.length > 0) &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);

export function parseInputHandoffValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > INPUT_HANDOFF_VALUE_MAX_CHARS ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
  )
    throw fail();
  return value;
}

export function isInputHandoffDeviceCode(raw: unknown): raw is InputHandoffDeviceCode {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const v = raw as Record<string, unknown>;
  if (!keysWithin(v, ["code", "url", "origin"])) return false;
  if (typeof v.code !== "string" || !/^[A-Z0-9](?:[A-Z0-9-]{1,22}[A-Z0-9])$/.test(v.code)) return false;
  if (typeof v.url !== "string" || v.url.length > 2048 || typeof v.origin !== "string") return false;
  let url: URL;
  try {
    url = new URL(v.url);
  } catch {
    return false;
  }
  return url.protocol === "https:" && !url.username && !url.password && url.origin === v.origin;
}

const qrText = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= INPUT_HANDOFF_QR_TEXT_MAX_CHARS &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);

const QR_BLOCKED_SCHEMES = new Set(["javascript", "vbscript", "data", "file", "blob", "about", "filesystem"]);

function qrLinkOf(text: string): InputHandoffQrLink | null {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  if (!scheme || QR_BLOCKED_SCHEMES.has(scheme)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (scheme === "http" || scheme === "https") return url.host ? { url: text, site: url.host, web: true } : null;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? { url: text, site: scheme, web: false } : null;
}

export function inputHandoffQrContent(text: string): InputHandoffQr | null {
  const clean = text.trim();
  if (!qrText(clean)) return null;
  return qrLinkOf(clean) ? { text: clean, url: clean } : { text: clean };
}

export function inputHandoffQrLink(qr: InputHandoffQr): InputHandoffQrLink | null {
  if (qr.url === undefined || qr.url !== qr.text) return null;
  return qrLinkOf(qr.url);
}

export function parseInputHandoffQr(raw: unknown): InputHandoffQr {
  const v = object(raw);
  if (!keysWithin(v, ["text"], ["url"]) || !qrText(v.text)) throw fail();
  if (v.url === undefined) return { text: v.text };
  if (typeof v.url !== "string" || !inputHandoffQrLink({ text: v.text, url: v.url })) throw fail();
  return { text: v.text, url: v.url };
}

export function inputHandoffPresentation(snapshot: InputHandoffSnapshot): InputHandoffPresentation {
  return {
    requestId: snapshot.requestId,
    revision: snapshot.revision,
    purpose: snapshot.purpose,
    source: {
      app: snapshot.source.app,
      ...(snapshot.source.window !== undefined
        ? { window: snapshot.source.window.slice(0, INPUT_HANDOFF_PRESENTATION_LABEL_CHARS) }
        : {}),
      ...(snapshot.source.origin !== undefined ? { origin: snapshot.source.origin } : {}),
      ...(snapshot.source.warning !== undefined ? { warning: snapshot.source.warning } : {}),
    },
    command: snapshot.command ?? null,
    controls: snapshot.controls
      .filter((control) => control.kind !== "note")
      .map((control) => ({
        id: control.id,
        kind: control.kind,
        label: control.label.slice(
          0,
          INPUT_HANDOFF_PRESENTATION_LABEL_CHARS,
        ),
      })),
    picture: snapshot.picture === true,
    qr: snapshot.picture === true && snapshot.qr === "scan",
  };
}

export function parseInputHandoffPicture(raw: unknown): InputHandoffPicture {
  const v = object(raw);
  const side = (n: unknown) =>
    Number.isSafeInteger(n) && (n as number) > 0 && (n as number) <= INPUT_HANDOFF_PICTURE_MAX_SIDE;
  if (
    !keysWithin(v, ["mime", "width", "height", "data"], ["qr"]) ||
    v.mime !== "image/jpeg" ||
    !side(v.width) ||
    !side(v.height) ||
    typeof v.data !== "string" ||
    v.data.length === 0 ||
    v.data.length > Math.ceil(INPUT_HANDOFF_PICTURE_MAX_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(v.data)
  )
    throw fail();
  return {
    mime: "image/jpeg",
    width: v.width as number,
    height: v.height as number,
    data: v.data,
    ...(v.qr !== undefined ? { qr: parseInputHandoffQr(v.qr) } : {}),
  };
}

function parseSource(raw: unknown): InputHandoffSource {
  const v = object(raw);
  if (
    !keysWithin(v, ["app"], ["window", "origin", "warning"]) ||
    !label(v.app) ||
    (v.window !== undefined && !label(v.window, true)) ||
    (v.origin !== undefined && (typeof v.origin !== "string" || v.origin.length > 512)) ||
    (v.warning !== undefined &&
      !["insecure", "ip-address", "local-host", "local-file", "punycode", "embedded-frame"].includes(
        String(v.warning),
      ))
  )
    throw fail();
  return {
    app: v.app as string,
    ...(v.window !== undefined ? { window: v.window as string } : {}),
    ...(v.origin !== undefined ? { origin: v.origin as string } : {}),
    ...(v.warning !== undefined ? { warning: v.warning as InputHandoffOriginWarning } : {}),
  };
}

export function parseInputHandoffPresentation(raw: unknown): InputHandoffPresentation {
  const v = object(raw);
  if (
    !keysWithin(v, ["requestId", "revision", "purpose", "source", "command", "controls", "picture", "qr"]) ||
    typeof v.picture !== "boolean" ||
    typeof v.qr !== "boolean" ||
    (v.qr && !v.picture) ||
    typeof v.requestId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(v.requestId) ||
    !Number.isSafeInteger(v.revision) ||
    (v.revision as number) < 0 ||
    typeof v.purpose !== "string" ||
    v.purpose.length > 1000 ||
    (v.command !== null && (typeof v.command !== "string" || v.command.length > 2000)) ||
    !Array.isArray(v.controls) ||
    v.controls.length > INPUT_HANDOFF_MAX_CONTROLS
  )
    throw fail();
  const controls = v.controls.map((entry) => {
    const control = object(entry);
    if (
      !keysWithin(control, ["id", "kind", "label"]) ||
      !controlId(control.id) ||
      control.kind !== "text" ||
      !label(control.label, true)
    )
      throw fail();
    return { id: control.id as string, kind: control.kind as string, label: control.label as string };
  });
  return {
    requestId: v.requestId,
    revision: v.revision as number,
    purpose: v.purpose,
    source: parseSource(v.source),
    command: v.command as string | null,
    controls,
    picture: v.picture as boolean,
    qr: v.qr as boolean,
  };
}

export function parseInputHandoffOffer(raw: unknown): InputHandoffOffer {
  const v = object(raw);
  if (
    !keysWithin(v, ["kind", "state", "presentation"], ["picture"]) ||
    v.kind !== "input-entry" ||
    typeof v.state !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(v.state)
  )
    throw fail();
  const presentation = parseInputHandoffPresentation(v.presentation);
  if (presentation.picture !== (v.picture !== undefined)) throw fail();
  const picture = v.picture !== undefined ? parseInputHandoffPicture(v.picture) : undefined;
  if (picture && presentation.qr !== (picture.qr !== undefined)) throw fail();
  return {
    kind: "input-entry",
    state: v.state,
    presentation,
    ...(picture ? { picture } : {}),
  };
}

export function parseInputHandoffSubmission(raw: unknown): InputHandoffSubmission {
  const v = object(raw);
  if (
    !keysWithin(v, ["expectedRevision", "values", "action"]) ||
    !Number.isSafeInteger(v.expectedRevision) ||
    (v.expectedRevision as number) < 0
  )
    throw fail();
  const rawValues = object(v.values);
  const entries = Object.entries(rawValues);
  if (entries.length > INPUT_HANDOFF_MAX_CONTROLS) throw fail();
  const values: InputHandoffValues = {};
  let total = 0;
  for (const [id, value] of entries) {
    if (!controlId(id)) throw fail();
    values[id] = parseInputHandoffValue(value);
    if ((total += values[id].length) > INPUT_HANDOFF_TOTAL_VALUE_MAX_CHARS) throw fail();
  }
  const action = object(v.action);
  let parsed: InputHandoffAction;
  if ((action.kind === "submit" || action.kind === "fill") && keysWithin(action, ["kind"]))
    parsed = { kind: action.kind };
  else if (action.kind === "tap" && keysWithin(action, ["kind", "x", "y"]) && fraction(action.x) && fraction(action.y))
    parsed = { kind: "tap", x: action.x, y: action.y };
  else throw fail();
  return { expectedRevision: v.expectedRevision as number, values, action: parsed };
}

export function parseInputHandoffValueReply(raw: unknown): InputHandoffValueReply {
  const v = object(raw);
  if (
    !keysWithin(v, ["kind", "state", "submission"]) ||
    v.kind !== "input-value" ||
    typeof v.state !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(v.state)
  )
    throw fail();
  return { kind: "input-value", state: v.state, submission: parseInputHandoffSubmission(v.submission) };
}

export function parseInputHandoffDecision(raw: unknown): InputHandoffDecision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (
    !keysWithin(v, ["kind", "action", "expectedRevision"]) ||
    v.kind !== "input_handoff" ||
    !["done", "cancel", "stay", "refresh", "claim", "picture"].includes(String(v.action)) ||
    !Number.isSafeInteger(v.expectedRevision) ||
    (v.expectedRevision as number) < 0
  )
    return null;
  return {
    kind: "input_handoff",
    action: v.action as InputHandoffDecision["action"],
    expectedRevision: v.expectedRevision as number,
  };
}

export function validateInputHandoffSubmissionForStep(
  snapshot: Pick<InputHandoffSnapshot, "revision" | "controls" | "picture">,
  submission: InputHandoffSubmission,
): boolean {
  if (submission.expectedRevision !== snapshot.revision) return false;
  if (submission.action.kind === "tap")
    return snapshot.picture === true && Object.keys(submission.values).length === 0;
  if (submission.action.kind === "fill" && snapshot.picture !== true) return false;
  const fields = new Set(snapshot.controls.filter((control) => control.kind === "text").map((control) => control.id));
  return Object.entries(submission.values).every(([id, value]) => fields.has(id) && typeof value === "string");
}

export function isInputHandoffActionable(snapshot: InputHandoffSnapshot): boolean {
  return !snapshot.terminal && snapshot.phase === "ready";
}

export function inputHandoffHeldElsewhere(
  snapshot: Pick<InputHandoffSnapshot, "holder">,
  viewer: { local: true } | { deviceId: string | null },
): boolean {
  const holder = snapshot.holder;
  if (!holder) return false;
  if ("local" in viewer) return holder.local !== true;
  return holder.local === true || !viewer.deviceId || holder.deviceId !== viewer.deviceId;
}

export function inputHandoffStepKey(
  snapshot: Pick<InputHandoffSnapshot, "requestId" | "stepNumber" | "controls" | "picture" | "qr">,
): string {
  const shape = (snapshot.picture ? "p|" : "") + (snapshot.qr ? `q:${snapshot.qr}|` : "") + snapshot.controls
    .map((c) => (c.kind === "note" ? `n:${c.id}` : `t:${c.id}:${c.label}:${c.contentType}`))
    .join("|");
  let hash = 5381;
  for (let i = 0; i < shape.length; i++) hash = ((hash << 5) + hash + shape.charCodeAt(i)) | 0;
  return `${snapshot.requestId}:${snapshot.stepNumber}:${(hash >>> 0).toString(36)}`;
}
