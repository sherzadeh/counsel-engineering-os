#!/usr/bin/env node
// Counsel Engineering OS - cross-platform entry point (MAC-1).
//
// Provenance: ORIGINAL (Apache-2.0). Programme MAC, Option B: one Node implementation for every
// platform instead of two that silently diverge.
//
// THREE PROPERTIES THIS FILE MUST KEEP. Later tickets build on all of them.
//
//   1. ZERO RUNTIME DEPENDENCIES. Only `node:` built-ins, ever. An installer that needs
//      `npm install` before it can install is a worse first run than the PowerShell one it
//      replaces. There is no build step and no lockfile to go stale.
//   2. PATHS RESOLVE FROM THIS FILE, NEVER FROM process.cwd(). The caller's working directory is
//      not ours to assume - Claude Code invokes skills from the user's project, not from here.
//   3. NO FABRICATED ANSWERS. If a fact cannot be read, say so on stderr and exit non-zero.
//      An honest failure beats a plausible-looking default; the doctor tests assert this.
//
// Path handling note (load-bearing, and the reason fileURLToPath is used rather than
// `new URL(...).pathname`): on Windows the latter yields "/C:/Users/..." and on any platform it
// leaves %20 in place of a space. Both break silently rather than loudly. fileURLToPath is the
// only correct decoder, and it is what makes a path containing spaces work.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runDoctor } from './lib/doctor.mjs'
import { runPlan } from './lib/plan.mjs'
import { applyPlan } from './lib/apply.mjs'
import { runCredentials } from './lib/creds.mjs'
import { repair, uninstall } from './lib/lifecycle.mjs'
import { checkpoint, restore, sessionDoctor } from './lib/session.mjs'
import { verifyDeploy, verifyInstrumentation } from './lib/ship.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..')

/** Read a repo-root file as trimmed UTF-8, or throw a message a human can act on. */
function readRepoFile(relativePath) {
  const full = join(REPO_ROOT, relativePath)
  try {
    return readFileSync(full, 'utf8').trim()
  } catch (err) {
    const reason = err && err.code === 'ENOENT' ? 'file not found' : (err && err.message) || 'unknown error'
    throw new Error(`cannot read ${relativePath} at ${full}: ${reason}`)
  }
}

const USAGE = `counsel - Counsel Engineering OS

Usage:
  node scripts/node/counsel.mjs --version              print the installed runtime version
  node scripts/node/counsel.mjs doctor [options]       run the mechanical health checks
  node scripts/node/counsel.mjs plan   [options]       write a PLAN.json (never touches the target)
  node scripts/node/counsel.mjs apply  -PlanPath <p>   apply a consented plan
  node scripts/node/counsel.mjs repair    -Target <dir> [-IncludeModified]
  node scripts/node/counsel.mjs uninstall -Target <dir>
  node scripts/node/counsel.mjs creds     [-ProjectDir <dir>] [--probe]
  node scripts/node/counsel.mjs checkpoint      [-Workspace <dir>] [-SessionDir <dir>] [-Label <l>]
  node scripts/node/counsel.mjs restore         [-Workspace <dir>] [-SessionDir <dir>]
  node scripts/node/counsel.mjs session-doctor  [-Workspace <dir>] [-SessionDir <dir>]
  node scripts/node/counsel.mjs verify-deploy   -Url <url> [-Sentinel <text>]
  node scripts/node/counsel.mjs verify-instrumentation -ProjectKey <phc_...>
  node scripts/node/counsel.mjs --help                 show this message

plan options: -Target <dir> (required) -Layers core,builder -Source <dir> -StageDir <dir>
              -ClaudeMdContentPath <file> -Mode <m> -InstallSettingsBaseline yes|no
              -Harness claude|cursor|codex

doctor options (PowerShell-style names are accepted so the existing test harnesses can
target either implementation without rewriting their invocations):
  --project-dir <path> | -ProjectDir <path>     project to diagnose (default: cwd)
  --os-dir <path>      | -OsDir <path>          Counsel OS source root (default: repo root)
  --probe              | -Probe                 read-only credential liveness probes
  --allow-registry-commands | -AllowRegistryCommands

doctor exit codes: 0 ready | 1 blocking | 2 recommendations | 3 credentials unverified.
Exit 3 is not a failure to run -- it is the refusal to call unproven credentials READY.

Requires Node 18 or newer. No install step, no dependencies.
`

/**
 * Accept both --kebab-case and PowerShell -PascalCase flag names.
 * The point is that one test harness can drive either implementation; a flag dialect is not
 * worth forking a test suite over.
 */
const SWITCHES = new Set(['probe', 'allowregistrycommands', 'nocache', 'includemodified'])

function normaliseFlag(token) {
  return token.replace(/^--?/, '').replace(/-/g, '').toLowerCase()
}

function parseFlags(args, known) {
  const flags = {}
  const byNormalised = new Map(Object.keys(known).map((k) => [k.toLowerCase(), known[k]]))
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token.startsWith('-')) continue
    const name = normaliseFlag(token)
    const key = byNormalised.get(name)
    if (!key) throw new Error(`unknown option '${token}'`)
    if (SWITCHES.has(name)) { flags[key] = true; continue }
    const value = args[++i]
    if (value === undefined) throw new Error(`${token} needs a value`)
    flags[key] = value
  }
  return flags
}

const DOCTOR_FLAGS = { projectdir: 'projectDir', osdir: 'osDir', probe: 'probe', allowregistrycommands: 'allowRegistryCommands' }
const PLAN_FLAGS = {
  target: 'target', layers: 'layers', source: 'source', stagedir: 'stageDir',
  claudemdcontentpath: 'claudeMdContentPath', mode: 'mode',
  installsettingsbaseline: 'installSettingsBaseline', harness: 'harness',
}
const APPLY_FLAGS = { planpath: 'planPath' }
const SESSION_FLAGS = {
  workspace: 'workspace', sessiondir: 'sessionDir', label: 'label',
  maxcheckpointagehours: 'maxCheckpointAgeHours',
}
const DEPLOY_FLAGS = {
  url: 'url', sentinel: 'sentinel', timeoutsec: 'timeoutSec', retries: 'retries', retrydelaysec: 'retryDelaySec',
}
const INSTRUMENT_FLAGS = {
  posthoghost: 'posthogHost', host: 'posthogHost', projectkey: 'projectKey', personalapikey: 'personalApiKey',
  queryhost: 'queryHost', projectid: 'projectId', pollattempts: 'pollAttempts', polldelaysec: 'pollDelaySec',
}
const REPAIR_FLAGS = { target: 'target', source: 'source', includemodified: 'includeModified' }
const UNINSTALL_FLAGS = { target: 'target' }
const CREDS_FLAGS = {
  projectdir: 'projectDir', osdir: 'osDir', probe: 'probe',
  allowregistrycommands: 'allowRegistryCommands', cachettlhours: 'cacheTtlHours', nocache: 'noCache',
}

async function main(argv) {
  const args = argv.slice(2)
  const command = args[0] ?? '--help'

  switch (command) {
    case '--version':
    case '-v':
      process.stdout.write(readRepoFile('VERSION') + '\n')
      return 0

    case 'creds': {
      const flags = parseFlags(args.slice(1), CREDS_FLAGS)
      return runCredentials({
        projectDir: flags.projectDir ?? process.cwd(),
        osDir: flags.osDir ?? REPO_ROOT,
        probe: flags.probe,
        allowRegistryCommands: flags.allowRegistryCommands,
        cacheTtlHours: flags.cacheTtlHours,
        noCache: flags.noCache,
      })
    }

    case 'doctor': {
      const flags = parseFlags(args.slice(1), DOCTOR_FLAGS)
      return runDoctor({
        projectDir: flags.projectDir ?? process.cwd(),
        osDir: flags.osDir ?? REPO_ROOT,
        scriptsDir: join(REPO_ROOT, 'scripts'),
        probe: flags.probe,
        allowRegistryCommands: flags.allowRegistryCommands,
      })
    }

    case 'plan': {
      const flags = parseFlags(args.slice(1), PLAN_FLAGS)
      if (!flags.target) throw new Error('plan needs -Target')
      return runPlan({ ...flags, source: flags.source ?? REPO_ROOT })
    }

    case 'apply': {
      const flags = parseFlags(args.slice(1), APPLY_FLAGS)
      if (!flags.planPath) throw new Error('apply needs -PlanPath')
      return applyPlan(flags.planPath)
    }

    case 'checkpoint': {
      const flags = parseFlags(args.slice(1), SESSION_FLAGS)
      return checkpoint(flags)
    }

    case 'restore': {
      const flags = parseFlags(args.slice(1), SESSION_FLAGS)
      return restore(flags)
    }

    case 'session-doctor': {
      const flags = parseFlags(args.slice(1), SESSION_FLAGS)
      return sessionDoctor(flags)
    }

    case 'verify-deploy': {
      const flags = parseFlags(args.slice(1), DEPLOY_FLAGS)
      return verifyDeploy(flags)
    }

    case 'verify-instrumentation': {
      const flags = parseFlags(args.slice(1), INSTRUMENT_FLAGS)
      return verifyInstrumentation(flags)
    }

    case 'repair': {
      const flags = parseFlags(args.slice(1), REPAIR_FLAGS)
      if (!flags.target) throw new Error('repair needs -Target')
      return repair(flags)
    }

    case 'uninstall': {
      const flags = parseFlags(args.slice(1), UNINSTALL_FLAGS)
      if (!flags.target) throw new Error('uninstall needs -Target')
      return uninstall(flags)
    }

    case '--help':
    case '-h':
      process.stdout.write(USAGE)
      return 0

    default:
      process.stderr.write(`counsel: unknown command '${command}'\n\n${USAGE}`)
      return 2
  }
}

try {
  process.exitCode = await main(process.argv)
} catch (err) {
  process.stderr.write(`counsel: ${err.message}\n`)
  process.exitCode = 1
}
