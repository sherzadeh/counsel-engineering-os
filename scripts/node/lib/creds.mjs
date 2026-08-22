// Counsel Engineering OS -- credential liveness engine, Node port (MAC-7).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/doctor-credentials.ps1.
//
// WHY THIS EXISTS (D-T2-030): tooling presence is not readiness. `gh` on PATH with an expired
// token, a PostHog key rotated last week, a Vercel login that lapsed -- every one of those passes
// a presence check and fails at the moment of use. That is silent-delayed failure, the exact class
// this OS exists to move forward. READY is withheld unless every credential required by an
// INSTALLED capability is either probed LIVE or explicitly SKIPped.
//
// THE FOUR LAWS. Each is load-bearing, each has a test, and none may be relaxed to make a port
// pass -- they are the product, not overhead:
//   1. NEVER FABRICATE LIVE. Unprobed is UNKNOWN. An unreachable network is UNKNOWN, not DEAD --
//      a probe that could not run has proven nothing about the key.
//   2. NEVER PRINT SECRET MATERIAL. Values are scrubbed from all output, error text included; a
//      short fingerprint is printed instead so two runs can be compared without exposing anything.
//   3. PROBES ARE READ-ONLY. `mutating: true` in the registry is refused, not honoured -- a probe
//      with side effects is not a diagnostic.
//   4. PROBES LEAVE THE MACHINE, so they are opt-in (--probe). A default run is offline and says so.
//
// Exit: 0 all-clear | 1 blocking (dead/missing cred for an installed capability) | 3 unverified.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { sha256Text } from './hash.mjs'
import { readText, writeAtomic } from './fsx.mjs'

const IS_WINDOWS = process.platform === 'win32'

function makeScrubber() {
  const secrets = []
  return {
    remember(value) { if (value) secrets.push(value) },
    // Only scrub strings long enough to be a real secret; scrubbing "abc" would redact prose.
    scrub(text) {
      if (!text) return text
      let out = String(text)
      for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join('***REDACTED***')
      return out
    },
  }
}

/** Stable, non-reversible 8-hex-char fingerprint. Lets two runs be compared without exposing the value. */
function fingerprint(value) {
  return sha256Text('counsel-cred-fp-v1:' + value).slice(0, 8)
}

/**
 * Line-based registry parse, matching the PowerShell exactly (PS 5.1 has no YAML parser, and the
 * two implementations must agree on what the registry SAYS before they can agree on a verdict).
 */
export function parseRegistry(text) {
  const creds = []
  let curDep = null, cur = null, inCreds = false
  const push = () => { if (cur) { creds.push(cur); cur = null } }
  for (const line of text.split(/\r?\n/)) {
    let m
    if ((m = /^- id:\s*(\S+)/.exec(line))) { push(); curDep = m[1]; inCreds = false; continue }
    if (/^ {2}credentials:\s*$/.test(line)) { inCreds = true; continue }
    if (inCreds && /^ {2}\S/.test(line)) { push(); inCreds = false; continue }
    if (!inCreds) continue
    if ((m = /^ {4}- id:\s*(\S+)/.exec(line))) {
      push()
      cur = { id: m[1], dep: curDep, env: [], via: '', scope: '', probe: 'none', probe_note: '',
              probe_url: '', probe_auth: '', probe_cmd: '', cost: 'unknown', mutating: false,
              rotate: '', required_by: [] }
      continue
    }
    if (cur && (m = /^ {6}([a-z_]+):\s*(.*)$/.exec(line))) {
      const key = m[1]
      const raw = m[2].trim()
      const listMatch = /^\[(.*)\]$/.exec(raw)
      if (listMatch) {
        cur[key] = listMatch[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
      } else if (raw === 'true' || raw === 'false') {
        cur[key] = raw === 'true'
      } else {
        cur[key] = raw.replace(/^["']|["']$/g, '')
      }
    }
  }
  push()
  return creds
}

async function httpProbe(url, auth, value, scrub) {
  const headers = {}
  let uri = url
  if (auth === 'bearer' || !auth) headers['Authorization'] = `Bearer ${value}`
  else if (auth.startsWith('header:')) headers[auth.slice(7)] = value
  else if (auth.startsWith('query:')) {
    uri += (uri.includes('?') ? '&' : '?') + auth.slice(6) + '=' + encodeURIComponent(value)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const response = await fetch(uri, { method: 'GET', headers, signal: controller.signal })
    const code = response.status
    if (code >= 200 && code < 300) return { state: 'LIVE', reason: `HTTP ${code}` }
    // A rejected credential is the ONLY thing that earns DEAD. Everything else is UNKNOWN,
    // because a 500 or a proxy error says nothing about the key.
    if (code === 401 || code === 403) return { state: 'DEAD', reason: `HTTP ${code} -- credential rejected` }
    return { state: 'UNKNOWN', reason: `probe-error: HTTP ${code} (not a credential verdict)` }
  } catch (err) {
    return { state: 'UNKNOWN', reason: `probe-error: ${scrub(err.message)} (a network fault is not a credential verdict)` }
  } finally {
    clearTimeout(timer)
  }
}

function onPath(exe) {
  const probe = IS_WINDOWS
    ? spawnSync('where', [exe], { stdio: 'ignore' })
    : spawnSync('sh', ['-c', `command -v ${exe}`], { stdio: 'ignore' })
  return probe.status === 0
}

function cliProbe(exe, args) {
  if (!onPath(exe)) {
    return { state: 'UNKNOWN', reason: `tool-missing: ${exe} not on PATH (the dependency check owns this finding)` }
  }
  const result = spawnSync(exe, args, { stdio: 'ignore', shell: IS_WINDOWS })
  const code = result.status
  if (code === 0) return { state: 'LIVE', reason: `${exe} exited 0` }
  return { state: 'DEAD', reason: `${exe} exited ${code} -- not authenticated` }
}

export async function runCredentials(options = {}, write = (l) => process.stdout.write(l + '\n')) {
  const projectDir = options.projectDir ?? process.cwd()
  const osDir = options.osDir
  const probeEnabled = !!options.probe
  const allowRegistryCommands = !!options.allowRegistryCommands
  const cacheTtlHours = Number(options.cacheTtlHours ?? 12)
  const noCache = !!options.noCache
  const scrubber = makeScrubber()

  const depFile = join(osDir, 'registry', 'dependencies.yaml')
  if (!existsSync(depFile)) { write(`CRED SKIP - :: dependency registry not found at ${depFile}`); return 0 }
  const creds = parseRegistry(readText(depFile))
  if (creds.length === 0) { write('CRED SKIP - :: registry declares no credentials'); return 0 }

  // Which capabilities are actually installed? An uninstalled capability's credential is not a
  // finding -- reporting it would train the user to ignore the output.
  let installed = [], configSeen = false
  const cfg = join(projectDir, '.counsel', 'config.yaml')
  if (existsSync(cfg)) {
    configSeen = true
    const m = /^installed_layers:\s*\[(.*)\]/m.exec(readText(cfg))
    if (m) installed = m[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  }

  // Liveness cache: STATES ONLY, never secret material.
  const cachePath = join(projectDir, '.counsel', 'credential-liveness.json')
  let cache = {}
  if (!noCache && existsSync(cachePath)) {
    try { cache = JSON.parse(readText(cachePath)) } catch { cache = {} }
  }
  const cacheOut = {}

  let blocking = 0, unverified = 0, live = 0

  for (const c of creds) {
    let relevant = true
    if (c.required_by && c.required_by.length > 0) {
      relevant = configSeen ? c.required_by.some((r) => installed.includes(r)) : false
    }
    const label = `${c.dep}/${c.id}`

    if (!relevant) {
      const why = configSeen ? 'capability not installed' : 'no .counsel/config.yaml -- installed capabilities unknown'
      write(`CRED SKIP ${label} :: ${why} (needed by: ${c.required_by.join(', ')})`)
      continue
    }

    let value = null, source = null
    for (const e of c.env) {
      const v = process.env[e]
      if (v) { value = v; source = `env:${e}`; break }
    }
    if (value) scrubber.remember(value)

    const toolManaged = !!c.via
    if (!value && !toolManaged) {
      blocking++
      write(`CRED DEAD ${label} :: NOT CONFIGURED -- none of [${c.env.join(', ')}] is set, but ${c.required_by.join('/')} is installed. Grants: ${c.scope}. Set or rotate at: ${c.rotate}`)
      continue
    }
    if (!value) source = `tool-store (${c.via})`

    const fp = value ? fingerprint(value) : 'n/a'
    const shown = value ? `${source}, len ${value.length}, fp ${fp}` : source

    if (c.mutating === true) {
      unverified++
      write(`CRED UNKNOWN ${label} :: REFUSED -- the registry marks this probe mutating; a probe with side effects is not a diagnostic. Fix the registry entry. [${shown}]`)
      continue
    }

    if (c.probe === 'none') {
      unverified++
      const note = c.probe_note || 'the registry declares no probe and gives no reason -- registry defect'
      write(`CRED UNKNOWN ${label} :: NOT PROBEABLE -- ${note} [${shown}]`)
      continue
    }

    const ck = `${label}|${fp}`
    if (!noCache && Object.prototype.hasOwnProperty.call(cache, ck)) {
      const entry = cache[ck]
      let ageHours = Number.MAX_SAFE_INTEGER
      const probedAt = Date.parse(entry?.probedAt ?? '')
      if (!Number.isNaN(probedAt)) ageHours = (Date.now() - probedAt) / 3600000
      if (ageHours < cacheTtlHours) {
        cacheOut[ck] = entry
        const mins = Math.round(ageHours * 60)
        if (entry.state === 'LIVE') { live++; write(`CRED LIVE ${label} :: cached ${mins}m ago -- ${entry.reason} [${shown}]`); continue }
        if (entry.state === 'DEAD') { blocking++; write(`CRED DEAD ${label} :: cached ${mins}m ago -- ${entry.reason}. Grants: ${c.scope}. Rotate at: ${c.rotate}`); continue }
      }
    }

    if (!probeEnabled) {
      unverified++
      write(`CRED UNKNOWN ${label} :: NOT PROBED -- offline run, liveness unproven. Re-run with -Probe to reach ${c.dep} (read-only, cost: ${c.cost}). [${shown}]`)
      continue
    }
    if (c.cost !== 'free') {
      unverified++
      write(`CRED UNKNOWN ${label} :: NOT PROBED -- probe cost is '${c.cost}'; metered or unknown-cost probes are ask-first and never run unattended. [${shown}]`)
      continue
    }

    let res
    switch (c.probe) {
      case 'gh-auth': res = cliProbe('gh', ['auth', 'status']); break
      case 'supabase-auth': res = cliProbe('supabase', ['projects', 'list']); break
      case 'vercel-whoami': res = cliProbe('vercel', ['whoami']); break
      case 'posthog-me': res = await httpProbe('https://us.posthog.com/api/users/@me/', 'bearer', value, scrubber.scrub); break
      case 'sentry-api': res = await httpProbe('https://sentry.io/api/0/organizations/', 'bearer', value, scrubber.scrub); break
      case 'http-get-200':
        res = c.probe_url
          ? await httpProbe(c.probe_url, c.probe_auth, value, scrubber.scrub)
          : { state: 'UNKNOWN', reason: 'registry defect: probe http-get-200 without probe_url' }
        break
      case 'cmd-exit0':
        // A modified registry would otherwise become code execution, so running its command is a
        // SEPARATE consent -- not something an ordinary diagnostic run may do.
        if (!allowRegistryCommands) {
          res = { state: 'UNKNOWN', reason: 'probe cmd-exit0 needs -AllowRegistryCommands: a modified registry would become code execution, so running its command is a separate consent' }
        } else if (!c.probe_cmd) {
          res = { state: 'UNKNOWN', reason: 'registry defect: probe cmd-exit0 without probe_cmd' }
        } else {
          const parts = c.probe_cmd.split(/\s+/)
          res = cliProbe(parts[0], parts.slice(1))
        }
        break
      default:
        res = { state: 'UNKNOWN', reason: `unknown probe '${c.probe}' -- registry defect` }
    }

    const stamp = new Date().toISOString()
    if (res.state === 'LIVE' || res.state === 'DEAD') cacheOut[ck] = { state: res.state, reason: res.reason, probedAt: stamp }
    const msg = scrubber.scrub(res.reason)
    if (res.state === 'LIVE') { live++; write(`CRED LIVE ${label} :: ${msg} [${shown}]`) }
    else if (res.state === 'DEAD') { blocking++; write(`CRED DEAD ${label} :: ${msg}. Grants: ${c.scope}. Rotate at: ${c.rotate}`) }
    else { unverified++; write(`CRED UNKNOWN ${label} :: ${msg} [${shown}]`) }
  }

  if (!noCache && existsSync(join(projectDir, '.counsel'))) {
    try { writeAtomic(cachePath, JSON.stringify(cacheOut, null, 2)) } catch { /* a cache that cannot be written is not a diagnosis failure */ }
  }

  write(`CRED SUMMARY live=${live} dead-or-missing=${blocking} unverified=${unverified}`)
  if (blocking > 0) return 1
  if (unverified > 0) return 3
  return 0
}
