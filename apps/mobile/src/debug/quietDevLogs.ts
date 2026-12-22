import { LogBox } from "react-native";
import {
  configureReanimatedLogger,
  ReanimatedLogLevel,
} from "react-native-reanimated";

export const DEBUGGER_WARNINGS_HINT = "Open debugger to view warnings.";

export function installDevLogFilters(isDev: boolean = __DEV__): void {
  if (!isDev) return;
  LogBox.ignoreLogs([DEBUGGER_WARNINGS_HINT]);
  configureReanimatedLogger({ level: ReanimatedLogLevel.warn, strict: false });
}
