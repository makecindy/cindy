import type { ReactNode } from "react";
import type {
  NativePreviewButtonProps,
  NativePreviewHeaderProps,
} from "./PreviewNativeChrome.types";

export const NATIVE_PREVIEW_CHROME = false;

export function NativePreviewButton(_: NativePreviewButtonProps): ReactNode {
  return null;
}

export function NativePreviewLabel(_: { text: string }): ReactNode {
  return null;
}

export function NativePreviewGroup(_: { children: ReactNode }): ReactNode {
  return null;
}

export function NativePreviewLoadingPill(_: { label: string; testID?: string }): ReactNode {
  return null;
}

export function NativePreviewHeader(_: NativePreviewHeaderProps): ReactNode {
  return null;
}
