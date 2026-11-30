/**
 * Packaged Pi extensions a plugin hands to every Pi session (`piExtensions`, schemaVersion 3 only).
 *
 * Unlike the hook control points, an extension here is not a request the Host screens: it runs
 * **inside the agent process** with the full Node permissions of the cyan task, so it sees the
 * complete tool input and result rather than a bounded summary, and no Host gate runs per call.
 * That is why the field is an independent permission row of its own in the install/update
 * confirmation (one row per declared file) and why the receipt records the approved paths:
 * a declaration written before this Host knew the field never loads silently after an upgrade.
 *
 * Paths are package-relative file paths (never absolute, never leaving the install directory);
 * the Host resolves them inside the install directory and appends them as `--extension` to the
 * Pi process of every local task. Nothing is written to the user's own Pi directories or to the
 * shared `.pi/extensions` discovery path.
 */

export const GHOST_PI_EXTENSIONS_MAX = 4;
/** Longest accepted package-relative path; argv space is shared with every other launch flag. */
export const GHOST_PI_EXTENSION_PATH_MAX_CHARS = 200;
/** Portable relative path shape: no drive letters, no backslashes, no spaces or controls. */
export const GHOST_PI_EXTENSION_PATH_RE = /^[A-Za-z0-9._/-]+$/;
/** Pi loads native TypeScript and JavaScript extension entries; anything else never starts. */
export const GHOST_PI_EXTENSION_ENTRY_SUFFIX_RE = /\.(?:ts|js|mjs)$/;

export type GhostPiExtensionsParse =
  | { ok: true; extensions: string[] }
  | { ok: false; reason: string };

/**
 * Validate the manifest declaration.
 *
 * `files` is the package's own file list when the caller has one (packaging and install
 * verification): every declared entry must name a real packaged file. Manifest validation has no
 * file listing and passes nothing — the shape, path and suffix rules still apply there, and the
 * installer's own file-existence checks remain the authority on whether the file is there.
 *
 * Duplicates are folded (the same file never starts twice); every other malformed entry is
 * rejected with a specific reason so authors can fix the package instead of guessing.
 */
export function parseGhostPiExtensions(value: unknown, files?: readonly string[]): GhostPiExtensionsParse {
  if (!Array.isArray(value) || value.length === 0 || value.length > GHOST_PI_EXTENSIONS_MAX) {
    return {
      ok: false,
      reason: `piExtensions must list 1–${GHOST_PI_EXTENSIONS_MAX} packaged Pi extension files`,
    };
  }
  const extensions: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > GHOST_PI_EXTENSION_PATH_MAX_CHARS ||
      !GHOST_PI_EXTENSION_PATH_RE.test(entry)
    ) {
      return {
        ok: false,
        reason: `piExtensions entry ${JSON.stringify(entry)} must be 1–${GHOST_PI_EXTENSION_PATH_MAX_CHARS} characters of [A-Za-z0-9._/-]`,
      };
    }
    if (entry.startsWith('/') || entry.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return {
        ok: false,
        reason: `piExtensions entry ${JSON.stringify(entry)} must be a package-relative path without "." or ".." segments`,
      };
    }
    if (!GHOST_PI_EXTENSION_ENTRY_SUFFIX_RE.test(entry)) {
      return { ok: false, reason: `piExtensions entry ${JSON.stringify(entry)} must end in .ts, .js or .mjs` };
    }
    if (files && !files.includes(entry)) {
      return { ok: false, reason: `piExtensions entry ${JSON.stringify(entry)} is not a file in this package` };
    }
    if (!extensions.includes(entry)) extensions.push(entry);
  }
  return { ok: true, extensions };
}
