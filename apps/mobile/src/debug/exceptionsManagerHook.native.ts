import type { NativeExceptionDecorator } from "./exceptionsManagerHook";

interface ExceptionsManagerLike {
  unstable_setExceptionDecorator?: (
    decorator: NativeExceptionDecorator | null,
  ) => void;
}

export function registerNativeExceptionDecorator(
  decorator: NativeExceptionDecorator,
): boolean {
  try {
    const loaded = require("react-native/Libraries/Core/ExceptionsManager") as
      | { default?: ExceptionsManagerLike }
      | ExceptionsManagerLike
      | undefined;
    const manager = (
      loaded && "default" in loaded ? loaded.default : loaded
    ) as ExceptionsManagerLike | undefined;
    if (typeof manager?.unstable_setExceptionDecorator !== "function") {
      return false;
    }
    manager.unstable_setExceptionDecorator(decorator);
    return true;
  } catch {
    return false;
  }
}
