/**
 * Turning a storage key into a path on disk, or into a URL.
 *
 * Both conversions live here, once, because both are easy to get almost right:
 * a second copy of the path check is the one that forgets symlinks, and a second
 * copy of the URL form is the one that forgets to encode `#`.
 */

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** What makes a path start at the root; a backslash only where it is a separator. */
const LEADING_SEPARATORS = sep === "\\" ? /^[\\/]+/ : /^\/+/;

/**
 * Whether `target` lies outside `root`, comparing the paths as text.
 *
 * Only a whole `..` segment counts: a file really named `..notes` stays inside.
 *
 * @param root - The absolute root directory.
 * @param target - The absolute path to place.
 * @returns `true` when the path leaves the root.
 */
function isOutside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/**
 * Follow the links of the deepest part of a path that exists.
 *
 * A key being saved names a file that is not there yet, so the check falls back
 * to the closest folder that is. `lstat` decides what exists, not `stat`: a
 * dangling link has no target, but writing through it would create one.
 *
 * @param target - The absolute path.
 * @returns The real path, or `null` when a link in it points at nothing.
 */
function realExistingPath(target: string): string | null {
  let current = target;
  for (;;) {
    try {
      lstatSync(current);
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const parent = dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) throw error;
      current = parent;
    }
  }
  try {
    return realpathSync(current);
  } catch {
    return null;
  }
}

/**
 * Resolve an untrusted path under a root directory, or refuse it.
 *
 * Refused: `..` that climbs out, another drive, a null byte, and a symlink inside the
 * root that points out of it. A root that is itself a link is fine, because both sides
 * are compared after following links. A leading slash means the root itself, which is
 * how `req.path` and many stored keys are written.
 *
 * It is synchronous so that every caller shares it, `resolveDownloadPath`
 * included, whose signature is. The cost is one `lstat` and two `realpath`.
 *
 * @param root - The directory the path is confined to.
 * @param path - The untrusted path.
 * @returns The absolute path, or `null` when it leaves the root.
 */
export function confinePath(root: string, path: string): string | null {
  const local = path.replace(LEADING_SEPARATORS, "");
  if (local.includes("\0") || isAbsolute(local)) return null;
  const base = resolve(root);
  const target = resolve(base, local);
  if (isOutside(base, target)) return null;

  const realBase = realExistingPath(base);
  const realTarget = realExistingPath(target);
  if (realBase === null || realTarget === null) return null;
  return isOutside(realBase, realTarget) ? null : target;
}

/**
 * Encode a storage key for the path of a URL, keeping its slashes.
 *
 * Without it a key holding `#` or `?` yields a URL that stops there, and one
 * holding `%` yields a URL that names another object.
 *
 * @param key - The storage key.
 * @returns The key with every segment percent-encoded.
 */
export function encodeKeyForUrl(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}
