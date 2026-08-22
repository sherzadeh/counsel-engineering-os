// Counsel Engineering OS -- mechanical doctor engine, Node port (MAC-3).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/doctor.ps1.
//
// The counsel-doctor SKILL interprets this output and adds goal-awareness and remediation cards;
// this module does the deterministic checks and nothing else.
//
// Severities: BLOCKING / REQUIRED-FOR-SELECTED / RECOMMENDED / OPTIONAL / INFO / UNVERIFIED.
// Exit: 0 ready, 1 blocking present, 2 recommendations, 3 credentials unverified.
//
// THE PROPERTY THAT MUST SURVIVE THE PORT, above any other: doctor never reports READY for
// anything it could not actually verify. Missing optional tools are never blocking; unproven
// credentials are UNVERIFIED and exit 3, never a green light the user cannot cash. Exit 3 exists
// precisely so "tools are present but your keys are unproven" cannot be printed as READY. There
// are tests asserting this and they must not be weakened to make the port pass.
//
// Output text is deliberately byte-identical to the PowerShell where tests match on it
// ("owned file MISSING: <path>", "RESULT: READY", the UNVERIFIED creds line). Reformatting a
// message here silently breaks an assertion over there.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'

import { sha256File } from './hash.mjs'
import { readText } from './fsx.mjs'
import { toNative } from './paths.mjs'
import { runCredentials } from './creds.mjs'
import { powerShellEnv } from './winps.mjs'

const IS_WINDOWS = process.platform === 'win32'

export function createReporter(write = (line) => process.stdout.write(line + '\n')) {
  const counts = { blocking: 0, recommended: 0, unverified: 0 }
  function check(severity, area, message) {
    if (severity === 'BLOCKING') counts.blocking++
    if (severity === 'RECOMMENDED') counts.recommended++
    if (severity === 'UNVERIFIED') counts.unverified++
    write(`${severity.padEnd(12)} ${area.padEnd(12)} ${message}`)
  }
  return { check, counts, write }
}

function readUtf8(path) {
  return readText(path)
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

function listFiles(dir, extension) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => !extension || name.toLowerCase().endsWith(extension))
    .map((name) => join(dir, name))
    .filter((full) => { try { return statSync(full).isFile() } catch { return false } })
}

/**
 * Is the command on PATH? Matches PowerShell's Get-Command test.
 * Resolved via `where` / `command -v` rather than by spawning with shell:true -- shell:true
 * concatenates arguments unescaped (Node DEP0190) and would also swallow a .cmd shim's exit code.
 */
function commandExists(command) {
  const probe = IS_WINDOWS
    ? spawnSync('where', [command], { stdio: 'ignore' })
    : spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' })
  return probe.status === 0
}

/** Does the command actually RUN? Presence is not function -- this is the git check. */
function commandRuns(command, arg) {
  const probe = spawnSync(command, [arg], { stdio: 'ignore' })
  return probe.status === 0
}

/** Newest semver-shaped release dir in the plugin cache. SHA-named dirs are transient, never releases. */
function newestPluginRelease() {
  const home = process.env.USERPROFILE || process.env.HOME
  if (!home) return null
  const cacheRoot = join(home, '.claude', 'plugins', 'cache', 'counsel-os', 'counsel')
  if (!existsSync(cacheRoot)) return null
  const versions = readdirSync(cacheRoot)
    .filter((name) => /^\d+(\.\d+)+$/.test(name))
    .filter((name) => { try { return statSync(join(cacheRoot, name)).isDirectory() } catch { return false } })
    .sort(compareVersions)
  if (!versions.length) return { cacheRoot, release: null }
  return { cacheRoot, release: versions[versions.length - 1] }
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

// --- individual check groups ------------------------------------------------

function checkCoreIntegrity(ctx) {
  const { check, projectDir } = ctx
  const agentsMd = join(projectDir, 'AGENTS.md')
  const claudeMd = join(projectDir, 'CLAUDE.md')
  let constitution = null

  if (existsSync(agentsMd)) {
    constitution = agentsMd
    check('INFO', 'core', 'Constitution present (AGENTS.md)')
    const raw = readUtf8(agentsMd)
    const bytes = utf8Bytes(raw)
    if (bytes > 32768) check('RECOMMENDED', 'core', `AGENTS.md is ${bytes} bytes -- Codex truncates beyond 32 KiB; trim content`)
    else check('INFO', 'core', `AGENTS.md size OK (${bytes} bytes / 32 KiB budget)`)
    const hasBegin = /<!-- counsel:rules v[^\r\n]*begin/.test(raw)
    const hasEnd = /<!-- counsel:rules end -->/.test(raw)
    if (hasBegin && hasEnd) check('INFO', 'core', 'counsel:rules sentinel block intact')
    else if (hasBegin || hasEnd) check('BLOCKING', 'core', 'counsel:rules sentinel block DAMAGED (one marker missing) - re-run install-plan/apply')
    else check('RECOMMENDED', 'core', 'no counsel:rules sentinel block in AGENTS.md - always-on rules are not embedded')
    if (existsSync(claudeMd)) {
      const first = readUtf8(claudeMd).split(/\r?\n/, 1)[0] ?? ''
      if (/^@AGENTS\.md\s*$/.test(first)) check('INFO', 'core', 'CLAUDE.md shim imports AGENTS.md')
      else check('RECOMMENDED', 'core', 'CLAUDE.md exists but does not start with @AGENTS.md - Claude Code may not load the constitution (or content is duplicated)')
    }
  } else if (existsSync(claudeMd)) {
    constitution = claudeMd
    check('INFO', 'core', 'Constitution present (legacy CLAUDE.md; pre-0.1.5)')
    check('RECOMMENDED', 'core', 'no AGENTS.md - re-run install to migrate to the harness-neutral constitution')
  } else {
    check('BLOCKING', 'core', 'constitution missing (no AGENTS.md, no CLAUDE.md) - run /counsel:onboard')
  }

  if (!constitution) return
  const text = readUtf8(constitution)
  for (const line of text.split(/\r?\n/)) {
    const m = /^@(.+)$/.exec(line)
    if (!m) continue
    const imported = m[1]
    if (existsSync(join(projectDir, toNative(imported)))) check('INFO', 'core', `rule resolves: ${imported}`)
    else check('BLOCKING', 'core', `always-on rule MISSING: ${imported}`)
  }
  if (text.includes('{{')) check('RECOMMENDED', 'core', 'unfilled {{placeholders}} remain in constitution')

  let ruleChars = 0
  for (const rd of [join('.claude', 'rules'), join('.counsel', 'rules')]) {
    for (const file of listFiles(join(projectDir, rd), '.md')) ruleChars += readUtf8(file).length
  }
  const estimate = Math.round((text.length + ruleChars) / 4)
  check('INFO', 'cost', `boot weight estimate ~${estimate} tokens (constitution + rules; chars/4)`)
}

function checkRuleReachability(ctx) {
  const { check, projectDir } = ctx
  const scopedDir = join(projectDir, '.claude', 'rules', 'scoped')
  for (const file of listFiles(scopedDir, '.md')) {
    const lines = readUtf8(file).split(/\r?\n/)
    const hit = lines.map((l) => /^\s*paths?:\s*(.+)$/.exec(l)).find(Boolean)
    if (!hit) continue
    const glob = hit[1].trim().replace(/^["']|["']$/g, '')
    const probe = glob.replace(/\/\*\*\/\*.*$/, '').replace(/\/\*\*.*$/, '').replace(/\*.*$/, '')
    if (probe && !existsSync(join(projectDir, toNative(probe)))) {
      check('RECOMMENDED', 'rules', `scoped rule '${basename(file)}' targets '${glob}' but '${probe}' does not exist - it will never fire`)
    } else {
      check('INFO', 'rules', `scoped rule reachable: ${basename(file)}`)
    }
  }
}

function readSettings(projectDir) {
  const path = join(projectDir, '.claude', 'settings.json')
  if (!existsSync(path)) return { path, exists: false, parsed: null, error: null }
  try {
    return { path, exists: true, parsed: JSON.parse(readUtf8(path)), error: null }
  } catch (err) {
    return { path, exists: true, parsed: null, error: err.message }
  }
}

function checkPermissions(ctx, settings) {
  const { check } = ctx
  if (!settings.exists) { check('INFO', 'perms', 'no project settings.json (defaults apply)'); return }
  if (settings.error) { check('BLOCKING', 'perms', `settings.json does not parse: ${settings.error}`); return }
  const allows = [].concat(settings.parsed?.permissions?.allow ?? [])
  const denies = [].concat(settings.parsed?.permissions?.deny ?? [])
  const wild = allows.filter((a) => typeof a === 'string' && a.includes('*'))
  if (wild.length > 0) {
    check('RECOMMENDED', 'perms', `${wild.length} wildcard allow(s) - remember: a positional deny can never constrain a wildcard allow; prefer literal-safe forms`)
  }
  if (!denies.includes('Bash(git push *)') && !denies.includes('Bash(git push*)')) {
    check('RECOMMENDED', 'perms', 'git push is not deny-listed (prompt-gated only)')
  }
  check('INFO', 'perms', `settings.json parses (${allows.length} allow / ${denies.length} deny)`)
}

function checkManifest(ctx) {
  const { check, projectDir } = ctx
  const manifestPath = join(projectDir, '.counsel', 'manifest.json')
  if (!existsSync(manifestPath)) { check('INFO', 'install', 'no ownership manifest (not yet onboarded via installer)'); return }

  let mf
  try {
    mf = JSON.parse(readUtf8(manifestPath))
  } catch (err) {
    check('BLOCKING', 'install', `manifest does not parse: ${err.message}`)
    return
  }
  const files = [].concat(mf.files ?? []).filter(Boolean)
  check('INFO', 'install', `manifest parses (runtime ${mf.runtime_version}, control-plane schema ${mf.control_plane_schema}, ${files.length} files)`)

  let missing = 0, modified = 0
  for (const f of files) {
    const p = join(projectDir, toNative(f.path))
    if (!existsSync(p)) {
      if (f.owned) { check('BLOCKING', 'install', `owned file MISSING: ${f.path} (scripts/install/repair.ps1 restores it)`); missing++ }
    } else if (f.owned) {
      if (sha256File(p) !== f.sha256) {
        check('RECOMMENDED', 'install', `owned file locally modified: ${f.path} (kept; repair -IncludeModified restores)`)
        modified++
      }
    }
  }
  if (missing === 0 && modified === 0) check('INFO', 'install', 'ownership integrity: all owned files present and unmodified')

  const cache = newestPluginRelease()
  if (!cache) { check('INFO', 'install', 'no counsel plugin cache (scaffold-source install is valid; version skew unchecked)'); return }
  const newest = cache.release
  if (!newest) return
  if (newest !== String(mf.runtime_version)) {
    check('RECOMMENDED', 'install', `RUNTIME VERSION SKEW: installed plugin ${newest} vs project files from ${mf.runtime_version} - re-run plan+apply (update flow) to reconcile`)
  } else {
    check('INFO', 'install', `runtime version matches installed plugin (${newest})`)
  }
  const srcSchema = join(cache.cacheRoot, newest, 'scaffold', 'SCHEMA-VERSION')
  if (existsSync(srcSchema)) {
    const cps = readUtf8(srcSchema).trim()
    if (String(mf.control_plane_schema) !== cps) {
      check('RECOMMENDED', 'install', `CONTROL-PLANE SCHEMA SKEW: project ${mf.control_plane_schema} vs plugin ${cps} - re-plan to migrate templates`)
    } else {
      check('INFO', 'install', `control-plane schema matches (${cps})`)
    }
  }
}

function checkAgentModels(ctx) {
  const { check, projectDir, osDir } = ctx
  const agentsDir = join(projectDir, '.claude', 'agents')
  if (!existsSync(agentsDir)) return
  const allowed = new Set(['inherit'])
  const mapPath = join(osDir, 'registry', 'model-map.json')
  if (existsSync(mapPath)) {
    try {
      const map = JSON.parse(readUtf8(mapPath))
      for (const value of Object.values(map.classes ?? {})) allowed.add(value)
      if (map.fallback) allowed.add(map.fallback)
    } catch { /* an unreadable map means we cannot judge; silence matches the PowerShell */ }
  }
  let count = 0
  for (const file of listFiles(agentsDir, '.md')) {
    count++
    const raw = readUtf8(file)
    if (raw.includes('{{MODEL_')) check('BLOCKING', 'agents', `unresolved model placeholder in ${basename(file)}`)
    const hit = raw.split(/\r?\n/).map((l) => /^model:\s*(.+)$/.exec(l)).find(Boolean)
    if (hit) {
      const value = hit[1].trim().replace(/^["']|["']$/g, '')
      if (!allowed.has(value)) {
        check('RECOMMENDED', 'agents', `unsupported model value '${value}' in ${basename(file)} - allowed: ${[...allowed].join(', ')}`)
      }
    }
  }
  check('INFO', 'agents', `agent model values checked (${count} agent(s))`)
}

function checkHooks(ctx, settings) {
  const { check } = ctx
  if (!settings.exists || settings.error) { check('INFO', 'hooks', 'no hooks configured (continuity hook pack default OFF)'); return }
  const hooks = settings.parsed?.hooks
  if (!hooks) { check('INFO', 'hooks', 'no hooks configured (continuity hook pack default OFF)'); return }
  const hasBash = commandExists('bash')
  const commands = []
  for (const group of Object.values(hooks)) {
    for (const entry of [].concat(group ?? [])) {
      for (const hook of [].concat(entry?.hooks ?? [])) {
        if (hook?.command) commands.push(hook.command)
      }
    }
  }
  const nonPs = commands.filter((c) => !/powershell(\.exe)?/.test(c))
  if (!hasBash && nonPs.length > 0) {
    check('RECOMMENDED', 'hooks', `${nonPs.length} hook(s) without explicit powershell.exe invocation and no bash on PATH - they may silently not run on Windows`)
  } else {
    check('INFO', 'hooks', `hooks configured: ${commands.length} command(s), shell-compatible`)
  }
}

function checkSession(ctx) {
  const { check, projectDir, scriptsDir, write } = ctx
  const sessionDir = join(projectDir, '.counsel', 'session')
  if (!existsSync(sessionDir)) {
    check('RECOMMENDED', 'session', 'no .counsel/session - continuity not initialized (run /counsel:onboard or /counsel:checkpoint)')
    return
  }
  // Prefer the POSIX twin off Windows; both ship and both carry the same exit contract.
  const ps1 = join(scriptsDir, 'session', 'session-doctor.ps1')
  const sh = join(scriptsDir, 'session', 'session-doctor.sh')
  let result = null
  if (IS_WINDOWS && existsSync(ps1)) {
    // powerShellEnv() drops an inherited PSModulePath -- without it, a 5.1 child spawned from a
    // pwsh host loses Microsoft.PowerShell.Utility and session-doctor's ConvertFrom-Json vanishes.
    result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1,
      '-Workspace', projectDir, '-SessionDir', sessionDir], { encoding: 'utf8', env: powerShellEnv() })
  } else if (existsSync(sh)) {
    result = spawnSync('sh', [sh, projectDir, sessionDir], { encoding: 'utf8' })
  }
  if (result && typeof result.status === 'number') {
    for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
      if (line) write(`             session      ${line}`)
    }
    if (result.status === 1) check('BLOCKING', 'session', 'session doctor reports FAIL (above)')
    else if (result.status === 2) check('RECOMMENDED', 'session', 'session doctor reports warnings (above)')
  }

  // Semantic coherence (D-T2-023): recorded git facts vs live git. Mechanical completeness is
  // session-doctor's job; this catches a STATE.json that is complete and stale.
  const statePath = join(sessionDir, 'STATE.json')
  if (!existsSync(statePath)) return
  try {
    const state = JSON.parse(readUtf8(statePath))
    if (!state.git) return
    const leaf = basename(projectDir)
    for (const [name, record] of Object.entries(state.git)) {
      if (name !== leaf || !record?.head) continue
      const live = spawnSync('git', ['-C', projectDir, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })
      const head = String(live.stdout ?? '').trim()
      if (head && head !== record.head) {
        check('RECOMMENDED', 'session',
          `SEMANTIC DRIFT (D-T2-023): STATE.json records ${name} @ ${record.head.slice(0, Math.min(7, record.head.length))} but live is ${head.slice(0, 7)} - reconcile openly, never silently`)
      }
    }
  } catch { /* matches the PowerShell's silent catch: a malformed STATE is session-doctor's finding */ }
}

function checkWorkPlane(ctx) {
  const { check, projectDir } = ctx
  const wq = join(projectDir, '.counsel', 'work', 'WORKING-QUEUE.yaml')
  if (!existsSync(wq)) { check('INFO', 'work', 'no work ledger yet (optional until first planned work)'); return }
  const ready = readUtf8(wq).split(/\r?\n/).filter((l) => /^\s*-\s*\{?\s*id:/.test(l)).length
  if (ready > 10) check('RECOMMENDED', 'work', `working queue holds ${ready} entries - horizon should stay bounded (~7); triage`)
  else check('INFO', 'work', `working queue bounded (${ready} entries)`)
}

function checkDependencies(ctx) {
  const { check } = ctx
  if (commandRuns('git', '--version')) check('INFO', 'deps', 'git present (core-required)')
  else check('BLOCKING', 'deps', 'git MISSING (core-required) - install from https://git-scm.com')
  // This answers "is it installed" only. Whether the tool can AUTHENTICATE is the credential
  // family below -- presence has never implied a working credential.
  const optional = [
    ['gh', 'GitHub CLI', 'github-work-sync capability'],
    ['node', 'Node.js', 'Node projects'],
    ['python', 'Python', 'Python projects'],
    ['docker', 'Docker', 'container workflows'],
  ]
  for (const [cmd, label, why] of optional) {
    if (commandExists(cmd)) check('INFO', 'deps', `${label} present`)
    else check('OPTIONAL', 'deps', `${label} not found - only needed for ${why}`)
  }
}

/**
 * Release drift (Track-3 wiring). Only the canonical maintainer tree carries
 * scripts/release/check-drift.ps1 -- the release directory excludes itself from the public
 * build -- so that file's presence IS the activation signal, and every public install skips
 * this family without a line of output. The check clones the published mirror, i.e. it leaves
 * the machine, so like every network probe it is opt-in behind --probe; a default run says
 * UNCHECKED rather than pretending to know. Drift is never BLOCKING: this tree's readiness
 * does not depend on the mirror, and the remedy is always the same -- fix canonical, commit,
 * republish. Never hand-patch the public repo; publishing itself stays a human decision.
 */
function checkReleaseDrift(ctx) {
  const { check, projectDir, probe } = ctx
  const script = join(projectDir, 'scripts', 'release', 'check-drift.ps1')
  if (!existsSync(script)) return
  if (!probe) {
    check('INFO', 'release', 'release tooling present -- public-mirror drift UNCHECKED (the check leaves the machine); re-run with --probe')
    return
  }
  if (!IS_WINDOWS) {
    check('RECOMMENDED', 'release', 'check-drift.ps1 is PowerShell-only -- public-mirror drift cannot be verified on this platform')
    return
  }
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
    { encoding: 'utf8', timeout: 300000 })
  if (r.status === 0) {
    check('INFO', 'release', 'public mirror in sync with what canonical HEAD generates (check-drift exit 0)')
  } else if (r.status === 1) {
    check('RECOMMENDED', 'release', 'PUBLIC MIRROR DRIFT -- stale or edited in place; fix canonical, commit, republish via scripts/release/publish.ps1 (never hand-patch public; pushing needs an explicit human go)')
  } else {
    check('RECOMMENDED', 'release', `public-mirror drift UNDETERMINED (check-drift exited ${r.status === null ? 'on timeout/signal' : r.status}) -- run scripts/release/check-drift.ps1 by hand and read its output`)
  }
}

/**
 * Credential liveness. Presence is not readiness: a tool on PATH whose credential is expired,
 * revoked, or never configured fails at the moment of use, not at the moment of diagnosis.
 *
 * The prober itself is still PowerShell (MAC-7 ports it). Off Windows we therefore CANNOT prove
 * liveness -- and the honest answer to that is UNVERIFIED, which withholds READY and exits 3.
 * Reporting READY here because the prober happens to be unavailable would be precisely the
 * fabricated green this engine exists to refuse.
 */
async function checkCredentials(ctx) {
  const { check, projectDir, osDir, write, probe, allowRegistryCommands } = ctx
  // Since MAC-7 the prober is Node too, so this runs in-process on every platform and no longer
  // degrades to UNVERIFIED merely because PowerShell is absent.
  const lines = []
  const status = await runCredentials(
    { projectDir, osDir, probe, allowRegistryCommands },
    (line) => lines.push(line),
  )
  let live = 0, unknown = 0
  for (const line of lines) {
    if (!line) continue
    if (/^CRED SUMMARY/.test(line)) continue
    const m = /^CRED (LIVE|DEAD|UNKNOWN|SKIP) (\S+) :: (.*)$/.exec(line)
    if (!m) { write(`             creds        ${line}`); continue }
    const [, status, who, why] = m
    if (status === 'LIVE') { live++; check('INFO', 'creds', `${who} LIVE -- ${why}`) }
    else if (status === 'DEAD') { check('BLOCKING', 'creds', `${who} -- ${why}`) }
    else if (status === 'UNKNOWN') { unknown++; check('UNVERIFIED', 'creds', `${who} -- ${why}`) }
    else check('INFO', 'creds', `${who} not applicable -- ${why}`)
  }
  if (unknown > 0 && !probe) {
    check('UNVERIFIED', 'creds', `${unknown} credential(s) unproven -- re-run: /counsel:doctor --probe (read-only, free probes only)`)
  }
  if (status === 0 && live > 0) {
    check('INFO', 'creds', 'all credentials required by installed capabilities are LIVE')
  }
}

/**
 * Run every mechanical check and return the exit code.
 * READY means: nothing blocking, nothing merely recommended, AND every credential an installed
 * capability depends on was actually proven to work.
 */
export async function runDoctor(options = {}) {
  const projectDir = options.projectDir ?? process.cwd()
  const scriptsDir = options.scriptsDir
  const osDir = options.osDir ?? join(scriptsDir, '..')
  const reporter = createReporter(options.write)
  const ctx = {
    check: reporter.check,
    write: reporter.write,
    projectDir,
    osDir,
    scriptsDir,
    probe: !!options.probe,
    allowRegistryCommands: !!options.allowRegistryCommands,
  }

  checkCoreIntegrity(ctx)
  checkRuleReachability(ctx)
  const settings = readSettings(projectDir)
  checkPermissions(ctx, settings)
  checkManifest(ctx)
  checkAgentModels(ctx)
  checkHooks(ctx, settings)
  checkSession(ctx)
  checkWorkPlane(ctx)
  checkDependencies(ctx)
  checkReleaseDrift(ctx)
  await checkCredentials(ctx)

  const { blocking, recommended, unverified } = reporter.counts
  reporter.write('')
  if (blocking > 0) {
    reporter.write(`RESULT: ${blocking} BLOCKING ISSUE(S), ${recommended} recommendation(s), ${unverified} unverified`)
    return 1
  }
  if (unverified > 0) {
    reporter.write(`RESULT: NOT READY -- ${unverified} CREDENTIAL CHECK(S) UNVERIFIED, ${recommended} recommendation(s)`)
    reporter.write('        Tooling is present. Liveness of the credentials above is UNPROVEN -- that is not READY.')
    return 3
  }
  if (recommended > 0) {
    reporter.write(`RESULT: READY WITH ${recommended} RECOMMENDATION(S)`)
    return 2
  }
  reporter.write('RESULT: READY (tooling present and credentials proven live)')
  return 0
}
