export interface DocsPayloadContentBlock {
  type: 'text';
  text: string;
}

export interface DocsPayloadResult {
  content: DocsPayloadContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type DocsArtifactFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx';

export interface DocsArtifactMetadata {
  format: DocsArtifactFormat;
  title?: string;
  subtitle?: string;
  theme?: 'light' | 'dark' | 'navy';
  cover?: boolean;
  summary?: {
    kind: 'pages' | 'slides' | 'sheets' | 'rows' | 'bytes';
    value: number;
  };
}

export function artifactMetadata(metadata: DocsArtifactMetadata): DocsArtifactMetadata {
  return metadata;
}

export function okPayload(data: Record<string, unknown>): DocsPayloadResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }],
  };
}

export function errorPayload(
  errorCode: string,
  hint: string,
  data: Record<string, unknown> = {},
): DocsPayloadResult {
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
