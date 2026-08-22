// Counsel Engineering OS -- consented install applier, Node port (MAC-5).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/install/install-apply.ps1.
//
// Applies a PLAN.json produced by the planner:
//   - refuses if the target drifted since planning (stale plan)
//   - applies CREATE items, and MERGE/REMOVE items EXPLICITLY approved (approved === true)
//   - NEVER applies CONFLICT items; never blind-overwrites anything
//   - backs up every pre-existing file it replaces to .counsel/originals/<stamp>/
//   - writes atomically (temp file + rename, same directory)
//   - upserts the ownership manifest atomically
//   - post-verifies every applied file's hash against the staged hash
//
// Exit: 0 applied and verified; 1 failure or stale. Nothing is ever silently half-done: on
// failure the applied set is reported explicitly rather than swallowed.
//
// THE APPROVAL ASYMMETRY IS DELIBERATE, and is the safety property most easily broken by a
// careless "simplification": CREATE applies unless approved is explicitly false, while MERGE and
// REMOVE apply only when approved is explicitly true. Creating a file that was not there cannot
// destroy user work; overwriting or deleting one can. A single `if (approved)` for all three
// would silently turn every un-approved MERGE into an overwrite.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { sha256File } from './hash.mjs'
import { readText, copyAtomic, ensureDir, forceUnlink } from './fsx.mjs'
import { toNative, toManifestPath } from './paths.mjs'
import { readManifest, writeManifest, upsertFiles, emptyManifest, manifestPathFor } from './manifest.mjs'

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function applyPlan(planPath, write = (l) => process.stdout.write(l + '\n')) {
  if (!existsSync(planPath)) { process.stderr.write(`Plan not found: ${planPath}\n`); return 1 }
  const plan = JSON.parse(readText(planPath))
  const target = plan.target
  const stageDir = plan.stage_dir
  if (!existsSync(target)) { process.stderr.write(`Plan target missing: ${target}\n`); return 1 }
  if (!existsSync(stageDir)) { process.stderr.write(`Stage dir missing (re-run plan): ${stageDir}\n`); return 1 }

  // --- stale check: every item's target must match the state recorded at plan time.
  // A target that changed between planning and applying means the plan describes a world that no
  // longer exists, and applying it would overwrite whatever changed.
  const stale = []
  for (const i of plan.items) {
    const tp = join(target, toNative(i.path))
    if (i.sha_target === null || i.sha_target === undefined) {
      if (existsSync(tp)) stale.push(`${i.path} (appeared after planning)`)
    } else if (!existsSync(tp)) {
      stale.push(`${i.path} (vanished after planning)`)
    } else if (sha256File(tp) !== i.sha_target) {
      stale.push(`${i.path} (changed after planning)`)
    }
  }
  if (stale.length > 0) {
    write('STALE PLAN -- target drifted since planning. Nothing applied. Re-run install-plan.ps1.')
    for (const s of stale) write(`  ! ${s}`)
    return 1
  }

  const originalsDir = join(target, '.counsel', 'originals', timestamp())
  const applied = [], removed = [], skipped = [], declined = [], conflicts = [], failures = []

  const backup = (relPath) => {
    ensureDir(originalsDir)
    const dest = join(originalsDir, toNative(relPath))
    copyAtomic(dest, join(target, toNative(relPath)))
  }

  for (const i of plan.items) {
    const tp = join(target, toNative(i.path))
    const sp = join(stageDir, toNative(i.path))
    switch (i.class) {
      case 'PRESERVE': skipped.push(i.path); break
      case 'CONFLICT': conflicts.push(i.path); break
      case 'CREATE':
        if (i.approved === false) { declined.push(i.path); break }
        copyAtomic(tp, sp)
        applied.push(i)
        break
      case 'MERGE':
        if (i.approved !== true) { declined.push(i.path); break }
        backup(i.path)
        copyAtomic(tp, sp)
        applied.push(i)
        break
      case 'REMOVE':
        // Migration-only: a counsel-owned, unmodified file whose home moved. Backed up, then deleted.
        if (i.approved !== true) { declined.push(i.path); break }
        backup(i.path)
        forceUnlink(tp)
        removed.push(i)
        break
      default:
        failures.push(`${i.path}: unknown class '${i.class}'`)
    }
  }

  // --- post-verify: an apply that reports success without checking is a claim, not a result.
  for (const i of applied) {
    const sha = sha256File(join(target, toNative(i.path)))
    if (sha !== i.sha_staged) failures.push(`${i.path}: post-apply hash mismatch (expected ${i.sha_staged}, got ${sha})`)
  }
  for (const i of removed) {
    if (existsSync(join(target, toNative(i.path)))) failures.push(`${i.path}: REMOVE approved but file still present`)
  }

  // --- manifest upsert (atomic)
  let mf = null
  try {
    mf = readManifest(target)
  } catch (err) {
    failures.push(`existing manifest unreadable: ${err.message}`)
  }
  if (!mf) mf = emptyManifest(plan.runtime_version, plan.control_plane_schema)
  mf.runtime_version = plan.runtime_version
  mf.control_plane_schema = plan.control_plane_schema
  const appliedAt = new Date().toISOString()
  const entries = applied.map((i) => {
    const entry = {
      path: toManifestPath(i.path), owned: !!i.owned, sha256: i.sha_staged,
      runtime_version: plan.runtime_version, applied_class: i.class, applied_at: appliedAt,
    }
    if (i.region_sha) entry.region_sha256 = i.region_sha
    return entry
  })
  mf = upsertFiles(mf, entries, removed.map((i) => i.path))
  writeManifest(target, mf)

  write(`APPLIED  : ${applied.length}`)
  write(`REMOVED  : ${removed.length}`)
  write(`PRESERVED: ${skipped.length}`)
  write(`DECLINED/UNAPPROVED (untouched): ${declined.length}`)
  for (const d of declined) write(`  - ${d}`)
  if (conflicts.length > 0) {
    write(`CONFLICTS (never auto-applied): ${conflicts.length}`)
    for (const c of conflicts) write(`  ! ${c}`)
  }
  write(`Manifest: ${manifestPathFor(target)}`)
  if (failures.length > 0) {
    write('FAILURES:')
    for (const f of failures) write(`  ! ${f}`)
    return 1
  }
  write('Post-verify: all applied files match staged hashes.')
  return 0
}
