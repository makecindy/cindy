import type { InputHandoffControl, InputHandoffOption } from '@cindy/device-link';

export type ScreenControl =
  | InputHandoffControl
  | { id: string; kind: 'button'; label: string; primary?: true; link?: true }
  | { id: string; kind: 'choice'; label: string; options: InputHandoffOption[]; selected?: string }
  | { id: string; kind: 'toggle'; label: string; checked: boolean }
  | { id: string; kind: 'note'; text: string; tone: 'heading' | 'info' };

export interface NativeAxNode {
  ref: string;
  role: string;
  subrole?: string;
  depth: number;
  fp: string;
  title?: string;
  desc?: string;
  placeholder?: string;
  help?: string;
  domId?: string;
  titleElement?: string;
  value?: string;
  enabled?: boolean;
  focused?: boolean;
  required?: boolean;
  frame?: number[];
  alert?: boolean;
  secure?: boolean;
  hasValue?: boolean;
  checked?: boolean;
  url?: string;
  options?: string[];
  expanded?: boolean;
}

export interface NativeWindowRef {
  windowId?: number;
  index: number;
  title: string;
}

export interface NativeAxSnapshot {
  pid: number;
  app: string;
  bundleId: string;
  frontmost: boolean;
  window: NativeWindowRef & { frame: number[]; modal?: boolean };
  nodes: NativeAxNode[];
  truncated?: boolean;
  secureFocused?: boolean;
}

export interface NativeWindowList {
  frontmost: number;
  apps: Array<{
    pid: number;
    app: string;
    bundleId: string;
    controlDenied?: boolean;
    windows: Array<NativeWindowRef & { frame: number[]; focused: boolean; minimized: boolean }>;
  }>;
}

export type NativeActKind = 'press' | 'text' | 'key';

export interface NativeActRequest {
  pid: number;
  window: NativeWindowRef;
  ref: string;
  fp: string;
  kind: NativeActKind;
  value?: string;
  allowFocusAdvance?: boolean;
}

export type NativeActResult =
  | { ok: true; method?: string; unverified?: boolean }
  | { ok?: false; error: string };

export type ControlBinding =
  | { kind: 'press'; ref: string; fp: string }
  | { kind: 'text'; ref: string; fp: string; identity: string; secure: boolean; nativeSecure?: boolean; frameOrigin?: string; names?: string[]; segments?: Array<{ ref: string; fp: string; identity: string; secure: boolean; length: number }> };

export interface WindowCapture {
  jpeg: Buffer;
  width: number;
  height: number;
  area: number[];
  windowFrame: number[];
}

export type WindowCaptureError = 'permission' | 'unavailable' | 'target_gone' | 'locked';

export interface FoundQr {
  capture: WindowCapture;
  text: string;
}

export type PointerRequest =
  | { kind: 'tap'; pid: number; window: NativeWindowRef; windowFrame: number[]; area: number[]; point: [number, number] }
  | { kind: 'type'; pid: number; window: NativeWindowRef; windowFrame: number[]; value: string; submit: boolean; secure: boolean };

export interface HandoffTarget {
  pid: number;
  app: string;
  bundleId: string;
  window: NativeWindowRef;
  minimized?: boolean;
}

export interface HandoffFieldPlan {
  label: string;
  contentType: 'text' | 'username' | 'password' | 'one-time-code';
  targets: Array<{ label: string; length?: number }>;
}
