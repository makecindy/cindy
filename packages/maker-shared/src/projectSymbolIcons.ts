import type { PROJECT_SYMBOLS, ProjectIconColor } from "./projectIcons.js";
import {
  PROJECT_FILLED_SYMBOL_NAMES,
  PROJECT_SYMBOL_DEFAULT_ACCENT_NODES,
  PROJECT_SYMBOL_NODES,
} from "./projectSymbolNodes.generated.js";

export type ProjectSymbolName = (typeof PROJECT_SYMBOLS)[number]["name"];

export type ProjectSymbolNode = readonly (readonly [tag: string, attrs: Readonly<Record<string, string>>])[];

export const PROJECT_SYMBOL_ICON_NODES: Readonly<Record<ProjectSymbolName, ProjectSymbolNode>> =
  PROJECT_SYMBOL_NODES;

const FILLED: ReadonlySet<string> = new Set(PROJECT_FILLED_SYMBOL_NAMES);
const DEFAULT_ACCENTS: Readonly<Partial<Record<ProjectSymbolName, ProjectSymbolNode>>> =
  PROJECT_SYMBOL_DEFAULT_ACCENT_NODES;

export type ProjectSymbolDrawing = {
  id: string;
  node: ProjectSymbolNode;
  filled: boolean;
};

export function projectSymbolDrawing(name: ProjectSymbolName, color: ProjectIconColor): ProjectSymbolDrawing {
  const accent = color === "default" ? DEFAULT_ACCENTS[name] : undefined;
  return {
    id: accent ? `${name}:accent` : name,
    node: accent ? [...PROJECT_SYMBOL_ICON_NODES[name], ...accent] : PROJECT_SYMBOL_ICON_NODES[name],
    filled: FILLED.has(name),
  };
}

export function projectSymbolPaintNode(node: ProjectSymbolNode, paint: string): ProjectSymbolNode {
  return node.map(([tag, attrs]) => [tag, {
    ...attrs,
    ...(attrs.fill === 'currentColor' ? { fill: paint } : {}),
    ...(attrs.stroke === 'currentColor' ? { stroke: paint } : {}),
  }]);
}
