import { createElement } from "react";
import {
  createLucideIcon,
  type IconNode,
  type LucideIcon,
  type LucideProps,
} from "lucide-react-native";
import {
  projectSymbolDrawing,
  type ProjectIconColor,
  type ProjectSymbolName,
} from "@cindy/maker-shared";

const icons = new Map<string, LucideIcon>();

export function projectSymbolIcon(
  name: ProjectSymbolName,
  color: ProjectIconColor,
): LucideIcon {
  const drawing = projectSymbolDrawing(name, color);
  const cached = icons.get(drawing.id);
  if (cached) return cached;
  const icon = createLucideIcon(name, drawing.node as unknown as IconNode);
  const component = drawing.filled
    ? (((props: LucideProps) =>
        createElement(icon, { ...props, fill: props.fill ?? props.color })) as LucideIcon)
    : icon;
  icons.set(drawing.id, component);
  return component;
}
