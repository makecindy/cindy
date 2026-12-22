export interface ToolPayloadContentBlock {
  type: 'text';
  text: string;
}

export interface ToolPayloadResult {
  content: ToolPayloadContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export function okPayload(data: Record<string, unknown>): ToolPayloadResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: true, ...data }),
      },
    ],
  };
}

export function errorPayload(
  errorCode: string,
  hint: string,
  data: Record<string, unknown> = {},
): ToolPayloadResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, errorCode, data: { ...data, hint } }),
      },
    ],
    isError: true,
  };
}

export function controlErrorPayload(failure: { errorCode: string; message: string }) {
  const detail = failure.errorCode === 'PRECONDITION_FAILED'
    && 'reason' in failure && failure.reason === 'HOST_PROFILE_RELEASE_FAILED'
    ? { reason: failure.reason } : undefined;
  return errorPayload(failure.errorCode, failure.message, detail);
}
