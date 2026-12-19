const frame = /^at ((?:[A-Za-z_$][\w$]*\.){1,32}(?:[\w$-]+|<init>|<clinit>))\((Native Method|Unknown Source|[\w$-]+\.(?:java|kt)(?::\d{1,8})?|SourceFile(?::\d{1,8})?)\)$/;
const cause = /^Caused by: (?:[A-Za-z_$][\w$]*\.){1,32}[\w$]+(?:Exception|Error)$/;
const nativeHeader = /^(native-tombstone(?:-signals|-libs|-system|-symbols)?|backtrace)(?:: | )(.+)$/;
const nativeToken = /^(?:SIG(?:SEGV|BUS|ABRT|FPE|ILL|TRAP|KILL|SYS|PIPE)|(?:SEGV|BUS|FPE|ILL|SI)_[A-Z0-9_]{1,20}|lib(?:hermes|react|jsi|fabric|turbomodule|reanimated|worklets|cindy|onnx|webrtc|yoga|fbjni)[\w.-]{0,48}\.so|lib(?:c|art|android_runtime|log|utils|c\+\+_shared|hwui|GLESv2|EGL|binder|m|dl)\.so|_Z[NKTSV]?\d[\w$.]{3,116}|Java_(?:com_facebook|app_cindy|android|expo)_[\w]{2,100})$/;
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

export function crashEvidence(reason: unknown, raw: unknown, anr?: string) {
  if (reason === 'anr' && (!anr || !anrPattern.test(anr) || !/^trace=(available|truncated)\|/.test(anr))) {
    return { stack: undefined, kind: 'unavailable' };
  }
  const lines: string[] = [];
  let size = 0;
  let truncated = false;
  if (typeof raw === 'string') {
    for (const input of raw.slice(0, 8192).split('\n')) {
      const line = input.trim();
      if (!line || line.length > 512 || credential.test(line)) continue;
      let accepted: string | undefined;
      if (reason === 'java_crash' || reason === 'anr') {
        if (reason === 'anr' && anr?.endsWith('owner=matched') && line.startsWith('owner: ') && frame.test(line.slice(7))) {
          accepted = line.replace(/\([\w$-]+\.(?:java|kt)(?=[:)])/g, '(SourceFile');
        } else if (frame.test(line)) {
          accepted = line.replace(/\([\w$-]+\.(?:java|kt)(?=[:)])/g, '(SourceFile');
        } else if (reason === 'java_crash' && cause.test(line)) {
          accepted = line;
        }
      } else if (reason === 'native_crash') {
        const match = nativeHeader.exec(line);
        if (match) {
          const tokens = match[2]!.split(', ').filter(token => nativeToken.test(token));
          if (tokens.length) {
            accepted = match[1] + (match[1] === 'backtrace' ? ' ' : ': ') + tokens.join(', ');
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
  const stack = lines.some(line => !line.startsWith('Caused by:')) ? lines.join('\n') : undefined;
  const kind = !stack ? 'unavailable' : reason === 'native_crash' ? 'native_tokens'
    : reason === 'anr' ? 'anr_frames' : 'java_frames';
  return { stack, kind: truncated && stack ? kind + '_truncated' : kind };
}

const originPattern = /^(?:\d{1,5}(?:\.\d{1,5}){1,3}|unknown)\((?:\d{1,12}|unknown)\)@(?:[a-f0-9]{32}|embedded|unknown)\|start=(?:\d{1,14}|u)\|sample=(?:\d{1,14}|u)$/;
const duration = '(?:u|0|1|10|100|1000|5000|15000|60000|300000|1800000)';
const count = '(?:u|0|1|2|4|8|16|32|64|128|256)';
const workPattern = new RegExp(
  `^cpu=${duration}/${duration}\\|bg=${duration}\\|svc=(?:none|chat|work|upload|multiple|unknown)` +
  `\\|link=(?:stopped|connecting|online|unknown)\\|win=${duration}\\|q=${count}/${count}` +
  `\\|rc=${count}\\|retry=${count}\\|io=${duration}\\|to=${count}$`,
);
const anrPattern = /^trace=(?:available|missing|failed|truncated)\|timeout=(?:input|service|broadcast|provider|unknown)\|wait=(?:monitor|object|park|binder|unknown)\|owner=(?:matched|unknown)$/;

export function safeProcessEvidence(data: { origin?: unknown; work?: unknown; anr?: unknown; summaryMs?: unknown; reason?: unknown }) {
  const { origin, work, anr, summaryMs } = data;
  return {
    ...(typeof origin === 'string' && origin.length <= 120 && originPattern.test(origin) ? { origin } : {}),
    ...(typeof work === 'string' && work.length <= 160 && workPattern.test(work) ? { work } : {}),
    ...(data.reason === 'anr' && typeof anr === 'string' && anr.length <= 96 && anrPattern.test(anr) ? { anr } : {}),
    ...(typeof summaryMs === 'number' && Number.isSafeInteger(summaryMs) && summaryMs > 0 && summaryMs < 1e14 ? { summaryMs } : {}),
  };
}
