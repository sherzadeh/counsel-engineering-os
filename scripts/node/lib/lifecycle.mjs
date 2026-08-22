// Counsel Engineering OS -- repair and uninstall, Node port (MAC-8).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/install/repair.ps1 and
// scripts/install/uninstall.ps1.
//
// THE PROPERTY BOTH OF THESE EXIST TO PROTECT: user work is never deleted.
//   - repair restores MISSING owned files; a locally-modified owned file is PRESERVED unless
//     --IncludeModified is passed, and even then the original is backed up first
//   - repair never touches user-owned files (constitution, settings, config, .gitignore)
//   - repair STOPS on a runtime version mismatch, because restoring a different version's files
//     is an update wearing a repair's clothes, and an update needs consent it never asked for
//   - repair STOPS on ambiguity rather than guessing. Guessing is how a tool destroys work
//   - uninstall removes ONLY owned files whose content still matches the manifest; anything the
//     user changed is left where it is, and the manifest is ARCHIVED rather than deleted so the
//     removal stays auditable
//
// Repair deliberately reuses the planner and applier rather than re-implementing them: repair is
// just a plan whose restorations are approved. A second copy of that logic is a second place for
// it to be wrong.

import { existsSync, readdirSync, rmdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { sha256File } from './hash.mjs'
import { readText, writeAtomic, copyAtomic, ensureDir, forceUnlink } from './fsx.mjs'
import { toNative } from './paths.mjs'
import { buildPlan } from './plan.mjs'
import { applyPlan } from './apply.mjs'
import { readManifest, manifestPathFor } from './manifest.mjs'

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function newestPluginRelease() {
  const home = process.env.USERPROFILE || process.env.HOME
  if (!home) return { cacheRoot: null, versions: [] }
  const cacheRoot = join(home, '.claude', 'plugins', 'cache', 'counsel-os', 'counsel')
  if (!existsSync(cacheRoot)) return { cacheRoot: null, versions: [] }
  const versions = readdirSync(cacheRoot).filter((n) => /^\d+(\.\d+)+$/.test(n)).sort((a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d }
    return 0
  })
  return { cacheRoot, versions }
}

export function repair(options, write = (l) => process.stdout.write(l + '\n')) {
  const target = resolve(options.target)
  const includeModified = !!options.includeModified
  const manifestPath = manifestPathFor(target)
  if (!existsSync(manifestPath)) {
    process.stderr.write(`No ownership manifest at ${manifestPath} - nothing to repair against\n`)
    return 1
  }
  const mf = readManifest(target)

  let source = options.source
  if (!source) {
    const { cacheRoot, versions } = newestPluginRelease()
    const exact = cacheRoot ? join(cacheRoot, String(mf.runtime_version)) : null
    if (exact && existsSync(exact)) source = exact
    else if (versions.length) source = join(cacheRoot, versions[versions.length - 1])
    else { process.stderr.write('No source available for repair (no plugin cache; pass -Source)\n'); return 1 }
  }
  source = resolve(source)

  // Same-version repair, enforced. A different version is an UPDATE, and an update is a consented
  // plan, not a silent restoration.
  const srcVersion = readText(join(source, 'VERSION')).trim()
  if (srcVersion !== String(mf.runtime_version)) {
    write(`STOP: source runtime is ${srcVersion} but the manifest records ${mf.runtime_version}.`)
    write('That is an UPDATE, not a repair. Run the onboard update flow (plan + consented apply).')
    return 1
  }

  // Installed layers + mode come from the control plane, not from a guess.
  let layers = 'core', mode = 'pair'
  const cfgPath = join(target, '.counsel', 'config.yaml')
  if (existsSync(cfgPath)) {
    const cfgText = readText(cfgPath)
    const mLayers = /^installed_layers:\s*\[([^\]]*)\]/m.exec(cfgText)
    if (mLayers) layers = mLayers[1].replace(/\s/g, '')
    const mMode = /^mode:\s*(\S+)/m.exec(cfgText)
    if (mMode) mode = mMode[1]
  }

  const stageDir = join(process.env.TEMP || tmpdir(), 'counsel-repair', `stage-${timestamp()}`)
  let built
  try {
    built = buildPlan({ target, layers, source, stageDir, mode, installSettingsBaseline: 'no' })
  } catch (err) {
    process.stderr.write(`Repair planning failed: ${err.message}\n`)
    return 1
  }
  const { planPath, plan } = built

  const restored = [], preservedModified = [], ambiguous = []
  for (const i of plan.items) {
    if (!i.owned) {
      // User-owned staged items must never be applied by repair.
      if (i.class === 'CREATE' || i.class === 'MERGE') i.approved = false
      continue
    }
    switch (i.class) {
      case 'CREATE': i.approved = true; restored.push(i.path); break        // missing owned -> restore
      case 'PRESERVE': break
      case 'CONFLICT':
        if (includeModified) { i.class = 'MERGE'; i.approved = true; restored.push(i.path) }
        else preservedModified.push(i.path)
        break
      case 'MERGE': ambiguous.push(i.path); i.approved = false; break        // owned, differing, no local-mod evidence
      default: ambiguous.push(`${i.path} (class ${i.class})`)
    }
  }
  if (ambiguous.length > 0) {
    write('STOP: ambiguous ownership state - repair will not guess:')
    for (const a of ambiguous) write(`  ! ${a}`)
    return 1
  }
  writeAtomic(planPath, JSON.stringify(plan, null, 2))

  const applyCode = applyPlan(planPath, write)
  if (applyCode !== 0) { process.stderr.write('Repair apply failed\n'); return 1 }

  write('')
  write(`REPAIR: restored ${restored.length} owned file(s).`)
  for (const r of restored) write(`  + ${r}`)
  if (preservedModified.length > 0) {
    write(`Locally-modified owned files PRESERVED (${preservedModified.length}) - rerun with -IncludeModified to restore (originals are backed up):`)
    for (const p of preservedModified) write(`  = ${p}`)
  }
  return 0
}

const PRUNE_DIRS = [
  join('.claude', 'agents'), join('.claude', 'rules'),
  join('.counsel', 'work', 'tickets'), join('.counsel', 'work'), join('.counsel', 'session'),
]

export function uninstall(options, write = (l) => process.stdout.write(l + '\n')) {
  const target = resolve(options.target)
  const manifestPath = manifestPathFor(target)
  if (!existsSync(manifestPath)) {
    process.stderr.write(`No ownership manifest at ${manifestPath} - nothing to uninstall\n`)
    return 1
  }
  const mf = readManifest(target)

  const removed = [], preservedModified = [], leftUserOwned = [], alreadyGone = []
  for (const f of mf.files) {
    const p = join(target, toNative(f.path))
    if (!f.owned) { leftUserOwned.push(f.path); continue }
    if (!existsSync(p)) { alreadyGone.push(f.path); continue }
    // Content still matching the manifest is the ONLY licence to delete. Anything else is
    // user work, and user work is never deleted.
    if (sha256File(p) !== f.sha256) { preservedModified.push(f.path); continue }
    forceUnlink(p)
    removed.push(f.path)
  }

  // Prune directories the install created, and only if they are now empty.
  for (const d of PRUNE_DIRS) {
    const dp = join(target, d)
    try {
      if (existsSync(dp) && statSync(dp).isDirectory() && readdirSync(dp).length === 0) rmdirSync(dp)
    } catch { /* a directory we cannot prune is not a failure to uninstall */ }
  }

  // Archive rather than delete: an uninstall that leaves no record is not auditable.
  const archiveDir = join(target, '.counsel', 'originals', `uninstall-${timestamp()}`)
  ensureDir(archiveDir)
  copyAtomic(join(archiveDir, 'manifest.json'), manifestPath)
  forceUnlink(manifestPath)

  write(`UNINSTALL: removed ${removed.length} counsel-owned file(s).`)
  if (preservedModified.length > 0) {
    write(`PRESERVED locally-modified owned file(s) (${preservedModified.length}) - user work is never deleted:`)
    for (const p of preservedModified) write(`  = ${p}`)
  }
  if (leftUserOwned.length > 0) {
    write(`LEFT user-owned file(s) (${leftUserOwned.length}):`)
    for (const p of leftUserOwned) write(`  = ${p}`)
  }
  if (alreadyGone.length > 0) write(`Already absent: ${alreadyGone.join(', ')}`)
  write(`Manifest archived: ${join(archiveDir, 'manifest.json')}`)
  write('App code untouched. Session state and originals preserved.')
  return 0
}
