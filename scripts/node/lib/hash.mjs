// Counsel Engineering OS -- hashing primitives (MAC-2).
// Provenance: ORIGINAL (Apache-2.0).
//
// THE LOAD-BEARING CONTRACT: these must produce byte-for-byte the same digests as the PowerShell
// implementation, because a manifest written by one and read by the other must agree. If they
// disagree, a user who installs on Windows and repairs on a Mac has every owned file reported as
// locally modified, and repair either restores over their work or refuses to run. That is the
// silent-corruption path this whole programme exists to avoid.
//
// PowerShell equivalents being matched, verbatim from the shipped scripts:
//   file:   (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLower()
//   string: [BitConverter]::ToString(
//             [SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($s))
//           ).Replace("-","").ToLower()
//
// Two details that look cosmetic and are not:
//   - LOWERCASE HEX. Get-FileHash returns uppercase; the shipped code calls .ToLower() at every
//     call site, and doctor/uninstall compare with a plain -ne. A single uppercase digest written
//     into a manifest reads as "locally modified" for that file forever.
//   - NO BOM, EVER, on the string path. .NET's Encoding.UTF8.GetBytes does not emit a preamble
//     (unlike a UTF8Encoding constructed for a *stream*), so the bytes hashed are the plain UTF-8
//     encoding of the text. Node's 'utf8' matches that exactly. Prepending a BOM here would shift
//     every region hash and silently invalidate every AGENTS.md always-on-rules region.
//
// Files are hashed as RAW BYTES -- never read as text, never newline-normalised. A CRLF file and
// its LF twin are different files and must hash differently, which is what lets the installer
// notice a real local edit.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** SHA-256 of a file's raw bytes, lowercase hex. Matches Get-FileHash -Algorithm SHA256. */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** SHA-256 of a string's UTF-8 bytes (no BOM), lowercase hex. Matches the region_sha path. */
export function sha256Text(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

/** SHA-256 of a Buffer, lowercase hex. For callers that already hold bytes. */
export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
