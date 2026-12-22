import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";

export function navigationPython(kind) {
  const custom = (kind === "pad" && process.env.CINDY_TEST_GAMEPAD_PYTHON) || process.env.CINDY_TEST_WGC_PYTHON;
  if (custom) return isAbsolute(custom) ? { executable: custom, flags: ["-B"] } : undefined;
  if (process.platform !== "win32" || (process.versions.electron && !process.defaultApp)) return;
  const executable = fileURLToPath(new URL("../../artifacts/cindy-test/gamepad-env/Scripts/python.exe", import.meta.url));
  return existsSync(executable) ? { executable, flags: ["-I", "-B"] } : undefined;
}
