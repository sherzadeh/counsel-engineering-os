// Counsel Engineering OS -- session continuity, Node port (MAC-9).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/session/{checkpoint,restore,
// session-doctor}.ps1 (and their .sh twins).
//
// THE ATOMIC-CHECKPOINT INVARIANT (D-T2-018), which is the whole point of this file:
// a checkpoint becomes authoritative ONLY after complete capture AND validation. Capture into a
// temp dir, validate, promote by rename, and only then move the LAST-CHECKPOINT pointer. If
// anything fails, the PREVIOUS checkpoint remains authoritative and the failure is surfaced -- a
// half-written checkpoint that silently becomes the restore target is worse than no checkpoint,
// because it looks like state and is not.
//
// Failed attempts are preserved as CHECKPOINTS/FAILED-* for forensics and are NEVER selected as
// restore targets. Neither are .tmp-* residues. Both are surfaced rather than quietly cleaned up.
//
// An unborn repository (no commits yet) is a VALID state, not an error. Recording it as a failure
// would make a fresh project look broken.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, renameSync, statSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'

import { readText, writeAtomic, copyAtomic, ensureDir } from './fsx.mjs'

const SESSION_FILES = ['RESTORE.md', 'STATE.json', 'DECISIONS.md', 'OPEN-ITEMS.md', 'ARTIFACT-REGISTRY.md', 'CAPSULE.md']

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function git(repoPath, args) {
  const r = spawnSync('git', ['-C', repoPath, ...args], { encoding: 'utf8' })
  return { code: r.status, out: String(r.stdout ?? '').trim(), lines: String(r.stdout ?? '').split(/\r?\n/).filter(Boolean) }
}

function dirs(path) {
  if (!existsSync(path)) return []
  return readdirSync(path).filter((n) => { try { return statSync(join(path, n)).isDirectory() } catch { return false } })
}

function normaliseRoot(root) {
  return String(root).replace(/\\/g, '/').toLowerCase()
}

/** Never throws. Failures are recorded in the entry; an unborn repo is a valid state. */
function gitSnapshot(repoPath) {
  const entry = { root: null, branch: null, head: null, unborn: false, status: [], error: null }
  const top = git(repoPath, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0 || !top.out) {
    entry.root = repoPath
    entry.error = 'git cannot resolve repository (corrupt .git or git failure)'
    return entry
  }
  entry.root = top.out
  entry.branch = git(repoPath, ['branch', '--show-current']).out
  const head = git(repoPath, ['rev-parse', '--verify', 'HEAD'])
  if (head.code !== 0 || !head.out) entry.unborn = true
  else entry.head = head.out
  entry.status = git(repoPath, ['status', '--short']).lines
  return entry
}

export function checkpoint(options, write = (l) => process.stdout.write(l + '\n')) {
  const workspace = options.workspace ?? process.cwd()
  const sessionDir = options.sessionDir || join(workspace, '.counsel', 'session')
  const label = options.label ?? 'manual'
  if (!existsSync(sessionDir)) { process.stderr.write(`Session dir not found: ${sessionDir}\n`); return 1 }

  const checkpointRoot = join(sessionDir, 'CHECKPOINTS')
  ensureDir(checkpointRoot)

  // Surface residue from prior aborted/failed attempts. They are never restore targets, but a
  // silent pile of them hides a recurring failure.
  for (const name of dirs(checkpointRoot)) {
    if (name.startsWith('.tmp-') || name.startsWith('FAILED-')) {
      write(`WARNING: Residue from a prior incomplete/failed checkpoint attempt: ${name}`)
    }
  }

  const stamp = stampNow()
  const final = join(checkpointRoot, `${stamp}-${label}`)
  const tmp = join(checkpointRoot, `.tmp-${stamp}-${label}`)
  mkdirSync(tmp, { recursive: true })

  const failReasons = []

  // --- CAPTURE
  const copied = []
  for (const name of SESSION_FILES) {
    const src = join(sessionDir, name)
    if (existsSync(src)) { copyAtomic(join(tmp, name), src); copied.push(name) }
  }

  // Repo discovery: the workspace itself if it is a repo, plus first-level children.
  const candidates = []
  if (existsSync(join(workspace, '.git'))) candidates.push(workspace)
  for (const name of dirs(workspace)) {
    const full = join(workspace, name)
    if (existsSync(join(full, '.git'))) candidates.push(full)
  }

  const repos = []
  const seenRoots = new Set()
  for (const c of candidates) {
    const snap = gitSnapshot(c)
    const key = normaliseRoot(snap.root)
    if (seenRoots.has(key)) continue     // duplicate discovery (junctions/links) -> dedupe
    seenRoots.add(key)
    repos.push(snap)
  }

  const machine = {
    schema_version: 2,
    timestamp_local: new Date().toISOString(),
    label,
    workspace,
    computer: process.env.COMPUTERNAME || process.env.HOSTNAME || '',
    repositories: repos,
  }
  writeAtomic(join(tmp, 'MACHINE-STATE.json'), JSON.stringify(machine, null, 2))

  // --- VALIDATE
  let parsed = null
  try { parsed = JSON.parse(readText(join(tmp, 'MACHINE-STATE.json'))) }
  catch (err) { failReasons.push(`MACHINE-STATE.json does not parse: ${err.message}`) }

  for (const name of ['RESTORE.md', 'STATE.json']) {
    if (existsSync(join(sessionDir, name)) && !existsSync(join(tmp, name))) {
      failReasons.push(`Required session file failed to copy: ${name}`)
    }
  }

  if (parsed) {
    const roots = new Set()
    for (const r of parsed.repositories) {
      if (r.error) failReasons.push(`Repository capture error at '${r.root}': ${r.error}`)
      if (r.root) {
        const k = normaliseRoot(r.root)
        if (roots.has(k)) failReasons.push(`Duplicate repository entry: ${r.root}`)
        roots.add(k)
      }
      if (r.head) {
        // Re-verify against live git: if HEAD moved DURING capture, the snapshot is already a lie.
        const live = git(r.root, ['rev-parse', '--verify', 'HEAD']).out
        if (live !== r.head) failReasons.push(`HEAD drift during capture at '${r.root}': recorded ${r.head}, live ${live}`)
      }
    }
  }

  // --- PROMOTE or FAIL
  if (failReasons.length > 0) {
    const failDir = join(checkpointRoot, `FAILED-${stamp}-${label}`)
    renameSync(tmp, failDir)
    writeAtomic(join(failDir, 'FAILURE.txt'), failReasons.join('\n') + '\n')
    write('CHECKPOINT FAILED -- previous valid checkpoint remains authoritative.')
    for (const r of failReasons) write(`  - ${r}`)
    write(`Forensics preserved at: ${failDir}`)
    return 1
  }

  renameSync(tmp, final)
  writeAtomic(join(sessionDir, 'LAST-CHECKPOINT.txt'), final + '\n')
  write(`Checkpoint created: ${final}`)
  write(`Captured: ${copied.length} session file(s), ${repos.length} repositorie(s).`)
  return 0
}

function isValidCheckpoint(dir) {
  if (!dir || !existsSync(dir)) return false
  try { if (!statSync(dir).isDirectory()) return false } catch { return false }
  const leaf = basename(dir)
  if (leaf.startsWith('.tmp-') || leaf.startsWith('FAILED-')) return false
  const ms = join(dir, 'MACHINE-STATE.json')
  if (!existsSync(ms)) return false
  try { JSON.parse(readText(ms)); return true } catch { return false }
}

export function restore(options, write = (l) => process.stdout.write(l + '\n')) {
  const workspace = options.workspace ?? process.cwd()
  const sessionDir = options.sessionDir || join(workspace, '.counsel', 'session')
  if (!existsSync(sessionDir)) { process.stderr.write(`Session dir not found: ${sessionDir}\n`); return 1 }

  const checkpointRoot = join(sessionDir, 'CHECKPOINTS')
  let target = null
  const drift = []

  const ptrFile = join(sessionDir, 'LAST-CHECKPOINT.txt')
  if (existsSync(ptrFile)) {
    const ptr = readText(ptrFile).trim()
    if (isValidCheckpoint(ptr)) target = ptr
    else drift.push(`STALE POINTER: LAST-CHECKPOINT.txt -> '${ptr}' is missing or not a valid completed checkpoint.`)
  } else {
    drift.push('LAST-CHECKPOINT.txt is missing.')
  }

  if (!target && existsSync(checkpointRoot)) {
    const fallback = dirs(checkpointRoot).filter((n) => isValidCheckpoint(join(checkpointRoot, n))).sort().pop()
    if (fallback) { target = join(checkpointRoot, fallback); drift.push(`FALLBACK: using newest valid checkpoint '${fallback}'.`) }
    else drift.push(`NO VALID CHECKPOINT FOUND under ${checkpointRoot}.`)
  }

  const dump = (heading, file, missingText) => {
    write(heading)
    const p = join(sessionDir, file)
    if (existsSync(p)) for (const line of readText(p).split(/\r?\n/)) write(line)
    else write(missingText)
  }
  dump('=== RESTORE.md ===', 'RESTORE.md', '(missing)')
  write('')
  dump('=== STATE.json ===', 'STATE.json', '(missing)')
  write('')
  dump('=== CAPSULE.md ===', 'CAPSULE.md', '(none)')

  write('')
  write('=== CHECKPOINT ===')
  if (target) {
    write(target)
    const recorded = JSON.parse(readText(join(target, 'MACHINE-STATE.json')))
    write('')
    write('=== GIT DRIFT (recorded vs live) ===')
    for (const r of recorded.repositories ?? []) {
      if (!r.root) continue
      if (!existsSync(r.root)) { drift.push(`MISSING REPO: ${r.root} recorded but absent on disk.`); continue }
      const live = git(r.root, ['rev-parse', '--verify', 'HEAD']).out
      const liveDirty = git(r.root, ['status', '--short']).lines.length
      const name = basename(r.root)
      if (r.unborn && live) drift.push(`DRIFT ${name}: recorded unborn, live HEAD ${live}`)
      else if (r.head && live !== r.head) drift.push(`DRIFT ${name}: recorded ${r.head}, live ${live}`)
      else write(`  ${name}: OK (${r.unborn ? 'unborn' : r.head.slice(0, 7)}${liveDirty > 0 ? `, dirty:${liveDirty}` : ''})`)
    }
  }

  if (drift.length > 0) {
    write('')
    write('=== DRIFT / WARNINGS -- reconcile before resuming (do not pick a winner silently) ===')
    for (const d of drift) write(`  ! ${d}`)
    return 2
  }
  write('')
  write("State consistent. Resume from RESTORE.md 'exact next action'.")
  return 0
}

export function sessionDoctor(options, write = (l) => process.stdout.write(l + '\n')) {
  const workspace = options.workspace ?? process.cwd()
  const sessionDir = options.sessionDir || join(workspace, '.counsel', 'session')
  const maxAgeHours = Number(options.maxCheckpointAgeHours ?? 24)

  let fail = 0, warn = 0
  const report = (level, msg) => {
    if (level === 'FAIL') { fail++; write(`FAIL  ${msg}`) }
    else if (level === 'WARN') { warn++; write(`WARN  ${msg}`) }
    else write(`OK    ${msg}`)
  }

  if (!existsSync(sessionDir)) { report('FAIL', `Session dir missing: ${sessionDir}`); return 1 }
  report('OK', `Session dir present: ${sessionDir}`)

  for (const name of ['RESTORE.md', 'STATE.json']) {
    if (existsSync(join(sessionDir, name))) report('OK', `${name} present`)
    else report('FAIL', `${name} missing`)
  }
  const statePath = join(sessionDir, 'STATE.json')
  if (existsSync(statePath)) {
    try { JSON.parse(readText(statePath)); report('OK', 'STATE.json parses') }
    catch (err) { report('FAIL', `STATE.json does not parse: ${err.message}`) }
  }

  // STALE-RESTORE: on harnesses without lifecycle hooks, a RESTORE older than recent work is
  // drift, not truth. Compare its mtime to the newest commit in the workspace repo.
  const restorePath = join(sessionDir, 'RESTORE.md')
  if (existsSync(restorePath)) {
    const lastCommitUnix = git(workspace, ['log', '-1', '--format=%ct']).out
    if (/^\d+$/.test(lastCommitUnix)) {
      const lastCommit = new Date(Number(lastCommitUnix) * 1000)
      const restoreMtime = statSync(restorePath).mtime
      if (restoreMtime < lastCommit) {
        report('WARN', `STALE-RESTORE: RESTORE.md (${restoreMtime.toLocaleString()}) predates the newest commit (${lastCommit.toLocaleString()}) -- treat as drift; checkpoint or restore before trusting it`)
      } else {
        report('OK', 'RESTORE.md is newer than the last commit')
      }
    }
  }

  const capsule = join(sessionDir, 'CAPSULE.md')
  if (existsSync(capsule)) {
    const chars = readText(capsule).length
    if (chars > 6000) report('WARN', `CAPSULE.md is ~${Math.round(chars / 4)} tokens -- capsule budget is ~1,000 (D-T2-017); trim it`)
    else report('OK', `CAPSULE.md within budget (~${Math.round(chars / 4)} tokens)`)
  }

  const root = join(sessionDir, 'CHECKPOINTS')
  if (!existsSync(root)) { report('WARN', 'No CHECKPOINTS directory yet') }
  else {
    for (const name of dirs(root)) {
      if (name.startsWith('.tmp-')) report('WARN', `Aborted checkpoint residue: ${name} (safe to archive/delete; never a restore target)`)
      else if (name.startsWith('FAILED-')) report('WARN', `Failed checkpoint preserved: ${name} (see FAILURE.txt)`)
    }

    const ptrFile = join(sessionDir, 'LAST-CHECKPOINT.txt')
    if (!existsSync(ptrFile)) { report('FAIL', 'LAST-CHECKPOINT.txt missing') }
    else {
      const ptr = readText(ptrFile).trim()
      const leaf = basename(ptr)
      if (!existsSync(ptr)) report('FAIL', `Stale pointer: ${ptr} does not exist`)
      else if (leaf.startsWith('.tmp-') || leaf.startsWith('FAILED-')) report('FAIL', `Pointer targets an invalid checkpoint: ${leaf}`)
      else if (!existsSync(join(ptr, 'MACHINE-STATE.json'))) report('FAIL', `Pointed checkpoint incomplete (no MACHINE-STATE.json): ${leaf}`)
      else {
        try {
          const ms = JSON.parse(readText(join(ptr, 'MACHINE-STATE.json')))
          report('OK', `Pointer -> valid checkpoint: ${leaf}`)
          const ageHours = (Date.now() - Date.parse(ms.timestamp_local)) / 3600000
          if (ageHours > maxAgeHours) report('WARN', `Last checkpoint is ${ageHours.toFixed(1)}h old (max ${maxAgeHours}h)`)
          else report('OK', `Last checkpoint age ${ageHours.toFixed(1)}h`)
          for (const r of ms.repositories ?? []) {
            if (!r.root) continue
            if (!existsSync(r.root)) { report('WARN', `Recorded repo missing on disk: ${r.root}`); continue }
            const live = git(r.root, ['rev-parse', '--verify', 'HEAD']).out
            const name = basename(r.root)
            if (r.head && live && live !== r.head) report('WARN', `Git drift at ${name}: recorded ${r.head.slice(0, 7)}, live ${live.slice(0, 7)} -- reconcile via restore`)
            else report('OK', `Git consistent: ${name}`)
          }
        } catch (err) {
          report('FAIL', `Pointed checkpoint MACHINE-STATE.json invalid: ${err.message}`)
        }
      }
    }
  }

  write('')
  if (fail > 0) { write(`SESSION DOCTOR: FAIL (${fail} fail, ${warn} warn)`); return 1 }
  if (warn > 0) { write(`SESSION DOCTOR: WARN (${warn} warn)`); return 2 }
  write('SESSION DOCTOR: HEALTHY')
  return 0
}
