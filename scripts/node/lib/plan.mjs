// Counsel Engineering OS -- deterministic install planner, Node port (MAC-4 + MAC-6).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/install/install-plan.ps1.
//
// Inspect target -> render the full staged file set -> classify -> emit PLAN.json.
// NEVER writes into the target project. Apply is a separate, consented step.
//
// Classes: CREATE   target file absent
//          PRESERVE target exists and is byte-identical to the staged content (no-op)
//          MERGE    target exists and differs; requires explicit approval to apply
//          CONFLICT target is counsel-OWNED per the manifest but locally modified;
//                   never auto-applied -- resolve, then re-plan
//          REMOVE   pre-0.1.5 owned file whose home moved; approval-gated, unmodified-only
//
// Behaviour contract, unchanged from the PowerShell: writes only under the stage dir, touches no
// network, shells out to nothing. The one thing that is ALWAYS approval-gated regardless of class
// is .claude/settings.json -- a permission change is never silent, and there is a test that fails
// if that ever stops being true.
//
// WHY MAC-4 AND MAC-6 LANDED TOGETHER: the backlog split "CREATE-only" from "full classification"
// so the 90% path could ship first. In one file that split is artificial -- classification is a
// dozen lines inside a single loop, and a CREATE-only planner cannot be run against the real
// install suite, whose later cases re-plan the same target and depend on the other classes. The
// suite is the acceptance criterion, so both landed at once and both gates were run.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, basename } from 'node:path'

import { sha256File, sha256Text } from './hash.mjs'
import { readText, writeAtomic, ensureDir } from './fsx.mjs'
import { toManifestPath, toNative } from './paths.mjs'

const HARNESSES = ['claude', 'cursor', 'codex']
const LAYERS = ['core', 'builder', 'engineering', 'full']
const TIER_MAP = { builder: ['builder'], engineering: ['builder', 'engineering'], full: ['builder', 'engineering', 'full'] }
const ALWAYS_ON_RULES = ['authority.md', 'evidence.md', 'orchestration.md', 'cost-governor.md', 'work-control.md', 'safety-base.md']
const GITIGNORE_LINES = ['.counsel/session/', '.counsel/originals/', '.counsel/install/', '.counsel/credential-liveness.json']

class PlanError extends Error {}

function listFiles(dir, { recursive = false, extension = null } = {}) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let stats
    try { stats = statSync(full) } catch { continue }
    if (stats.isDirectory()) {
      if (recursive) out.push(...listFiles(full, { recursive, extension }))
      continue
    }
    if (extension && !name.toLowerCase().endsWith(extension)) continue
    out.push(full)
  }
  return out.sort()
}

/**
 * Resolve {{MODEL_*}} placeholders through the harness's model map.
 * An unmapped class falls back rather than shipping a literal placeholder into an agent card --
 * doctor treats a surviving {{MODEL_ placeholder as BLOCKING, so leaving one is not an option.
 */
function resolveModelPlaceholders(text, modelMap, warnings) {
  let out = text
  for (const [placeholder, className] of Object.entries(modelMap.placeholders ?? {})) {
    let value = (modelMap.classes ?? {})[className]
    if (!value) {
      value = modelMap.fallback
      warnings.push(`Model class '${className}' unmapped; used fallback '${value}'`)
    }
    out = out.split(placeholder).join(value)
  }
  if (/\{\{MODEL_[A-Z_]+\}\}/.test(out)) {
    warnings.push(`Unknown model placeholder remained; replaced with fallback '${modelMap.fallback}'`)
    out = out.replace(/\{\{MODEL_[A-Z_]+\}\}/g, modelMap.fallback)
  }
  return out
}

/**
 * Key-sorted JSON: a serialiser-independent identity for a JSON document.
 * Object key order is not semantic in JSON; ARRAY order is, and is preserved.
 */
function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort)
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
    return v
  }
  return JSON.stringify(sort(value))
}

/**
 * Are two .json files the SAME DOCUMENT, differing only in formatting? (MAC-13)
 *
 * WHY THIS EXISTS. The shipped PowerShell installer serialises `.claude/settings.json` with
 * PowerShell 5.1's `ConvertTo-Json`, whose alignment-based layout and CRLF endings `JSON.stringify`
 * does not reproduce. The two proposals are identical documents and different bytes. Without this
 * check, EVERY existing Windows user who moves to the Node entry point sees their settings.json
 * classified MERGE -- "pre-existing user file; requires explicit approval" -- for a whitespace
 * difference. That is a false alarm on the single most sensitive file in the install (a permission
 * change), on the exact upgrade path this programme was built to create.
 *
 * Safety: this can only ever turn a MERGE into a PRESERVE, and PRESERVE is a NO-OP. It never
 * causes a write, never skips an approval that would have changed a file, and never applies to a
 * non-JSON file. A file whose content genuinely differs still classifies exactly as before.
 */
function jsonEquivalent(targetPath, stagedPath, rel) {
  if (!rel.toLowerCase().endsWith('.json')) return false
  try {
    return canonicalJson(JSON.parse(readText(targetPath))) === canonicalJson(JSON.parse(readText(stagedPath)))
  } catch {
    return false   // unparseable on either side: not equivalent, fall through to normal classification
  }
}

function defaultStageDir() {
  const tempRoot = process.env.TEMP || process.env.TMPDIR || '/tmp'
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return join(tempRoot, 'counsel-install', `stage-${stamp}`)
}

function resolveModelMap(source, harness) {
  if (harness !== 'claude') {
    // Non-claude harnesses use the semantic class names themselves as effort guidance
    // (runtime/HARNESS.md) -- there is no vendor model id to resolve.
    return {
      placeholders: { '{{MODEL_ECONOMY}}': 'ECONOMY', '{{MODEL_STANDARD}}': 'STANDARD', '{{MODEL_DEEP}}': 'DEEP-REASONING' },
      classes: { ECONOMY: 'ECONOMY', STANDARD: 'STANDARD', 'DEEP-REASONING': 'DEEP-REASONING' },
      fallback: 'STANDARD',
    }
  }
  let mmPath = join(source, 'adapters', 'claude', 'model-map.json')
  if (!existsSync(mmPath)) mmPath = join(source, 'registry', 'model-map.json')  // pre-0.1.5 source
  if (!existsSync(mmPath)) throw new PlanError('Source is missing model-map.json (adapters\\claude\\ or registry\\)')
  return JSON.parse(readText(mmPath))
}

/**
 * Build the complete staged file set and the PLAN.
 * Returns { planPath, plan }. Throws PlanError with the PowerShell's message text on bad input.
 */
export function buildPlan(options) {
  const target = options.target
  const source = options.source
  const harness = String(options.harness ?? 'claude').trim().toLowerCase()
  const mode = options.mode ?? 'pair'
  const installSettingsBaseline = String(options.installSettingsBaseline ?? 'yes')
  const claudeMdContentPath = options.claudeMdContentPath ?? ''
  const stageDir = options.stageDir || defaultStageDir()

  if (!existsSync(target) || !statSync(target).isDirectory()) throw new PlanError(`Target not found: ${target}`)
  if (!HARNESSES.includes(harness)) throw new PlanError(`Unknown harness: ${harness} (claude|cursor|codex)`)
  for (const req of [join('runtime', 'rules'), join('scaffold', 'session'), join('scaffold', 'work'),
                     join('scaffold', 'SCHEMA-VERSION'), 'VERSION']) {
    if (!existsSync(join(source, req))) throw new PlanError(`Source is missing required piece: ${req} (at ${source})`)
  }

  const runtimeVersion = readText(join(source, 'VERSION')).trim()
  const cpSchema = readText(join(source, 'scaffold', 'SCHEMA-VERSION')).trim()
  const warnings = []
  const modelMap = resolveModelMap(source, harness)

  let layerList = String(options.layers ?? 'core').split(',').map((l) => l.trim().toLowerCase()).filter(Boolean)
  for (const l of layerList) if (!LAYERS.includes(l)) throw new PlanError(`Unknown layer: ${l}`)
  if (!layerList.includes('core')) layerList = ['core', ...layerList]

  ensureDir(stageDir)
  const staged = []
  const stage = (rel, content, extra = {}) => {
    writeAtomic(join(stageDir, toNative(rel)), content)
    staged.push({ rel: toManifestPath(rel), ...extra })
    return toManifestPath(rel)
  }

  // 1. Rules -> the harness-neutral home .counsel/rules/. Always-on delivery happens via the
  //    AGENTS.md sentinel block (step 5); these on-disk copies serve on-demand loading, doctor
  //    integrity, and non-claude harnesses.
  for (const file of listFiles(join(source, 'runtime', 'rules'), { extension: '.md' })) {
    stage(`.counsel/rules/${basename(file)}`, readText(file), { owned: true })
  }

  // 2. Agents per layer (counsel-owned; model placeholders resolved)
  const tiers = []
  for (const l of layerList) for (const t of (TIER_MAP[l] ?? [])) if (!tiers.includes(t)) tiers.push(t)
  const agentsDir = harness === 'claude' ? '.claude/agents' : '.counsel/agents'
  for (const tier of tiers) {
    const tierDir = join(source, 'runtime', 'agents', tier)
    if (!existsSync(tierDir)) { warnings.push(`Tier dir missing in source: ${tier}`); continue }
    for (const file of listFiles(tierDir, { extension: '.md' })) {
      stage(`${agentsDir}/${basename(file)}`, resolveModelPlaceholders(readText(file), modelMap, warnings), { owned: true })
    }
  }

  // 3. .counsel/config.yaml (control plane, user-owned)
  let cfg = readText(join(source, 'scaffold', 'templates', 'config.yaml.template'))
  cfg = cfg.split('{{CONTROL_PLANE_SCHEMA}}').join(cpSchema).split('{{RUNTIME_VERSION}}').join(runtimeVersion)
  cfg = cfg.split('{{LAYERS}}').join(layerList.join(', ')).split('{{MODE}}').join(mode).split('{{HARNESS}}').join(harness)
  cfg = cfg.split('{{MODEL_ECONOMY_VALUE}}').join(modelMap.classes.ECONOMY)
           .split('{{MODEL_STANDARD_VALUE}}').join(modelMap.classes.STANDARD)
           .split('{{MODEL_DEEP_VALUE}}').join(modelMap.classes['DEEP-REASONING'])
  stage('.counsel/config.yaml', cfg, { owned: false })

  // 4. Session + work scaffolds
  for (const file of listFiles(join(source, 'scaffold', 'session'))) {
    stage(`.counsel/session/${basename(file)}`, readText(file), { owned: true })
  }
  const workRoot = join(source, 'scaffold', 'work')
  for (const file of listFiles(workRoot, { recursive: true })) {
    stage(`.counsel/work/${toManifestPath(relative(workRoot, file))}`, readText(file), { owned: true })
  }

  // 5. AGENTS.md constitution (user-owned). The always-on rules ride inside a sentinel-delimited
  //    region managed by the installer; user content OUTSIDE the region is never touched on update.
  const sentinelBeginLine = `<!-- counsel:rules v${runtimeVersion} begin -- Counsel-owned always-on rules. Managed by the installer; edits inside this block are overwritten on update. Put project-specific law ABOVE this block. -->`
  const sentinelEnd = '<!-- counsel:rules end -->'
  let rulesBlock = ''
  for (const r of ALWAYS_ON_RULES) {
    const rp = join(source, 'runtime', 'rules', r)
    if (existsSync(rp)) rulesBlock += readText(rp).replace(/\s+$/, '') + '\n\n'
    else warnings.push(`Always-on rule missing in source: ${r}`)
  }
  rulesBlock = rulesBlock.replace(/\s+$/, '')

  let constitutionBase = null
  if (claudeMdContentPath) {
    if (!existsSync(claudeMdContentPath)) throw new PlanError(`ClaudeMdContentPath not found: ${claudeMdContentPath}`)
    constitutionBase = readText(claudeMdContentPath)
  } else if (existsSync(join(target, 'AGENTS.md'))) {
    constitutionBase = readText(join(target, 'AGENTS.md'))   // update path: refresh the region in place
  }

  if (constitutionBase !== null) {
    const regionText = `${sentinelBeginLine}\n${rulesBlock}\n${sentinelEnd}`
    const regionPattern = /<!-- counsel:rules v[^\r\n]*begin[\s\S]*?<!-- counsel:rules end -->/
    let agentsMd
    if (regionPattern.test(constitutionBase)) {
      // Function replacement, so a '$' inside the rules text is never read as a capture reference.
      agentsMd = constitutionBase.replace(regionPattern, () => regionText)
    } else if (constitutionBase.includes('{{ALWAYS_ON_RULES_CONTENT}}')) {
      agentsMd = constitutionBase.split('{{ALWAYS_ON_RULES_CONTENT}}').join(rulesBlock)
      if (!regionPattern.test(agentsMd)) agentsMd = agentsMd + '\n' + regionText + '\n'
    } else {
      agentsMd = constitutionBase.replace(/\s+$/, '') + '\n\n' + regionText + '\n'
    }
    agentsMd = agentsMd.split('{{RUNTIME_VERSION}}').join(runtimeVersion).split('{{HARNESS}}').join(harness)
    if (Buffer.byteLength(agentsMd, 'utf8') > 32768) {
      warnings.push('AGENTS.md exceeds 32 KiB -- Codex truncates beyond this; trim project content or rules')
    }
    stage('AGENTS.md', agentsMd, { owned: false, region_sha: sha256Text(regionText) })
    if (harness === 'claude') {
      stage('CLAUDE.md', readText(join(source, 'scaffold', 'templates', 'CLAUDE.md.template')), { owned: false })
    }
  } else {
    warnings.push('No constitution content (-ClaudeMdContentPath) and no existing AGENTS.md -- always-on rules will only exist under .counsel\\rules\\, not in a constitution')
  }

  // 5b. Skills for harnesses without a plugin channel (counsel-owned copies)
  if (harness !== 'claude') {
    const skillsRoot = join(source, 'runtime', 'skills')
    const skillsTargetDir = harness === 'codex' ? '.codex/skills' : '.cursor/skills'
    if (existsSync(skillsRoot)) {
      for (const name of readdirSync(skillsRoot)) {
        const sk = join(skillsRoot, name, 'SKILL.md')
        if (existsSync(sk)) stage(`${skillsTargetDir}/${name}/SKILL.md`, readText(sk), { owned: true })
      }
    }
  }

  // 5c. Cursor rule emission (.mdc) per adapters/cursor/rules-map.json
  if (harness === 'cursor') {
    const rmPath = join(source, 'adapters', 'cursor', 'rules-map.json')
    if (existsSync(rmPath)) {
      const rulesMap = JSON.parse(readText(rmPath))
      for (const [ruleName, spec] of Object.entries(rulesMap.rules ?? {})) {
        const srcRule = join(source, 'runtime', 'rules', ruleName)
        if (!existsSync(srcRule)) { warnings.push(`rules-map references missing rule: ${ruleName}`); continue }
        let fm = '---\n'
        if (spec?.description) fm += `description: ${spec.description}\n`
        if (spec?.globs) fm += `globs: ${spec.globs}\n`
        fm += `alwaysApply: ${spec?.alwaysApply ? 'true' : 'false'}\n---\n`
        const mdcName = 'counsel-' + ruleName.replace(/\.md$/, '') + '.mdc'
        stage(`.cursor/rules/${mdcName}`, fm + readText(srcRule), { owned: true })
      }
    } else {
      warnings.push('cursor harness: adapters\\cursor\\rules-map.json missing in source; no .mdc rules emitted (AGENTS.md still carries always-on rules)')
    }
  }

  // 6. .claude/settings.json proposal (claude only; user-owned; ALWAYS approval-gated)
  if (harness === 'claude' && installSettingsBaseline === 'yes') {
    const baseline = JSON.parse(readText(join(source, 'scaffold', 'templates', 'settings-baseline.json')))
    const targetSettingsPath = join(target, '.claude', 'settings.json')
    let proposed
    if (existsSync(targetSettingsPath)) {
      const existing = JSON.parse(readText(targetSettingsPath))
      if (!existing.permissions) existing.permissions = {}
      for (const kind of ['deny', 'ask']) {
        const current = [].concat(existing.permissions[kind] ?? [])
        const additions = [].concat(baseline.permissions?.[kind] ?? []).filter((x) => !current.includes(x))
        existing.permissions[kind] = current.concat(additions)
      }
      proposed = JSON.stringify(existing, null, 2)
    } else {
      proposed = JSON.stringify({ permissions: baseline.permissions }, null, 2)
    }
    stage('.claude/settings.json', proposed, { owned: false, settings: true })
  }

  // 7. .gitignore additions (user-owned merge)
  const giPath = join(target, '.gitignore')
  const giExisting = existsSync(giPath) ? readText(giPath) : ''
  let giNew = giExisting
  if (giNew && !giNew.endsWith('\n')) giNew += '\n'
  const existingLines = giExisting.split(/\r?\n/)
  for (const line of GITIGNORE_LINES) if (!existingLines.includes(line)) giNew += line + '\n'
  stage('.gitignore', giNew, { owned: false })

  // --- classify -------------------------------------------------------------
  const ownedByManifest = new Map()
  const manifestPath = join(target, '.counsel', 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      const mf = JSON.parse(readText(manifestPath))
      for (const f of [].concat(mf.files ?? [])) if (f?.owned) ownedByManifest.set(toManifestPath(f.path), f.sha256)
    } catch (err) {
      warnings.push(`Existing manifest unreadable: ${err.message}`)
    }
  }

  const items = []
  for (const s of staged) {
    const stagedPath = join(stageDir, toNative(s.rel))
    const targetPath = join(target, toNative(s.rel))
    const shaStaged = sha256File(stagedPath)
    let cls = '', shaTarget = null, approved = null, note = ''
    if (!existsSync(targetPath)) {
      cls = 'CREATE'; approved = true
    } else {
      shaTarget = sha256File(targetPath)
      if (shaTarget === shaStaged || jsonEquivalent(targetPath, stagedPath, s.rel)) {
        cls = 'PRESERVE'
      } else if (ownedByManifest.has(s.rel)) {
        if (ownedByManifest.get(s.rel) !== shaTarget) {
          cls = 'CONFLICT'; note = 'counsel-owned file locally modified; resolve then re-plan'
        } else {
          cls = 'MERGE'; approved = false; note = 'owned file changed upstream; approval = accept update'
        }
      } else {
        cls = 'MERGE'; approved = false; note = 'pre-existing user file; requires explicit approval'
      }
    }
    if (s.settings) {
      // A permission change is never silent, in any class.
      if (cls === 'CREATE') { approved = false; note = 'PERMISSION CHANGE: requires explicit approval (never silent)' }
      if (cls === 'MERGE') { note = 'PERMISSION CHANGE: ' + note }
    }
    const item = { path: s.rel, class: cls, owned: !!s.owned, sha_staged: shaStaged, sha_target: shaTarget, approved, note }
    if (s.region_sha) item.region_sha = s.region_sha
    items.push(item)
  }

  // 8. Migration removals: counsel-owned files from pre-0.1.5 installs whose home moved
  //    (.claude/rules/ -> AGENTS.md sentinel + .counsel/rules/). Approval-gated, unmodified-only.
  const stagedRels = new Set(staged.map((s) => s.rel))
  for (const [ownedPath, ownedSha] of ownedByManifest) {
    if (!ownedPath.startsWith('.claude/rules/') || stagedRels.has(ownedPath)) continue
    const tp = join(target, toNative(ownedPath))
    if (!existsSync(tp)) continue
    const shaT = sha256File(tp)
    if (shaT === ownedSha) {
      items.push({ path: ownedPath, class: 'REMOVE', owned: true, sha_staged: null, sha_target: shaT, approved: false,
        note: 'pre-0.1.5 always-on rule copy; now delivered via AGENTS.md sentinel block + .counsel/rules/ (approval = remove, backed up)' })
    } else {
      items.push({ path: ownedPath, class: 'CONFLICT', owned: true, sha_staged: null, sha_target: shaT, approved: null,
        note: 'counsel-owned legacy rule locally modified; resolve then re-plan' })
    }
  }

  const plan = {
    schema_version: 1,
    created: new Date().toISOString(),
    source,
    runtime_version: runtimeVersion,
    control_plane_schema: cpSchema,
    target,
    layers: layerList,
    mode,
    harness,
    stage_dir: stageDir,
    warnings,
    items,
  }
  const planPath = join(stageDir, 'PLAN.json')
  writeAtomic(planPath, JSON.stringify(plan, null, 2))
  return { planPath, plan }
}

/** CLI wrapper: prints the same report the PowerShell prints and returns its exit code. */
export function runPlan(options, write = (l) => process.stdout.write(l + '\n')) {
  let result
  try {
    result = buildPlan(options)
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    return 1
  }
  const { planPath, plan } = result
  const counts = {}
  for (const i of plan.items) counts[i.class] = (counts[i.class] ?? 0) + 1
  write(`PLAN written: ${planPath}`)
  write('Items: ' + Object.keys(counts).sort().map((k) => `${k}=${counts[k]}`).join('  '))
  for (const w of plan.warnings) write(`WARN  ${w}`)
  for (const i of plan.items) write(`  ${i.class.padEnd(9)} ${i.path}${i.note ? '  -- ' + i.note : ''}`)
  return 0
}

export { PlanError }
