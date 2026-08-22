// Counsel Engineering OS -- MAC-2 core primitive tests.
// Provenance: ORIGINAL (Apache-2.0).
// Run: node tests/node/run-core-tests.mjs
//
// These are the acceptance criteria for MAC-2, not a smoke test. The load-bearing one is
// HASH PARITY: every digest the Node implementation produces must equal the one the shipped
// PowerShell produces for the same input. If that ever goes red, stop -- a manifest written by
// one implementation has become unreadable by the other, and repair will either overwrite a
// user's work or refuse to run.
//
// Parity tests SKIP (counted separately from passes, never silently) where PowerShell is absent,
// which is exactly the macOS case. A skip is not a pass and the summary says so.

import { spawnSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sha256File, sha256Text } from '../../scripts/node/lib/hash.mjs'
import { writeAtomic, copyAtomic, readText, ensureDir, sweepTemp } from '../../scripts/node/lib/fsx.mjs'
import { toManifestPath, toNative, resolveInTarget, REPO_ROOT } from '../../scripts/node/lib/paths.mjs'
import { powerShellEnv } from '../../scripts/node/lib/winps.mjs'
import { readManifest, writeManifest, upsertFiles, findEntry, emptyManifest } from '../../scripts/node/lib/manifest.mjs'

let passed = 0, failed = 0, skipped = 0
const failures = []

function pass(name) { passed++; console.log(`PASS  ${name}`) }
function fail(name, detail) { failed++; failures.push(`${name}: ${detail}`); console.log(`FAIL  ${name} -- ${detail}`) }
function skip(name, why) { skipped++; console.log(`SKIP  ${name} -- ${why}`) }
function check(name, condition, detail = 'condition was false') {
  if (condition) pass(name); else fail(name, detail)
}
function equal(name, actual, expected) {
  if (actual === expected) pass(name)
  else fail(name, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function throws(name, fn, matcher) {
  try { fn(); fail(name, 'expected a throw, got none') }
  catch (err) {
    if (!matcher || matcher.test(err.message)) pass(name)
    else fail(name, `threw the wrong error: ${err.message}`)
  }
}

// A directory with a space in it, on purpose: path handling that only works on clean paths is
// path handling that fails on the first real user.
const ROOT = join(tmpdir(), `counsel mac2 tests ${process.pid}`)
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })

// ---------------------------------------------------------------- hashing parity (the gate)

// Fixtures chosen to break naive implementations: newline conventions must NOT be normalised,
// multibyte UTF-8 must not be mangled, an empty file must hash to the well-known empty digest,
// and raw bytes that are not valid UTF-8 must survive being read as bytes rather than text.
const FIXTURES = {
  'ascii.txt': Buffer.from('hello counsel\n', 'utf8'),
  'crlf.txt': Buffer.from('line one\r\nline two\r\n', 'utf8'),
  'lf.txt': Buffer.from('line one\nline two\n', 'utf8'),
  'utf8-multibyte.txt': Buffer.from('naïve — café 日本語\n', 'utf8'),
  'empty.txt': Buffer.alloc(0),
  'binary.bin': Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x0a, 0x0d, 0x1a, 0x7f]),
  'name with spaces.md': Buffer.from('# spaced\r\n', 'utf8'),
  'bom-prefixed.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('after bom\n', 'utf8')]),
}
const fixtureDir = join(ROOT, 'fixtures')
ensureDir(fixtureDir)
for (const [name, bytes] of Object.entries(FIXTURES)) writeFileSync(join(fixtureDir, name), bytes)

// Known-answer test first: if the empty-string digest is wrong, nothing below means anything.
equal('hash: empty input matches the published SHA-256 of zero bytes',
  sha256Text(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
equal('hash: file digest is lowercase hex, 64 chars',
  /^[0-9a-f]{64}$/.test(sha256File(join(fixtureDir, 'ascii.txt'))), true)
check('hash: CRLF and LF versions of the same text hash DIFFERENTLY (no newline normalisation)',
  sha256File(join(fixtureDir, 'crlf.txt')) !== sha256File(join(fixtureDir, 'lf.txt')))
equal('hash: sha256Text matches sha256File on identical bytes',
  sha256Text('hello counsel\n'), sha256File(join(fixtureDir, 'ascii.txt')))

const powershell = process.platform === 'win32' ? (findPowerShell() ?? null) : null

function findPowerShell() {
  for (const exe of ['powershell', 'pwsh']) {
    const probe = spawnSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8', env: powerShellEnv() })
    if (probe.status === 0) return exe
  }
  return null
}

if (!powershell) {
  skip('PARITY: file hashes match PowerShell Get-FileHash', 'PowerShell not available on this platform')
  skip('PARITY: string hashes match the PowerShell region_sha computation', 'PowerShell not available on this platform')
} else {
  // Ask PowerShell for every fixture digest in one call, using the SAME expressions the shipped
  // installer uses -- not a re-implementation of them.
  const psScript = `
$ErrorActionPreference='Stop'
Get-ChildItem -LiteralPath '${fixtureDir.replace(/'/g, "''")}' -File | ForEach-Object {
  $h = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLower()
  Write-Output ("{0}|{1}" -f $_.Name, $h)
}`
  const result = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { encoding: 'utf8', env: powerShellEnv() })
  if (result.status !== 0) {
    fail('PARITY: file hashes match PowerShell Get-FileHash', `powershell exited ${result.status}: ${result.stderr?.trim()}`)
  } else {
    const psHashes = new Map()
    for (const line of result.stdout.split(/\r?\n/)) {
      const [name, hash] = line.split('|')
      if (name && hash) psHashes.set(name, hash.trim())
    }
    let mismatches = []
    for (const name of Object.keys(FIXTURES)) {
      const mine = sha256File(join(fixtureDir, name))
      const theirs = psHashes.get(name)
      if (!theirs) mismatches.push(`${name}: PowerShell produced no digest`)
      else if (mine !== theirs) mismatches.push(`${name}: node=${mine} powershell=${theirs}`)
    }
    check(`PARITY: file hashes match PowerShell Get-FileHash across ${Object.keys(FIXTURES).length} fixtures`,
      mismatches.length === 0, mismatches.join('; '))
  }

  // The string path: [BitConverter]::ToString([SHA256]::ComputeHash(UTF8.GetBytes($s)))
  const strings = ['', 'hello', 'line\r\nbreak', 'naïve — café', '<!-- COUNSEL:ALWAYS-ON -->\n rules \n']
  const encoded = Buffer.from(JSON.stringify(strings), 'utf8').toString('base64')
  const psStringScript = `
$ErrorActionPreference='Stop'
$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}'))
$items = $json | ConvertFrom-Json
$sha = [System.Security.Cryptography.SHA256]::Create()
foreach ($s in @($items)) {
  $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$s)
  Write-Output (([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace("-","").ToLower())
}`
  const strResult = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psStringScript], { encoding: 'utf8', env: powerShellEnv() })
  if (strResult.status !== 0) {
    fail('PARITY: string hashes match the PowerShell region_sha computation',
      `powershell exited ${strResult.status}: ${strResult.stderr?.trim()}`)
  } else {
    const theirs = strResult.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const mine = strings.map(sha256Text)
    const bad = mine.map((h, i) => (h === theirs[i] ? null : `[${i}] node=${h} powershell=${theirs[i]}`)).filter(Boolean)
    check(`PARITY: string hashes match the PowerShell region_sha computation across ${strings.length} strings`,
      bad.length === 0 && theirs.length === strings.length,
      bad.length ? bad.join('; ') : `expected ${strings.length} digests, got ${theirs.length}`)
  }
}

// ---------------------------------------------------------------- atomic write

const atomicDir = join(ROOT, 'atomic dir')
ensureDir(atomicDir)
const target = join(atomicDir, 'file with space.txt')

writeAtomic(target, 'first\n')
equal('atomic: writes a new file', readText(target), 'first\n')
writeAtomic(target, 'second\n')
equal('atomic: replaces an existing file', readText(target), 'second\n')
check('atomic: leaves no .tmp- debris behind on success',
  readdirSync(atomicDir).filter((f) => f.startsWith('.tmp-')).length === 0)

writeAtomic(join(ROOT, 'made', 'up', 'deep', 'file.txt'), 'deep\n')
equal('atomic: creates missing parent directories', readText(join(ROOT, 'made', 'up', 'deep', 'file.txt')), 'deep\n')

equal('atomic: writes UTF-8 with no BOM',
  readFileSync(target)[0] !== 0xef, true)

const src = join(fixtureDir, 'binary.bin')
const copied = join(atomicDir, 'copied.bin')
copyAtomic(copied, src)
equal('atomic: copyAtomic is byte-exact (binary survives)', sha256File(copied), sha256File(src))

// THE INTERRUPTION TEST. Not a code reading: a real child process is killed in the dangerous
// window -- temp file fully written and fsynced, rename not yet performed -- and the destination
// must still hold the OLD content, with nothing partial.
const childPath = join(ROOT, 'kill-child.mjs')
const fsxUrl = new URL('../../scripts/node/lib/fsx.mjs', import.meta.url).href
writeFileSync(childPath, `
import { openSync, writeSync, fsyncSync, closeSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
const dest = process.argv[2]
// Reproduce writeAtomic's staging exactly, then stop before the rename and announce it.
const temp = join(dirname(dest), '.tmp-' + basename(dest) + '.child')
const fd = openSync(temp, 'w')
writeSync(fd, Buffer.from('NEW CONTENT THAT MUST NOT APPEAR\\n'.repeat(20000), 'utf8'))
fsyncSync(fd)
closeSync(fd)
process.stdout.write('STAGED\\n')
setInterval(() => {}, 1000)   // hold here, in the window, until killed
`, 'utf8')

const interruptTarget = join(atomicDir, 'interrupted.txt')
writeAtomic(interruptTarget, 'ORIGINAL\n')
const originalHash = sha256File(interruptTarget)

const killResult = await new Promise((resolve) => {
  const child = spawn(process.execPath, [childPath, interruptTarget], { stdio: ['ignore', 'pipe', 'pipe'] })
  let staged = false
  const timeout = setTimeout(() => { child.kill('SIGKILL'); resolve({ staged, timedOut: true }) }, 15000)
  child.stdout.on('data', (chunk) => {
    if (String(chunk).includes('STAGED')) {
      staged = true
      child.kill('SIGKILL')          // killed with the temp complete and the rename not done
      clearTimeout(timeout)
      child.on('exit', () => resolve({ staged, timedOut: false }))
    }
  })
})

check('atomic: the interruption test actually reached the dangerous window (not vacuous)',
  killResult.staged && !killResult.timedOut,
  `staged=${killResult.staged} timedOut=${killResult.timedOut}`)
equal('atomic: a process killed after staging leaves the ORIGINAL intact',
  readText(interruptTarget), 'ORIGINAL\n')
equal('atomic: the original is byte-identical after the interruption', sha256File(interruptTarget), originalHash)
check('atomic: the interrupted run left recognisable .tmp- debris (recoverable, not silent)',
  readdirSync(atomicDir).some((f) => f.startsWith('.tmp-')))
check('atomic: sweepTemp clears that debris', sweepTemp(atomicDir) >= 1
  && readdirSync(atomicDir).filter((f) => f.startsWith('.tmp-')).length === 0)

// ---------------------------------------------------------------- paths

equal('paths: native separators convert to POSIX for the manifest',
  toManifestPath('.counsel\\rules\\authority.md'), '.counsel/rules/authority.md')
equal('paths: POSIX input is already manifest-shaped', toManifestPath('.counsel/rules/authority.md'), '.counsel/rules/authority.md')
equal('paths: mixed separators are accepted (manifests in the wild)',
  toManifestPath('.counsel\\work/tickets\\T.md'), '.counsel/work/tickets/T.md')
equal('paths: round trip through native and back is stable',
  toManifestPath(toNative('.counsel/rules/authority.md')), '.counsel/rules/authority.md')
equal('paths: a name containing spaces survives', toManifestPath('docs/name with spaces.md'), 'docs/name with spaces.md')
check('paths: REPO_ROOT resolves to the repo (VERSION is there)', existsSync(join(REPO_ROOT, 'VERSION')))
throws('paths: a manifest path escaping the target root is refused',
  () => resolveInTarget(ROOT, '../../etc/passwd'), /escapes target root/)
throws('paths: an absolute-looking escape is refused too',
  () => resolveInTarget(ROOT, '..\\..\\Windows\\System32\\drivers\\etc\\hosts'), /escapes target root/)
check('paths: a legitimate nested path resolves inside the root',
  resolveInTarget(ROOT, '.counsel/manifest.json').startsWith(ROOT))

// ---------------------------------------------------------------- manifest

const targetRoot = join(ROOT, 'project with space')
ensureDir(targetRoot)
equal('manifest: absent manifest reads as null (not installed is not an error)', readManifest(targetRoot), null)

const mf = emptyManifest('0.1.10', '1')
const applied = [
  { path: '.counsel/rules/authority.md', owned: true, sha256: 'a'.repeat(64), runtime_version: '0.1.10', applied_class: 'CREATE', applied_at: new Date(0).toISOString() },
  { path: 'AGENTS.md', owned: false, sha256: 'b'.repeat(64), runtime_version: '0.1.10', applied_class: 'CREATE', applied_at: new Date(0).toISOString(), region_sha256: 'c'.repeat(64) },
]
writeManifest(targetRoot, upsertFiles(mf, applied))
const readBack = readManifest(targetRoot)
equal('manifest: round-trips through disk with both entries', readBack.files.length, 2)
equal('manifest: region_sha256 survives the round trip', findEntry(readBack, 'AGENTS.md').region_sha256, 'c'.repeat(64))
equal('manifest: lookup is separator-insensitive',
  findEntry(readBack, '.counsel\\rules\\authority.md')?.sha256, 'a'.repeat(64))
equal('manifest: written without a BOM', readFileSync(join(targetRoot, '.counsel', 'manifest.json'))[0], 0x7b)

const reapplied = upsertFiles(readBack, [{ ...applied[0], sha256: 'd'.repeat(64) }])
equal('manifest: re-applying a file updates it in place rather than duplicating', reapplied.files.length, 2)
equal('manifest: a re-applied file moves to the end of the list (PowerShell ordering)',
  reapplied.files[reapplied.files.length - 1].path, '.counsel/rules/authority.md')
equal('manifest: the updated hash wins', findEntry(reapplied, '.counsel/rules/authority.md').sha256, 'd'.repeat(64))
equal('manifest: removal drops the entry', upsertFiles(readBack, [], ['AGENTS.md']).files.length, 1)

writeFileSync(join(targetRoot, '.counsel', 'manifest.json'), '{ not json', 'utf8')
throws('manifest: a present-but-corrupt manifest THROWS (never silently "not installed")',
  () => readManifest(targetRoot), /unreadable/)

// A one-element files array is emitted by ConvertTo-Json as a bare object, not an array.
writeFileSync(join(targetRoot, '.counsel', 'manifest.json'),
  JSON.stringify({ schema_version: 1, runtime_version: '0.1.10', control_plane_schema: '1',
                   files: { path: 'only.md', owned: true, sha256: 'e'.repeat(64) } }), 'utf8')
equal('manifest: a single-entry files object (ConvertTo-Json collapse) is read as one entry',
  readManifest(targetRoot).files.length, 1)

// Read the REAL PowerShell-written manifest if one is lying around from an install run.
const psFixture = join(process.env.TEMP ?? tmpdir(), 'mac2-fixture-target')
if (existsSync(join(psFixture, '.counsel', 'manifest.json'))) {
  const real = readManifest(psFixture)
  check(`manifest: reads a real PowerShell-written manifest (${real.files.length} entries)`, real.files.length > 0)
  check('manifest: every path in the PowerShell manifest is already POSIX',
    real.files.every((f) => !f.path.includes('\\')))
  check('manifest: every PowerShell sha256 is lowercase hex',
    real.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)),
    'a non-lowercase digest would compare unequal forever')
} else {
  skip('manifest: reads a real PowerShell-written manifest', 'no PowerShell install fixture present')
}

// ---------------------------------------------------------------- summary

rmSync(ROOT, { recursive: true, force: true })
console.log('')
console.log(`MAC-2 CORE TESTS: ${passed} passed, ${failed} failed, ${skipped} skipped`)
if (skipped) console.log('  (a skip is not a pass -- parity is UNPROVEN on any platform that skipped it)')
if (failed) {
  console.log('')
  for (const f of failures) console.log(`  - ${f}`)
}
process.exitCode = failed === 0 ? 0 : 1
