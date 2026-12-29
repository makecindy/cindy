const frame = /^at ((?:[A-Za-z_$][\w$-]*\.)(?:[A-Za-z_$-][\w$-]*\.){0,31}(?:[\w$-]+|<init>|<clinit>))\((Native [Mm]ethod|Unknown [Ss]ource(?::-?\d{1,8})?|unavailable(?::-?\d{1,8})?|[RD]8\$\$SyntheticClass(?::-?\d{1,8})?|[\w$-]+\.(?:java|kt)(?::-?\d{1,8})?|SourceFile(?::-?\d{1,8})?)\)$/;
const cause = /^Caused by: (?:[A-Za-z_$][\w$]*\.){1,32}[\w$]+(?:Exception|Error)$/;
const faultHeader = /^native-fault: tid=[1-9]\d{0,9} signal=([1-9]|[1-5]\d|6[0-4]) code=-?\d{1,10}$/;
const faultFrame = /^#(?:\d|1\d|2[0-3]) pc [1-9a-f][0-9a-f]{0,15} (unknown|lib[\w.+-]{1,70}\.so) \(BuildId: (-|(?:[0-9a-f]{2}){4,64})\)$/;
const nativeHeader = /^(native-tombstone(?:-signals|-libs|-system|-symbols)?|backtrace)(?:: | )(.+)$/;
const nativeToken = /^(?:SIG(?:SEGV|BUS|ABRT|FPE|ILL|TRAP|KILL|SYS|PIPE)|(?:SEGV|BUS|FPE|ILL|SI)_[A-Z0-9_]{1,20}|lib(?:hermes|react|jsi|fabric|turbomodule|reanimated|worklets|cindy|onnx|webrtc|yoga|fbjni)[\w.-]{0,48}\.so|lib(?:appmodules|expo-modules-(?:core|jsi|v2|worklets)|expo-updates|gesturehandler|rnscreens|c|art|android_runtime|log|utils|c\+\+_shared|hwui|GLESv[23]|EGL|binder|m|dl|vulkan|gui|ui|webviewchromium|monochrome(?:_64|_32|_64_32|_32_64|_trichrome)?|skia|android|nativewindow|surfaceflinger|renderengine)\.so|_Z[NKTSV]?\d[\w$.]{3,116}|Java_(?:com_facebook|app_cindy|android|expo)_[\w]{2,100})$/;
const credential = /(?:gh[pousr]_|github_pat_|sk-|eyJ[\w-]+\.|AKIA|AIza|Bearer_|xox[baprs]-)/i;
const state = '(?:active|inactive|background|unknown)';
const action = '(?:home|auth|settings|plugins|session|desktop|resource|companion|other)';
const scene = new RegExp(`^${state}(?:>${state}){0,2}\\|${action}(?:>${action}){0,3}\\|heap=(?:low|mid|high|critical|unknown)\\|age=(?:\\d{1,9}s|u)$`);

export function safeCrashId(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:exit|java):\d{1,14}:\d{1,10}$/.test(value) ? value : undefined;
}

export function safeCrashScene(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 && scene.test(value) ? value : undefined;
}

export function safeCrashThread(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:main|mqt_(?:js|native_modules)(?:_#)?|RenderThread|js|unknown)$/.test(value)
    ? value : undefined;
}

export function safeCrashClass(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 120 && !credential.test(value)
    && /^(?:[A-Za-z_$][\w$]*\.){0,32}[A-Za-z_$][\w$]*$/.test(value) ? value : undefined;
}

function normalizeJavaFrame(line: string): string | undefined {
  const match = frame.exec(line);
  if (!match) return undefined;
  const target = match[1]!;
  const rawLoc = match[2]!;
  if (/^Native [Mm]ethod$/.test(rawLoc)) return `at ${target}(Native Method)`;
  if (/^(?:Unknown [Ss]ource|unavailable|[RD]8\$\$SyntheticClass)(?::-?\d{1,8})?$/.test(rawLoc)) {
    return `at ${target}(Unknown Source)`;
  }
  const positive = /:(\d{1,8})$/.exec(rawLoc)?.[1];
  return `at ${target}(SourceFile${positive ? ':' + positive : ''})`;
}

const nativeTraceStatePattern = /^native-trace: (missing|failed|truncated|invalid|invalid_gzip|invalid_text|invalid_wire|invalid_pid|invalid_tid|invalid_signal|mismatch|no_frames)(?:\n|$)/;
const nativeFallbackStates = new Set([
  'truncated',
  'no_frames',
  'invalid_wire',
  'invalid_text',
  'invalid_tid',
  'invalid_signal',
  'invalid',
]);
const segvFallbackStates = new Set([
  'truncated',
  'no_frames',
  'invalid_wire',
  'invalid_tid',
]);

export function crashEvidence(reason: unknown, raw: unknown, anr?: string, status?: unknown) {
  if (
    reason === 'anr' &&
    (!anr || !anrPattern.test(anr) || !/^trace=(available|truncated)\|/.test(anr) || /\|state=(?:pid_mismatch|no_main)$/.test(anr))
  ) {
    return { stack: undefined, kind: 'unavailable' };
  }
  const native = reason === 'native_crash';
  const segv = reason === 'signaled' && status === 11;
  const traceState = (native || segv) && typeof raw === 'string'
    ? nativeTraceStatePattern.exec(raw)?.[1] : undefined;
  const allowTokens =
    (native && (traceState === undefined || nativeFallbackStates.has(traceState))) ||
    (segv && traceState !== undefined && segvFallbackStates.has(traceState));
  const lines: string[] = [];
  const anrNativeLines: string[] = [];
  let fault = false;
  let size = 0;
  let truncated = false;
  let anrNativeSize = 0;
  let anrNativeTruncated = false;
  if (typeof raw === 'string') {
    for (const input of raw.slice(0, 8192).split('\n')) {
      const line = input.trim();
      if (!line || line.length > 512 || credential.test(line)) continue;
      let accepted: string | undefined;
      if (reason === 'java_crash' || reason === 'anr') {
        if (reason === 'anr' && anr?.includes('|owner=matched') && line.startsWith('owner: ')) {
          const normalized = normalizeJavaFrame(line.slice(7));
          if (normalized) accepted = 'owner: ' + normalized;
        } else {
          const normalized = normalizeJavaFrame(line);
          if (normalized) {
            accepted = normalized;
          } else if (reason === 'java_crash' && cause.test(line)) {
            accepted = line;
          } else if (reason === 'anr' && lines.length === 0) {
            const nativeMatch = faultFrame.exec(line);
            if (nativeMatch && (nativeMatch[1] === 'unknown' ? nativeMatch[2] !== '-' : nativeToken.test(nativeMatch[1]!))) {
              if (anrNativeTruncated || anrNativeLines.length >= 16 || anrNativeSize + line.length + 1 > 1200) {
                anrNativeTruncated = true;
              } else {
                anrNativeLines.push(line);
                anrNativeSize += line.length + 1;
              }
            }
          }
        }
      } else if (native || segv) {
        const header = faultHeader.exec(line);
        if (!traceState && !lines.length && header && (!segv || header[1] === '11')) {
          fault = true;
          accepted = line;
        } else if (fault) {
          const match = faultFrame.exec(line);
          if (match && (match[1] === 'unknown' ? match[2] !== '-' : nativeToken.test(match[1]!))) {
            accepted = line;
          }
        } else if (allowTokens) {
          const match = nativeHeader.exec(line);
          if (match) {
            const tokens = match[2]!.split(', ').filter(token => nativeToken.test(token));
            if (tokens.length) {
              accepted = match[1] + (match[1] === 'backtrace' ? ' ' : ': ') + tokens.join(', ');
            }
          }
        }
      }
      if (!accepted) continue;
      if (lines.length >= 16 || size + accepted.length + 1 > 1200) {
        truncated = true;
        break;
      }
      lines.push(accepted);
      size += accepted.length + 1;
    }
  }
  if (reason === 'anr' && lines.length === 0 && anrNativeLines.length > 0) {
    return {
      stack: anrNativeLines.join('\n'),
      kind: anrNativeTruncated ? 'anr_native_frames_truncated' : 'anr_native_frames',
    };
  }
  if (fault && lines.length < 2) return { stack: undefined, kind: 'unavailable' };
  const stack = lines.some(line => !line.startsWith('Caused by:')) ? lines.join('\n') : undefined;
  if (traceState) return { stack, kind: 'native_trace_' + traceState };
  const kind = !stack ? 'unavailable' : fault ? 'native_frames' : (native || segv) ? 'native_tokens'
    : reason === 'anr' ? 'anr_frames' : 'java_frames';
  return { stack, kind: truncated && stack ? kind + '_truncated' : kind };
}

const originPattern = /^(?:\d{1,5}(?:\.\d{1,5}){1,3}|unknown)\((?:\d{1,12}|unknown)\)@(?:[a-f0-9]{32}|embedded|unknown)\|start=(?:\d{1,14}|u)\|sample=(?:\d{1,14}|u)$/;
const duration = '(?:u|0|1|10|100|1000|5000|15000|60000|300000|1800000)';
const count = '(?:u|0|1|2|4|8|16|32|64|128|256)';
const workPattern = new RegExp(
  `^cpu=${duration}/${duration}\\|bg=${duration}\\|svc=(?:none|chat|work|upload|multiple|unknown)` +
  `\\|link=(?:stopped|connecting|online|unknown)\\|win=${duration}\\|q=${count}/${count}` +
  `\\|rc=${count}\\|retry=${count}\\|io=${duration}\\|to=${count}` +
  `(?:\\|thr=(?:idle|js|modules|ui|render|gc|net|webview|media|binder|other|inherit|tap|pool|kotlin|expo|image|art|cindy|u)` +
  `\\|js=${duration}\\|by=(?:js|native)(?:\\|top=(?:(?:0|25|50|75)/(?:0|25|50|75)|u/u))?)?$`,
);
const resourcePattern = /^(?:main|webview|other|unknown)\|(?:cpu=\d{1,3}%\|win=\d{1,9}s\|bg=\d{1,9}s\|limit=\d{1,3}%|cpu|binder|other|none)$/;
const processClassPattern = /^(?:main|webview|other|unknown)$/;
const processClassReasons = new Set(['low_memory', 'signaled', 'native_crash']);
const anrPattern = /^trace=(?:available|missing|failed|truncated)\|timeout=(?:input|service|broadcast|provider|job|unknown)\|wait=(?:monitor|object|park|binder|idle|sleep|unknown)\|owner=(?:matched|unknown)(?:\|state=(?:runnable|blocked|waiting|native|sleeping|suspended|gc|native_dump|pid_mismatch|no_main|unknown))?$/;

export function safeProcessEvidence(data: {
  origin?: unknown;
  work?: unknown;
  anr?: unknown;
  summaryMs?: unknown;
  reason?: unknown;
  resource?: unknown;
  processClass?: unknown;
}) {
  const { origin, work, anr, summaryMs, resource, processClass } = data;
  return {
    ...(typeof origin === 'string' && origin.length <= 120 && originPattern.test(origin) ? { origin } : {}),
    ...(typeof work === 'string' && work.length <= 160 && workPattern.test(work) ? { work } : {}),
    ...(data.reason === 'anr' && typeof anr === 'string' && anr.length <= 120 && anrPattern.test(anr) ? { anr } : {}),
    ...(data.reason === 'excessive_resource' && typeof resource === 'string' && resource.length <= 64
      && resourcePattern.test(resource) ? { resource } : {}),
    ...(typeof data.reason === 'string' && processClassReasons.has(data.reason)
      && typeof processClass === 'string' && processClassPattern.test(processClass)
      ? { processClass: processClass as 'main' | 'webview' | 'other' | 'unknown' } : {}),
    ...(typeof summaryMs === 'number' && Number.isSafeInteger(summaryMs) && summaryMs > 0 && summaryMs < 1e14 ? { summaryMs } : {}),
  };
}
