// Counsel Engineering OS -- path primitives (MAC-2).
// Provenance: ORIGINAL (Apache-2.0).
//
// Two separator worlds meet here and must not be confused:
//
//   MANIFEST PATHS are always POSIX ("/"), on every platform. This is not a new decision -- the
//   shipped PowerShell installer already writes them that way (verified against a real generated
//   manifest: 22 entries, zero backslashes). Keeping it means a manifest written on Windows is
//   readable on a Mac unchanged, which is the whole point. Never write a native path into a
//   manifest, and never compare a native path against a manifest key without converting first.
//
//   FILESYSTEM PATHS are native, produced only by path.join / path.resolve. Never built by string
//   concatenation, because that is what breaks on a path containing a space or a mixed separator.
//
// toNative() deliberately accepts BOTH separators on input. Manifests in the wild may have been
// written by any version of either implementation, and a reader that only accepts one of them
// turns a cosmetic difference into "your install is corrupt".

import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Absolute path to the runtime repo root, resolved from this file rather than process.cwd().
 * The caller's working directory is the user's project, not ours -- assuming otherwise is how a
 * skill invoked from somewhere else reads the wrong VERSION.
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Convert a native or mixed-separator relative path to its POSIX manifest form. */
export function toManifestPath(relative) {
  return String(relative).split(/[\\/]+/).filter(Boolean).join('/')
}

/** Convert a manifest path (or any mixed-separator path) to this platform's native form. */
export function toNative(manifestPath) {
  return String(manifestPath).split(/[\\/]+/).filter(Boolean).join(sep)
}

/**
 * Resolve a manifest path against a target root, refusing anything that escapes it.
 * A manifest is data, and data that has been on disk is data that can have been edited: a "path"
 * of "../../.ssh/config" must never resolve to a file the installer would then write or delete.
 */
export function resolveInTarget(targetRoot, manifestPath) {
  const root = resolve(targetRoot)
  const full = resolve(root, toNative(manifestPath))
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error(`path escapes target root: ${manifestPath}`)
  }
  return full
}

/** Join under the repo root. Native separators, safe with spaces. */
export function repoPath(...segments) {
  return join(REPO_ROOT, ...segments)
}
