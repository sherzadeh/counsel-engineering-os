// Counsel Engineering OS -- implementation parity tests (MAC-11).
// Provenance: ORIGINAL (Apache-2.0). Run: node tests/node/run-parity-tests.mjs
//
// WITHOUT THIS FILE THE PORT ROTS. Two implementations that are equal today drift the moment one
// of them is edited alone, and the drift is invisible until a user installs on one platform and
// repairs on another. So: run the SAME fixture through both implementations and require identical
// plans, identical manifests, and byte-identical installed trees.
//
// What is compared, and what is deliberately NOT:
//   COMPARED  every plan item's path, class, owned flag, approved flag, note, and sha_staged;
//             every manifest entry's path, owned, sha256, runtime_version, applied_class;
//             the SHA-256 of every installed file.
//   IGNORED   `created` / `applied_at` timestamps and `stage_dir` (per-run values, not behaviour),
//             and the JSON TEXT itself. PowerShell's ConvertTo-Json writes `"key":  value` with
//             CRLF and its own indent; JSON.stringify does not reproduce that, and chasing byte
//             equality of the serialiser would buy nothing. SEMANTIC equality is the contract --
//             the HASHES are the part that must match byte for byte, and they are compared.
//
// Skips where PowerShell is absent (macOS, Linux), counted separately and never silently: there is
// nothing to compare against on a platform that has only one implementation.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { sha256File, sha256Text } from '../../scripts/node/lib/hash.mjs'
import { readText } from '../../scripts/node/lib/fsx.mjs'
import { toManifestPath } from '../../scripts/node/lib/paths.mjs'
import { powerShellEnv } from '../../scripts/node/lib/winps.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const NODE_CLI = join(REPO, 'scripts', 'node', 'counsel.mjs')
const PS_PLAN = join(REPO, 'scripts', 'install', 'install-plan.ps1')
const PS_APPLY = join(REPO, 'scripts', 'install', 'install-apply.ps1')

let passed = 0, failed = 0, skipped = 0
const failures = []
const pass = (n) => { passed++; console.log(`PASS  ${n}`) }
const fail = (n, d) => { failed++; failures.push(`${n}: ${d}`); console.log(`FAIL  ${n} -- ${d}`) }
const skip = (n, w) => { skipped++; console.log(`SKIP  ${n} -- ${w}`) }
const check = (n, ok, d = 'differed') => { if (ok) pass(n); else fail(n, d) }

function findPowerShell() {
  if (process.platform !== 'win32') return null
  for (const exe of ['powershell', 'pwsh']) {
    if (spawnSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore', env: powerShellEnv() }).status === 0) return exe
  }
  return null
}

const powershell = findPowerShell()
if (!powershell) {
  skip('PARITY: plans are semantically identical', 'PowerShell not available on this platform')
  skip('PARITY: manifests are semantically identical', 'PowerShell not available on this platform')
  skip('PARITY: installed trees are byte-identical', 'PowerShell not available on this platform')
  skip('PARITY: the comparator can actually fail', 'PowerShell not available on this platform')
  report()
} else {
  await main()
}

function walk(root, base = root) {
  if (!existsSync(root)) return []
  const out = []
  for (const name of readdirSync(root)) {
    const full = join(root, name)
    const stats = statSync(full)
    if (stats.isDirectory()) out.push(...walk(full, base))
    else out.push(toManifestPath(relative(base, full)))
  }
  return out.sort()
}

/**
 * Key-sorted, 2-space JSON: a serialiser-independent identity for a JSON document.
 * Used to compare .json artefacts by VALUE, which is their actual contract -- see below.
 */
function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort)
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
    return v
  }
  return JSON.stringify(sort(value), null, 2)
}

/**
 * The comparable shape of a plan: behaviour only, no per-run values.
 *
 * KNOWN, DELIBERATE EXCEPTION -- staged .json files are compared by VALUE, not by raw hash.
 * PowerShell 5.1's ConvertTo-Json emits its own alignment-based layout (`"key":  value`, CRLF,
 * indentation aligned under the key) which JSON.stringify does not reproduce, so a staged
 * .claude/settings.json is semantically identical and byte-different between implementations.
 * The contract for a JSON proposal is its VALUE; whitespace is not behaviour, and hand-rolling a
 * PowerShell-shaped serialiser to chase byte equality would add a fragile moving part for nothing.
 * Every NON-json staged file is still compared by raw hash, byte for byte.
 *
 * USER-VISIBLE CONSEQUENCE, stated rather than buried: if one implementation applies
 * .claude/settings.json and the other later re-plans the same project, the file will classify as
 * MERGE ("pre-existing user file; requires explicit approval") purely because of that whitespace.
 * That is safe -- nothing is applied without approval -- but it is a spurious prompt, and it is
 * tracked as MAC-13 rather than treated as acceptable.
 */
function planShape(plan, stageDir) {
  return [...plan.items]
    .map((i) => {
      const path = toManifestPath(i.path)
      let staged = i.sha_staged ?? null
      if (staged && path.endsWith('.json')) {
        const stagedFile = join(stageDir, ...path.split('/'))
        if (existsSync(stagedFile)) staged = 'value:' + sha256Text(canonicalJson(JSON.parse(readText(stagedFile))))
      }
      return {
        path, class: i.class, owned: !!i.owned,
        approved: i.approved ?? null, note: i.note ?? '', sha_staged: staged,
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

function manifestShape(manifest) {
  return [...(manifest.files ?? [])]
    .map((f) => ({
      path: toManifestPath(f.path), owned: !!f.owned, sha256: f.sha256,
      runtime_version: f.runtime_version, applied_class: f.applied_class,
      region_sha256: f.region_sha256 ?? null,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

/** Return the first human-readable difference between two shapes, or null when equal. */
function firstDifference(a, b, label) {
  if (a.length !== b.length) {
    const only = (x, y) => x.filter((i) => !y.some((j) => j.path === i.path)).map((i) => i.path)
    return `${label} count ${a.length} vs ${b.length}; powershell-only=[${only(a, b)}] node-only=[${only(b, a)}]`
  }
  for (let i = 0; i < a.length; i++) {
    for (const key of Object.keys(a[i])) {
      if (JSON.stringify(a[i][key]) !== JSON.stringify(b[i][key])) {
        return `${label} '${a[i].path}' field '${key}': powershell=${JSON.stringify(a[i][key])} node=${JSON.stringify(b[i][key])}`
      }
    }
  }
  return null
}

async function main() {
  const ROOT = join(tmpdir(), `counsel mac11 parity ${process.pid}`)
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })

  const constitution = join(ROOT, 'constitution.txt')
  writeFileSync(constitution, '# ParityProj -- Engineering Constitution\n(fixture content)\n', 'utf8')

  const targetPs = join(ROOT, 'target ps'), targetNode = join(ROOT, 'target node')
  const stagePs = join(ROOT, 'stage ps'), stageNode = join(ROOT, 'stage node')
  mkdirSync(targetPs, { recursive: true }); mkdirSync(targetNode, { recursive: true })

  const planArgs = (target, stage) => [
    '-Target', target, '-Layers', 'core,builder', '-Source', REPO,
    '-StageDir', stage, '-ClaudeMdContentPath', constitution,
  ]

  const psPlan = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_PLAN, ...planArgs(targetPs, stagePs)], { encoding: 'utf8', env: powerShellEnv() })
  const nodePlan = spawnSync(process.execPath, [NODE_CLI, 'plan', ...planArgs(targetNode, stageNode)], { encoding: 'utf8' })
  const plannersOk = psPlan.status === 0 && nodePlan.status === 0
  check('parity: both planners exit 0', plannersOk,
    `powershell=${psPlan.status} node=${nodePlan.status} ${(psPlan.stderr || '') + (nodePlan.stderr || '')}`)

  // Stop cleanly rather than crashing on a missing PLAN.json. A test that dies with an unhandled
  // ENOENT reports a stack trace where it should report a diagnosis -- and buries the real cause.
  if (!plannersOk || !existsSync(join(stagePs, 'PLAN.json')) || !existsSync(join(stageNode, 'PLAN.json'))) {
    fail('PARITY: plans are semantically identical', 'a planner failed; nothing to compare (see the exit codes above)')
    rmSync(ROOT, { recursive: true, force: true })
    report()
    return
  }

  const planA = JSON.parse(readText(join(stagePs, 'PLAN.json')))
  const planB = JSON.parse(readText(join(stageNode, 'PLAN.json')))
  const shapeA = planShape(planA, stagePs), shapeB = planShape(planB, stageNode)
  const planDiff = firstDifference(shapeA, shapeB, 'plan item')
  check(`PARITY: plans are semantically identical (${shapeA.length} items)`, planDiff === null, planDiff ?? '')

  // Name the known divergence explicitly rather than letting the .json exception hide it: the
  // staged settings proposal IS byte-different, and that fact should be visible in the output.
  const settingsA = planA.items.find((i) => toManifestPath(i.path) === '.claude/settings.json')
  const settingsB = planB.items.find((i) => toManifestPath(i.path) === '.claude/settings.json')
  if (settingsA && settingsB) {
    const byteEqual = settingsA.sha_staged === settingsB.sha_staged
    const valueEqual = canonicalJson(JSON.parse(readText(join(stagePs, '.claude', 'settings.json'))))
      === canonicalJson(JSON.parse(readText(join(stageNode, '.claude', 'settings.json'))))
    check('parity: staged settings.json is identical IN VALUE (whitespace divergence is known, MAC-13)',
      valueEqual, 'the settings proposals differ in content, not merely in formatting')
    if (!byteEqual) {
      console.log('NOTE  known divergence confirmed: staged .claude/settings.json differs byte-wise')
      console.log('      (PowerShell ConvertTo-Json layout vs JSON.stringify) but is equal in value.')
      console.log('      Consequence: a cross-implementation re-plan classifies it MERGE. Tracked as MAC-13.')
    }
  }

  check('parity: the fixture is non-trivial (>20 planned items)', shapeA.length > 20, `only ${shapeA.length} items`)
  check('parity: plan-level fields agree (runtime_version, control_plane_schema, harness, layers)',
    planA.runtime_version === planB.runtime_version &&
    String(planA.control_plane_schema) === String(planB.control_plane_schema) &&
    planA.harness === planB.harness &&
    JSON.stringify(planA.layers) === JSON.stringify(planB.layers),
    `${planA.runtime_version}/${planA.control_plane_schema}/${planA.harness} vs ${planB.runtime_version}/${planB.control_plane_schema}/${planB.harness}`)

  const psApply = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_APPLY, '-PlanPath', join(stagePs, 'PLAN.json')], { encoding: 'utf8', env: powerShellEnv() })
  const nodeApply = spawnSync(process.execPath, [NODE_CLI, 'apply', '-PlanPath', join(stageNode, 'PLAN.json')], { encoding: 'utf8' })
  check('parity: both appliers exit 0', psApply.status === 0 && nodeApply.status === 0,
    `powershell=${psApply.status} node=${nodeApply.status} ${(psApply.stderr || '') + (nodeApply.stderr || '')}`)

  const mfA = JSON.parse(readText(join(targetPs, '.counsel', 'manifest.json')))
  const mfB = JSON.parse(readText(join(targetNode, '.counsel', 'manifest.json')))
  const mfShapeA = manifestShape(mfA), mfShapeB = manifestShape(mfB)
  const mfDiff = firstDifference(mfShapeA, mfShapeB, 'manifest entry')
  check(`PARITY: manifests are semantically identical (${mfShapeA.length} entries)`, mfDiff === null, mfDiff ?? '')

  // The strongest check: forget the metadata, compare what actually landed on disk. `.counsel/
  // originals` and the manifest itself carry per-run values and are excluded by name, not by luck.
  const skipPath = (p) => p.startsWith('.counsel/originals/') || p === '.counsel/manifest.json' || p === '.counsel/credential-liveness.json'
  const filesA = walk(targetPs).filter((p) => !skipPath(p))
  const filesB = walk(targetNode).filter((p) => !skipPath(p))
  const listDiff = JSON.stringify(filesA) === JSON.stringify(filesB)
  check(`PARITY: installed trees contain the same files (${filesA.length})`, listDiff,
    `powershell-only=[${filesA.filter((f) => !filesB.includes(f))}] node-only=[${filesB.filter((f) => !filesA.includes(f))}]`)

  if (listDiff) {
    const mismatched = filesA.filter((p) => sha256File(join(targetPs, p)) !== sha256File(join(targetNode, p)))
    check('PARITY: every installed file is byte-identical between implementations',
      mismatched.length === 0, `differing: ${mismatched.join(', ')}`)
  } else {
    fail('PARITY: every installed file is byte-identical between implementations', 'file lists already differ')
  }

  // --- MAC-13: the migration path an existing Windows user actually walks.
  // PowerShell wrote settings.json; Node re-plans the same project. Before the fix this classified
  // MERGE ("pre-existing user file; requires explicit approval") purely because ConvertTo-Json's
  // layout is not JSON.stringify's -- a false alarm on the most sensitive file in the install.
  const stagePs2 = join(ROOT, 'stage ps approved')
  spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_PLAN, ...planArgs(targetPs, stagePs2)],
    { encoding: 'utf8', env: powerShellEnv() })
  const approvedPlanPath = join(stagePs2, 'PLAN.json')
  if (existsSync(approvedPlanPath)) {
    const approvedPlan = JSON.parse(readText(approvedPlanPath))
    for (const i of approvedPlan.items) if (toManifestPath(i.path) === '.claude/settings.json') i.approved = true
    writeFileSync(approvedPlanPath, JSON.stringify(approvedPlan, null, 2), 'utf8')
    const psApply2 = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_APPLY, '-PlanPath', approvedPlanPath],
      { encoding: 'utf8', env: powerShellEnv() })
    check('mac-13: PowerShell writes settings.json when approved', psApply2.status === 0 &&
      existsSync(join(targetPs, '.claude', 'settings.json')), psApply2.stderr || 'settings.json not written')

    const stageNode2 = join(ROOT, 'stage node replan')
    const replan = spawnSync(process.execPath, [NODE_CLI, 'plan', ...planArgs(targetPs, stageNode2)], { encoding: 'utf8' })
    if (replan.status === 0 && existsSync(join(stageNode2, 'PLAN.json'))) {
      const replanned = JSON.parse(readText(join(stageNode2, 'PLAN.json')))
      const s = replanned.items.find((i) => toManifestPath(i.path) === '.claude/settings.json')
      check('MAC-13: Node re-planning a PowerShell-written settings.json classifies PRESERVE, not MERGE',
        s?.class === 'PRESERVE', `classified ${s?.class} -- ${s?.note}`)
      // NEGATIVE CONTROL, and it has to be the right one. Adding an entry to the target does NOT
      // work as a control: the planner's settings step merges the baseline INTO the user's file and
      // re-serialises the whole object, so any user addition is carried into the staged proposal and
      // the two are genuinely equal. The case that must still demand approval is the opposite one --
      // the target is MISSING a baseline entry, so Counsel is PROPOSING to add a permission rule.
      // That must never collapse to a silent PRESERVE.
      const settingsPath = join(targetPs, '.claude', 'settings.json')
      const original = readText(settingsPath)
      const mutated = JSON.parse(original)
      mutated.permissions = mutated.permissions ?? {}
      mutated.permissions.deny = (mutated.permissions.deny ?? []).slice(1)   // drop a baseline deny
      writeFileSync(settingsPath, JSON.stringify(mutated, null, 2), 'utf8')
      const stageNode3 = join(ROOT, 'stage node changed')
      spawnSync(process.execPath, [NODE_CLI, 'plan', ...planArgs(targetPs, stageNode3)], { encoding: 'utf8' })
      const changed = JSON.parse(readText(join(stageNode3, 'PLAN.json')))
      const s2 = changed.items.find((i) => toManifestPath(i.path) === '.claude/settings.json')
      check('MAC-13: a PROPOSED permission change still demands approval (the fix is not a blanket pass)',
        s2?.class !== 'PRESERVE' && s2?.approved !== true,
        `classified ${s2?.class}, approved=${s2?.approved}`)
      writeFileSync(settingsPath, original, 'utf8')
    } else {
      fail('MAC-13: Node re-planning a PowerShell-written settings.json classifies PRESERVE, not MERGE',
        `re-plan exited ${replan.status}`)
    }
  } else {
    fail('mac-13: PowerShell writes settings.json when approved', 'second PowerShell plan produced no PLAN.json')
  }

  // A parity test never observed failing is a parity test nobody should trust. Perturb a copy of
  // one plan and require the comparator to name the difference.
  const perturbed = planShape(planB, stageNode).map((i, idx) => (idx === 0 ? { ...i, sha_staged: 'deliberate-divergence' } : i))
  const injected = firstDifference(shapeA, perturbed, 'plan item')
  check('PARITY: the comparator can actually fail (deliberate divergence is caught and named)',
    injected !== null && injected.includes('deliberate-divergence'), injected ?? 'no difference reported')

  rmSync(ROOT, { recursive: true, force: true })
  report()
}

function report() {
  console.log('')
  console.log(`MAC-11 PARITY TESTS: ${passed} passed, ${failed} failed, ${skipped} skipped`)
  if (skipped) console.log('  (a skip is not a pass -- parity is UNPROVEN on any platform that skipped it)')
  if (failed) { console.log(''); for (const f of failures) console.log(`  - ${f}`) }
  process.exitCode = failed === 0 ? 0 : 1
}
