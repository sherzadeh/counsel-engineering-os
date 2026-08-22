// Counsel Engineering OS -- spawning Windows PowerShell from Node, safely (MAC-14).
// Provenance: ORIGINAL (Apache-2.0).
//
// THE TRAP THIS EXISTS FOR, found by the first CI run on 2026-08-21 and not by reading code:
//
//   GitHub's Windows runners use **pwsh (PowerShell 7)** as the default shell. PowerShell 7 sets
//   `PSModulePath` to ITS module directories. A child process inherits that value -- so when Node
//   then spawns **Windows PowerShell 5.1**, 5.1 starts with a PSModulePath that does not include
//   `C:\Windows\System32\WindowsPowerShell\v1.0\Modules`, module autoloading silently fails, and
//   ordinary cmdlets stop existing:
//
//     Get-FileHash : The term 'Get-FileHash' is not recognized as the name of a cmdlet...
//
//   `Get-FileHash` and `ConvertFrom-Json` both live in Microsoft.PowerShell.Utility, so this takes
//   out hashing AND JSON parsing -- the two things the installer and session-doctor depend on most.
//
// It never reproduces on a developer machine, because a normal terminal is either 5.1 (correct
// PSModulePath) or a pwsh whose children happen not to need 5.1 modules. It reproduces every time
// in CI. That asymmetry is exactly why the CI job had to exist before this could be found.
//
// The fix is to REMOVE PSModulePath from the child environment rather than to guess a value:
// with it unset, PowerShell computes its own correct default for whichever host actually starts.

/**
 * Environment for spawning Windows PowerShell from Node.
 * Drops an inherited PSModulePath so the child computes its own; everything else passes through.
 */
export function powerShellEnv(base = process.env) {
  const env = { ...base }
  delete env.PSModulePath
  delete env.PSMODULEPATH   // Windows env vars are case-insensitive; Node's object is not.
  return env
}
