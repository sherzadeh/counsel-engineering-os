// Counsel Engineering OS -- cross-platform end-to-end lifecycle test (MAC-10 automation).
// Provenance: ORIGINAL (Apache-2.0). Run: node tests/node/run-e2e-tests.mjs
//
// Drives the WHOLE cycle through the Node entry point on whatever platform it is running on:
// plan -> apply -> doctor -> checkpoint -> restore -> session-doctor -> repair -> uninstall.
// Nothing is mocked; a real scratch project is created and really installed into.
//
// This is the part of MAC-10 that a machine can prove. MAC-10's own wording asks for the five
// PowerShell suites green "on a real Mac", which is not satisfiable as written -- those suites are
// PowerShell and a Mac has none. What IS satisfiable, and what this does, is prove that a Mac user
// can install, be diagnosed truthfully, checkpoint, restore, repair and uninstall. Running it in
// CI on macos-latest is what turns "should work" into "did work", every push.
//
// Exit codes asserted deliberately, not loosely: doctor must NOT return 1 (blocking) on a healthy
// fresh install, and 3 (credentials unverified) is a PASS -- withholding READY for unproven
// credentials is the behaviour, not a failure.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readText } from '../../scripts/node/lib/fsx.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(REPO, 'scripts', 'node', 'counsel.mjs')

let passed = 0, failed = 0, skipped = 0
const failures = []
const pass = (n) => { passed++; console.log(`PASS  ${n}`) }
const fail = (n, d) => { failed++; failures.push(`${n}: ${d}`); console.log(`FAIL  ${n} -- ${d}`) }
const check = (n, ok, d = '') => { if (ok) pass(n); else fail(n, d) }

function counsel(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, out: String(r.stdout ?? '') + String(r.stderr ?? '') }
}

// A path with a space, because a path without one proves nothing about the paths users have.
const ROOT = join(tmpdir(), `counsel e2e ${process.pid}`)
rmSync(ROOT, { recursive: true, force: true })
mkdirSync(ROOT, { recursive: true })

const target = join(ROOT, 'scratch project')
const stage = join(ROOT, 'stage dir')
const constitution = join(ROOT, 'constitution.txt')
mkdirSync(target, { recursive: true })
writeFileSync(constitution, '# E2E project -- Engineering Constitution\n(fixture)\n', 'utf8')

console.log(`platform: ${process.platform}  node: ${process.version}`)

// --- plan
const plan = counsel('plan', '-Target', target, '-Layers', 'core,builder', '-Source', REPO,
  '-StageDir', stage, '-ClaudeMdContentPath', constitution)
check('e2e: plan exits 0', plan.code === 0, plan.out)
check('e2e: PLAN.json written', existsSync(join(stage, 'PLAN.json')))
const planned = existsSync(join(stage, 'PLAN.json')) ? JSON.parse(readText(join(stage, 'PLAN.json'))) : { items: [] }
check('e2e: fresh target plans as all CREATE', planned.items.every((i) => i.class === 'CREATE'),
  planned.items.filter((i) => i.class !== 'CREATE').map((i) => `${i.path}=${i.class}`).join(', '))
const settingsItem = planned.items.find((i) => i.path === '.claude/settings.json')
check('e2e: settings.json is approval-gated (approved=false)', settingsItem?.approved === false,
  `approved=${settingsItem?.approved}`)
check('e2e: plan wrote NOTHING into the target', readdirSync(target).length === 0,
  `target contains: ${readdirSync(target).join(', ')}`)

// --- apply
const applied = counsel('apply', '-PlanPath', join(stage, 'PLAN.json'))
check('e2e: apply exits 0', applied.code === 0, applied.out)
check('e2e: rules installed', existsSync(join(target, '.counsel', 'rules', 'evidence.md')))
check('e2e: agents installed', existsSync(join(target, '.claude', 'agents', 'tech-lead.md')))
check('e2e: AGENTS.md constitution created', existsSync(join(target, 'AGENTS.md')))
check('e2e: settings.json NOT written without approval', !existsSync(join(target, '.claude', 'settings.json')))
check('e2e: ownership manifest written', existsSync(join(target, '.counsel', 'manifest.json')))
const agentsMd = existsSync(join(target, 'AGENTS.md')) ? readText(join(target, 'AGENTS.md')) : ''
check('e2e: sentinel rules block embedded',
  /<!-- counsel:rules v[^\r\n]*begin/.test(agentsMd) && agentsMd.includes('<!-- counsel:rules end -->'))
const agentText = existsSync(join(target, '.claude', 'agents', 'tech-lead.md'))
  ? readText(join(target, '.claude', 'agents', 'tech-lead.md')) : ''
check('e2e: model placeholders fully resolved', !agentText.includes('{{MODEL_'))

// --- doctor
const doc = counsel('doctor', '-ProjectDir', target, '-OsDir', REPO)
check('e2e: doctor does NOT report BLOCKING on a healthy install', doc.code !== 1, `exit ${doc.code}`)
check('e2e: doctor reports manifest integrity',
  doc.out.includes('ownership integrity: all owned files present and unmodified'), doc.out.slice(0, 400))
check('e2e: doctor withholds bare READY while credentials are unproven (exit 3 is the point)',
  doc.code !== 0 || !/RESULT: READY \(/.test(doc.out), `exit ${doc.code}`)

// --- doctor must actually be able to fail
rmSync(join(target, '.counsel', 'rules', 'safety-base.md'), { force: true })
const docBad = counsel('doctor', '-ProjectDir', target, '-OsDir', REPO)
check('e2e: doctor exits 1 and NAMES a missing owned file (proven able to fail)',
  docBad.code === 1 && docBad.out.includes('owned file MISSING: .counsel/rules/safety-base.md'),
  `exit ${docBad.code}`)

// --- repair
const repaired = counsel('repair', '-Target', target, '-Source', REPO)
check('e2e: repair exits 0', repaired.code === 0, repaired.out)
check('e2e: repair restored the missing owned file', existsSync(join(target, '.counsel', 'rules', 'safety-base.md')))

// --- repair preserves user work
const authority = join(target, '.counsel', 'rules', 'authority.md')
appendFileSync(authority, '\nLOCAL EDIT\n', 'utf8')
const repaired2 = counsel('repair', '-Target', target, '-Source', REPO)
check('e2e: repair exits 0 with a locally modified owned file present', repaired2.code === 0, repaired2.out)
check('e2e: repair PRESERVES a locally modified owned file without -IncludeModified',
  readText(authority).includes('LOCAL EDIT'))

// --- session continuity
const cp = counsel('checkpoint', '-Workspace', target, '-SessionDir', join(target, '.counsel', 'session'), '-Label', 'e2e')
check('e2e: checkpoint exits 0', cp.code === 0, cp.out)
check('e2e: LAST-CHECKPOINT pointer written', existsSync(join(target, '.counsel', 'session', 'LAST-CHECKPOINT.txt')))
const rs = counsel('restore', '-Workspace', target, '-SessionDir', join(target, '.counsel', 'session'))
check('e2e: restore runs and reports state (0 consistent / 2 drift, never a crash)',
  rs.code === 0 || rs.code === 2, `exit ${rs.code}`)
check('e2e: restore prints the RESTORE.md section', rs.out.includes('=== RESTORE.md ==='))
const sd = counsel('session-doctor', '-Workspace', target, '-SessionDir', join(target, '.counsel', 'session'))
check('e2e: session-doctor runs (0 healthy / 1 fail / 2 warn)', [0, 1, 2].includes(sd.code), `exit ${sd.code}`)

// --- uninstall
const uninstalled = counsel('uninstall', '-Target', target)
check('e2e: uninstall exits 0', uninstalled.code === 0, uninstalled.out)
check('e2e: uninstall removed owned rules', !existsSync(join(target, '.counsel', 'rules', 'evidence.md')))
check('e2e: uninstall PRESERVED the locally modified owned file (user work is never deleted)',
  existsSync(authority) && readText(authority).includes('LOCAL EDIT'))
check('e2e: uninstall left the user-owned constitution', existsSync(join(target, 'AGENTS.md')))
check('e2e: live manifest removed', !existsSync(join(target, '.counsel', 'manifest.json')))
const archived = existsSync(join(target, '.counsel', 'originals'))
  && readdirSync(join(target, '.counsel', 'originals')).some((d) => d.startsWith('uninstall-'))
check('e2e: manifest archived for audit rather than deleted', archived)

// --- release drift (canonical maintainer tree only; inert on every public install)
// The activation signal is scripts/release/check-drift.ps1 itself: that file is excluded from
// the public build, so only the canonical tree has it. These stubs prove the doctor's exit-code
// mapping without touching the network -- the real script clones the published mirror.
const driftProj = join(ROOT, 'drift project')
mkdirSync(driftProj, { recursive: true })
const noTooling = counsel('doctor', '-ProjectDir', driftProj, '-OsDir', REPO)
check('e2e: drift check INERT where release tooling is absent (the public-install case)',
  !noTooling.out.includes('release'), noTooling.out.slice(-400))

mkdirSync(join(driftProj, 'scripts', 'release'), { recursive: true })
writeFileSync(join(driftProj, 'scripts', 'release', 'check-drift.ps1'), 'exit 0\r\n', 'utf8')
const offline = counsel('doctor', '-ProjectDir', driftProj, '-OsDir', REPO)
check('e2e: offline run with release tooling says drift UNCHECKED and points at --probe',
  offline.out.includes('UNCHECKED') && offline.out.includes('--probe'), offline.out.slice(-400))

if (process.platform === 'win32') {
  const inSync = counsel('doctor', '-ProjectDir', driftProj, '-OsDir', REPO, '--probe')
  check('e2e: probe maps check-drift exit 0 to an INFO in-sync line',
    inSync.out.includes('in sync'), inSync.out.slice(-400))
  writeFileSync(join(driftProj, 'scripts', 'release', 'check-drift.ps1'), 'exit 1\r\n', 'utf8')
  const drifted = counsel('doctor', '-ProjectDir', driftProj, '-OsDir', REPO, '--probe')
  check('e2e: probe maps check-drift exit 1 to a RECOMMENDED drift finding (proven able to fail)',
    drifted.out.includes('PUBLIC MIRROR DRIFT') && /RECOMMENDED\s+release/.test(drifted.out),
    drifted.out.slice(-400))
  writeFileSync(join(driftProj, 'scripts', 'release', 'check-drift.ps1'), 'exit 2\r\n', 'utf8')
  const undet = counsel('doctor', '-ProjectDir', driftProj, '-OsDir', REPO, '--probe')
  check('e2e: probe maps check-drift exit 2 to UNDETERMINED, never a green',
    undet.out.includes('UNDETERMINED'), undet.out.slice(-400))
} else {
  skipped += 3
  console.log('SKIP  e2e drift probe mappings x3 -- the stub is PowerShell; drift mapping is UNPROVEN on this platform')
}

rmSync(ROOT, { recursive: true, force: true })
console.log('')
console.log(`E2E LIFECYCLE (${process.platform}): ${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`)
if (skipped) console.log('  (a skip is not a pass -- the skipped assertions are unproven on this platform)')
if (failed) { console.log(''); for (const f of failures) console.log(`  - ${f}`) }
process.exitCode = failed === 0 ? 0 : 1
