import { extractToolResultDiagnostics, projectToolResultPresentation, type ToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';

export const TOOL_RESULT_PERSIST_CONTENT_LIMIT = 8 * 1024;

export const TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX =
  '\n\n[tool result truncated: stored first 8KB]';

export function compactToolCardResult(
  text: string, limit: number, diagnostics?: ToolResultDiagnostics, preservePresentation = false,
): string | null {
  return compactToolCardResultWithProjection(text, limit, diagnostics, projectToolResultPresentation, preservePresentation);
}

export function compactToolCardResultWithProjection(
  text: string,
  limit: number,
  diagnostics: ToolResultDiagnostics | undefined,
  projectPresentation: typeof projectToolResultPresentation,
  preservePresentation = false,
): string | null {
  const presentationField = /^(?:xdt_(?:card_id|anchor_card_id|card_turn_end|delivered_files|saved_files|image_urls?|video_urls?|audio_urls?|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)|cindy_process_media(?:_omitted)?)$/;
  if (preservePresentation && (text.includes('cindy_process_media') || text.includes('xdt-file://'))) {
    return null;
  }
  if (!/xdt_(?:card_id|anchor_card_id|card_turn_end|delivered_files|saved_files|image_url|video_url|audio_url|audio_tracks|media_produced|images_in_card|audio_in_card)|_xdt_(?:render_image|audio_tracks|model_files|actions)/.test(text)) {
    return null;
  }
  try {
    const payload = JSON.parse(text);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const encoder = new TextEncoder();
    if (
      preservePresentation
      && payload.truncated === true
      && encoder.encode(text).length <= limit
      && Object.keys(payload).every(
        key => key === 'ok' || key === 'truncated' || key === 'diagnostics' || key === 'preview' || presentationField.test(key),
      )
    ) {
      return null;
    }
    const source = projectPresentation(payload);

    const summary: Record<string, unknown> = {};
    let hasReference = false;
    const fits = (): boolean => encoder.encode(JSON.stringify(summary)).length <= limit;
    const add = (key: string, value: unknown): boolean => {
      if (value === undefined) return false;
      const serialized = JSON.stringify(value);
      if (!serialized || encoder.encode(serialized).length > 2048) return false;
      summary[key] = value;
      if (fits()) return true;
      delete summary[key];
      return false;
    };

    for (const key of ['xdt_card_id', 'xdt_anchor_card_id']) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0 && value.length <= 128 && add(key, value)) {
        hasReference = true;
      }
    }
    for (const key of ['ok', '_xdt_render_image', 'xdt_images_in_card', 'xdt_audio_in_card', 'xdt_card_turn_end']) {
      if (typeof source[key] === 'boolean' && add(key, source[key])) {
        hasReference = true;
      }
    }
    for (const key of ['xdt_image_url', 'xdt_video_url', 'xdt_audio_url']) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0 && add(key, value)) {
        hasReference = true;
      }
    }

    if (typeof payload.ok === 'boolean') summary.ok = payload.ok;
    summary.truncated = true;
    if (diagnostics && !preservePresentation) summary.diagnostics = diagnostics;
    if (!fits()) {
      delete summary.diagnostics;
      if (!fits()) return null;
    }

    let remainingItems = 64;
    for (const key of [
      'xdt_delivered_files', 'xdt_saved_files', 'xdt_image_urls', 'xdt_video_urls', 'xdt_audio_urls', 'xdt_audio_tracks',
      '_xdt_audio_tracks', 'xdt_media_produced', '_xdt_model_files',
    ]) {
      const value = source[key];
      if (!Array.isArray(value) || value.length === 0) continue;
      if (preservePresentation && value.length > remainingItems) return null;
      const kept: unknown[] = [];
      for (const entry of value.slice(0, 64)) {
        if (remainingItems === 0) break;
        const entryJson = JSON.stringify(entry);
        if (!entryJson || encoder.encode(entryJson).length > 2048) continue;
        kept.push(entry);
        summary[key] = kept;
        if (!fits()) {
          kept.pop();
          break;
        }
        remainingItems -= 1;
      }
      if (kept.length > 0) {
        summary[key] = kept;
        hasReference = true;
      } else {
        delete summary[key];
      }
    }

    const actions = source._xdt_actions as Record<string, unknown> | undefined;
    if (actions && typeof actions === 'object' && !Array.isArray(actions) &&
        typeof actions.provider === 'string' && typeof actions.jobId === 'string' &&
        Array.isArray(actions.buttons) && actions.buttons.length > 0 && add('_xdt_actions', actions)) {
      hasReference = true;
    }
    if (!hasReference) return null;
    if (preservePresentation) {
      for (const value of [payload, source]) {
        for (const [key, field] of Object.entries(value)) {
          if (!presentationField.test(key)) continue;
          if (!Object.hasOwn(summary, key) || JSON.stringify(summary[key]) !== JSON.stringify(field)) return null;
        }
      }
      if (diagnostics) summary.diagnostics = diagnostics;
      if (!fits()) delete summary.diagnostics;
    }

    summary.preview = '';
    const overhead = encoder.encode(JSON.stringify(summary)).length;
    if (overhead > limit) {
      delete summary.preview;
      return fits() ? JSON.stringify(summary) : null;
    }
    let previewLen = Math.min(1024, Math.floor((limit - overhead) / 6));
    if (previewLen > 0) {
      const last = text.charCodeAt(previewLen - 1);
      if (last >= 0xd800 && last <= 0xdbff) previewLen -= 1;
    }
    summary.preview = text.slice(0, previewLen);
    return JSON.stringify(summary);
  } catch { return null; }
}

export function createToolResultTextCap(extractDiagnostics: typeof extractToolResultDiagnostics) {
  return function capToolResultTextForPersist(
    text: string,
    limit = TOOL_RESULT_PERSIST_CONTENT_LIMIT,
  ): string {
    if (text.length <= limit) return text;
    const diagnostics = extractDiagnostics(text);
    const cardSummary = compactToolCardResult(text, limit, diagnostics);
    if (cardSummary !== null) return cardSummary;
    const diagnosticFooter = diagnostics ? `\n\n[tool result diagnostics: ${JSON.stringify(diagnostics)}]` : '';
    const suffix = (diagnosticFooter.length + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX.length <= limit
      ? diagnosticFooter : '') + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX;
    let cut = Math.max(0, limit - suffix.length);
    const lastKept = text.charCodeAt(cut - 1);
    if (cut > 0 && lastKept >= 0xd800 && lastKept <= 0xdbff) cut -= 1;
    return `${structuredClone(text.slice(0, cut))}${suffix}`;
  };
}

export const capToolResultTextForPersist = createToolResultTextCap(extractToolResultDiagnostics);

export function capImportedToolResultContent(role: string, content: unknown): unknown {
  if (role !== 'tool_result' || typeof content !== 'string') return content;
  return capToolResultTextForPersist(content);
}
