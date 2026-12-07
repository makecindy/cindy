import { CHAT_COLOR_TRANSITION_CLASS } from './chatChrome';

/**
 * Compact activity-row chrome shared by tool rows, work-group thinking rows,
 * and system interruption rows. Timeline disclosures follow their labels;
 * standalone rows retain their trailing slot. Both use the same radius and hover surface. Radius is DESIGN.md §5 inner-control 8px. Do not use the
 * lg radius utility here: it follows user radius; this inner surface has a fixed
 * radius under the existing local-theme contract.
 */

/** Compact row surface radius. Pair with padding on the clickable row. */
export const ACTIVITY_ROW_RADIUS_CLASS = 'rounded-lg';

/** Row surface that lifts on hover. Pair with `group` on the clickable row. */
export const ACTIVITY_ROW_HOVER_SURFACE_CLASS = 'hover:bg-[var(--msg-code-inline-bg)]';

/** Color hover. DESIGN.md §14.4: new transitions must cite motion tokens;
 *  `transition-colors` alone uses Tailwind's hardcoded duration/easing. */
export const ACTIVITY_ROW_COLOR_TRANSITION_CLASS =
  CHAT_COLOR_TRANSITION_CLASS;

/** Fixed 18×18 trailing chevron slot. Always reserve the column; hover paints
 *  the small rounded well behind the glyph (`group-hover` on the row). */
export const ACTIVITY_ROW_CHEVRON_SLOT_CLASS =
  `ml-auto flex h-[18px] w-[18px] shrink-0 items-center justify-center ${ACTIVITY_ROW_RADIUS_CLASS} ${ACTIVITY_ROW_COLOR_TRANSITION_CLASS} text-[var(--msg-tool-card-chevron)] group-hover:bg-[var(--cmd-palette-item-hover)]`;

/** In a work timeline the disclosure follows its label; the whole row remains the hit target. */
export const WORK_STEP_CHEVRON_CLASS = 'work-step-chevron inline-flex shrink-0 text-[var(--msg-tool-card-chevron)]';
