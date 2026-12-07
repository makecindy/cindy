import type { PROJECT_SYMBOLS, ProjectIconColor } from "./projectIcons.js";
import {
  PROJECT_FILLED_SYMBOL_NAMES,
  PROJECT_SYMBOL_DEFAULT_ACCENT_NODES,
  PROJECT_SYMBOL_NODES,
} from "./projectSymbolNodes.generated.js";

export type ProjectSymbolName = (typeof PROJECT_SYMBOLS)[number]["name"];

/** One SVG element of a symbol: tag name and attributes, as Lucide stores it. */
export type ProjectSymbolNode = readonly (readonly [tag: string, attrs: Readonly<Record<string, string>>])[];

/**
 * The drawing of every project symbol, shared by Desktop and Mobile so both
 * show the same set. Add a symbol to PROJECT_SYMBOLS and run
 * `pnpm generate:project-symbols`; a missing drawing fails this assignment.
 */
export const PROJECT_SYMBOL_ICON_NODES: Readonly<Record<ProjectSymbolName, ProjectSymbolNode>> =
  PROJECT_SYMBOL_NODES;

const FILLED: ReadonlySet<string> = new Set(PROJECT_FILLED_SYMBOL_NAMES);
const DEFAULT_ACCENTS: Readonly<Partial<Record<ProjectSymbolName, ProjectSymbolNode>>> =
  PROJECT_SYMBOL_DEFAULT_ACCENT_NODES;

export type ProjectSymbolDrawing = {
  /** Stable per name and variant, so each app can cache one component for it. */
  id: string;
  node: ProjectSymbolNode;
  /** Cindy's marks are filled shapes: the app fills them with the symbol color instead of stroking. */
  filled: boolean;
};

/**
 * The drawing of a symbol in a color. A brand accent (CindyMark's red earring)
 * shows only with the default color; any chosen color draws the plain mark.
 */
export function projectSymbolDrawing(name: ProjectSymbolName, color: ProjectIconColor): ProjectSymbolDrawing {
  const accent = color === "default" ? DEFAULT_ACCENTS[name] : undefined;
  return {
    id: accent ? `${name}:accent` : name,
    node: accent ? [...PROJECT_SYMBOL_ICON_NODES[name], ...accent] : PROJECT_SYMBOL_ICON_NODES[name],
    filled: FILLED.has(name),
  };
}
