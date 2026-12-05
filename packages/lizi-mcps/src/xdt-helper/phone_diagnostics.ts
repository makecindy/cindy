import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type PhoneDiagnosticResult =
  | { ok: true; message: string }
  | { ok: false; errorCode: string; message: string };

export type PhoneDiagnosticsCallback = (context: LiziMcpSessionContext, purpose: string) => PhoneDiagnosticResult;

export function registerPhoneDiagnosticsTool(registry: XdtHelperToolRegistry, getContext: () => LiziMcpSessionContext, request: PhoneDiagnosticsCallback): void {
  registry.register({
    name: 'request_phone_diagnostic_logs',
    category: 'control',
    description: 'Ask the same-account phone that sent the current task message and is viewing this task to share its redacted diagnostic logs. Returns immediately; the phone asks its owner to enable recording or confirm upload. If recording was off, only records after enabling will be available: ask the owner to reproduce the issue and then tap Upload on the card; do not immediately request again. The owner may decline. Logs arrive as a user message attachment in a later turn, not in the tool result. If unavailable, ask the owner to export manually from Settings → Developer → Debug logs.',
    inputShape: { purpose: z.string().trim().min(1).max(400).describe('One short sentence explaining why the diagnostic logs are needed; shown on the phone.') },
    handler: async ({ purpose }) => {
      const context = getContext();
      if (!context.sessionId && context.hostCaller?.kind === 'plugin')
        return errorPayload('UNSUPPORTED_CAPABILITY', 'Phone diagnostics require the calling task; plugins have none.');
      const result = request(context, purpose);
      return result.ok ? okPayload({ message: result.message }) : errorPayload(result.errorCode, result.message);
    },
  });
}
