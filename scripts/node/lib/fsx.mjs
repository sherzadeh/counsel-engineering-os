// Counsel Engineering OS -- atomic filesystem primitives (MAC-2).
// Provenance: ORIGINAL (Apache-2.0).
//
// THE INVARIANT, and the only one that matters here: a reader of the destination path sees either
// the complete old file or the complete new file. Never a truncated one, and never nothing at all
// if the write is interrupted. That is why nothing is ever written in place -- content goes to a
// temp file in the SAME directory (same filesystem, or rename stops being atomic and degrades to
// copy-then-delete) and is then renamed over the destination.
//
// Matching the shipped PowerShell (install-apply.ps1 Write-Atomic), with two deliberate
// divergences, both strictly safer and neither observable in the final file:
//
//   1. UNIQUE TEMP NAMES. PowerShell uses a fixed ".tmp-<name>", so two runs against one target
//      collide and the second clobbers the first's staging. We suffix with pid + a counter.
//   2. FSYNC BEFORE RENAME. Without it a crash between rename and flush can leave a file that
//      exists, is named correctly, and is empty -- the one outcome the invariant forbids.
//
// The Windows/POSIX split is real and is handled, not papered over: POSIX rename(2) atomically
// replaces an existing destination, while Windows fails with EPERM/EEXIST. So on Windows we clear
// the read-only attribute and unlink first -- exactly what the PowerShell does -- which leaves a
// sub-millisecond window where the destination is absent. On POSIX there is no such window. This
// is a platform difference in the guarantee, not a bug, and it is written down here so nobody
// "fixes" the POSIX path into the weaker Windows shape.

import { closeSync, existsSync, chmodSync, fsyncSync, mkdirSync, openSync, readdirSync,
         readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'

let tempCounter = 0

function tempSibling(destination) {
  const name = `.tmp-${basename(destination)}.${process.pid}.${tempCounter++}`
  return join(dirname(destination), name)
}

/** Create a directory and every missing parent. No-op if it already exists. */
export function ensureDir(directory) {
  mkdirSync(directory, { recursive: true })
}

/** Remove a file that may be marked read-only, as Windows marks files copied from some sources. */
function forceUnlink(path) {
  try {
    unlinkSync(path)
  } catch (err) {
    if (err && err.code === 'EPERM') {
      chmodSync(path, 0o666)
      unlinkSync(path)
      return
    }
    if (!err || err.code !== 'ENOENT') throw err
  }
}

function commit(tempPath, destination) {
  try {
    renameSync(tempPath, destination)
  } catch (err) {
    // Windows refuses rename-over-existing; POSIX does not and never reaches here.
    if (err && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EACCES')) {
      forceUnlink(destination)
      renameSync(tempPath, destination)
      return
    }
    throw err
  }
}

/**
 * Write text to `destination` atomically. `contents` is written as UTF-8 with NO byte-order mark
 * and no newline translation, matching [System.IO.File]::WriteAllText(..., UTF8Encoding($false)).
 * A BOM here would change the file's hash and make every manifest comparison disagree.
 */
export function writeAtomic(destination, contents) {
  ensureDir(dirname(destination))
  const temp = tempSibling(destination)
  const fd = openSync(temp, 'w')
  try {
    writeSync(fd, Buffer.from(contents, 'utf8'))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    commit(temp, destination)
  } catch (err) {
    forceUnlink(temp)
    throw err
  }
}

/**
 * Copy `sourceFile` onto `destination` atomically, byte for byte.
 * Used for staged files, where the bytes are already correct and must not be re-encoded --
 * round-tripping them through a string would normalise nothing visible and change the hash.
 */
export function copyAtomic(destination, sourceFile) {
  ensureDir(dirname(destination))
  const temp = tempSibling(destination)
  const bytes = readFileSync(sourceFile)
  const fd = openSync(temp, 'w')
  try {
    writeSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    commit(temp, destination)
  } catch (err) {
    forceUnlink(temp)
    throw err
  }
}

/** Read a file as UTF-8 text, stripping a leading BOM if some other tool put one there. */
export function readText(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export { existsSync, forceUnlink }

/** Best-effort cleanup of temp siblings left by an interrupted run. Never throws. */
export function sweepTemp(directory) {
  if (!existsSync(directory)) return 0
  let swept = 0
  for (const entry of readdirSync(directory)) {
    if (entry.startsWith('.tmp-')) {
      try { unlinkSync(join(directory, entry)); swept++ } catch { /* leave it; not worth failing a run */ }
    }
  }
  return swept
}
