import {
  ANNOTATION_MARK_INKS,
  type AnnotationMarkInk,
} from '@cindy/maker-shared/image-annotation-marks';
import {
  ANNOTATION_TOOLS,
  DEFAULT_ANNOTATION_PREFERENCE,
  type AnnotationTool,
  type AnnotationToolPreference,
} from './annotationEditor';

export const ANNOTATION_PREFERENCE_KEY = 'cindy:image-annotation-tool';

export function readAnnotationPreference(): AnnotationToolPreference {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(ANNOTATION_PREFERENCE_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return DEFAULT_ANNOTATION_PREFERENCE;
    const { tool, ink, size, filled } = raw as Record<string, unknown>;
    return {
      tool:
        tool !== 'select' && ANNOTATION_TOOLS.includes(tool as AnnotationTool)
          ? (tool as AnnotationTool)
          : DEFAULT_ANNOTATION_PREFERENCE.tool,
      ink: ANNOTATION_MARK_INKS.includes(ink as AnnotationMarkInk)
        ? (ink as AnnotationMarkInk)
        : DEFAULT_ANNOTATION_PREFERENCE.ink,
      size: size === 0 || size === 2 ? size : DEFAULT_ANNOTATION_PREFERENCE.size,
      filled: filled === true,
    };
  } catch {
    return DEFAULT_ANNOTATION_PREFERENCE;
  }
}

export function saveAnnotationPreference(preference: AnnotationToolPreference): void {
  const tool = preference.tool === 'select' ? readAnnotationPreference().tool : preference.tool;
  try {
    localStorage.setItem(ANNOTATION_PREFERENCE_KEY, JSON.stringify({ ...preference, tool }));
  } catch {
    return;
  }
}
