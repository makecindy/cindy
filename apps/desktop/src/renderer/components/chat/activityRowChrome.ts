import { CHAT_COLOR_TRANSITION_CLASS } from './chatChrome';

export const ACTIVITY_ROW_RADIUS_CLASS = 'rounded-lg';

export const ACTIVITY_ROW_HOVER_SURFACE_CLASS = 'hover:bg-[var(--msg-code-inline-bg)]';

export const ACTIVITY_ROW_COLOR_TRANSITION_CLASS =
  CHAT_COLOR_TRANSITION_CLASS;

export const ACTIVITY_ROW_CHEVRON_SLOT_CLASS =
  `ml-auto flex h-[18px] w-[18px] shrink-0 items-center justify-center ${ACTIVITY_ROW_RADIUS_CLASS} ${ACTIVITY_ROW_COLOR_TRANSITION_CLASS} text-[var(--msg-tool-card-chevron)] group-hover:bg-[var(--cmd-palette-item-hover)]`;

export const WORK_STEP_CHEVRON_CLASS = 'work-step-chevron inline-flex shrink-0 text-[var(--msg-tool-card-chevron)]';
