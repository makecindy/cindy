import { Component, type ReactNode } from "react";
import { safeJsErrorComponent, type JsErrorComponent } from "./diagnosticEvents";

const taggedObjectErrors = new WeakMap<object, JsErrorComponent>();
const PRIMITIVE_TAG_TTL_MS = 5_000;
const MAX_PRIMITIVE_STRING_CHARS = 256;
let taggedPrimitiveError: { value: unknown; boundary: JsErrorComponent; at: number } | null = null;

export function tagRenderErrorBoundary(
  error: unknown,
  boundary: JsErrorComponent,
  now = Date.now(),
): void {
  const safe = safeJsErrorComponent(boundary);
  if (!safe) return;
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    if (!taggedObjectErrors.has(error)) {
      taggedObjectErrors.set(error, safe);
    }
    return;
  }
  if (typeof error === "string" && error.length > MAX_PRIMITIVE_STRING_CHARS) {
    taggedPrimitiveError = null;
    return;
  }
  const fresh = taggedPrimitiveError !== null
    && now >= taggedPrimitiveError.at
    && now - taggedPrimitiveError.at <= PRIMITIVE_TAG_TTL_MS;
  if (!fresh || !Object.is(taggedPrimitiveError!.value, error)) {
    taggedPrimitiveError = { value: error, boundary: safe, at: now };
  }
}

export function consumeRenderErrorBoundary(
  error: unknown,
  now = Date.now(),
): JsErrorComponent | undefined {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    const boundary = taggedObjectErrors.get(error);
    if (boundary) taggedObjectErrors.delete(error);
    return boundary;
  }
  if (!taggedPrimitiveError) return undefined;
  const expired = now < taggedPrimitiveError.at || now - taggedPrimitiveError.at > PRIMITIVE_TAG_TTL_MS;
  if (expired) {
    taggedPrimitiveError = null;
    return undefined;
  }
  if (Object.is(taggedPrimitiveError.value, error)) {
    const { boundary } = taggedPrimitiveError;
    taggedPrimitiveError = null;
    return boundary;
  }
  return undefined;
}

type Props = {
  name: JsErrorComponent;
  children: ReactNode;
};

type State = {
  failed: boolean;
  error: unknown;
};

export class RenderDiagnosticBoundary extends Component<Props, State> {
  state: State = { failed: false, error: undefined };

  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error };
  }

  render(): ReactNode {
    if (this.state.failed) {
      tagRenderErrorBoundary(this.state.error, this.props.name);
      throw this.state.error;
    }
    return this.props.children;
  }
}
