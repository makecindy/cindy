const DRAWIO_URI_PATTERN =
  /^(?:(?:https?|mailto):|data:(?:page\/id|action\/json),|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

interface DrawioSanitizerWindow {
  DOM_PURIFY_CONFIG?: Record<string, unknown>;
}

export function restrictDrawioLinks(target: DrawioSanitizerWindow): void {
  target.DOM_PURIFY_CONFIG = {
    ...target.DOM_PURIFY_CONFIG,
    ALLOWED_URI_REGEXP: DRAWIO_URI_PATTERN,
  };
}
