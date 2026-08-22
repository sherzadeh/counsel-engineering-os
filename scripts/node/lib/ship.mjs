// Counsel Engineering OS -- ship-loop verification gates, Node port (MAC-9).
// Provenance: ORIGINAL (Apache-2.0). Behavioural port of scripts/ship/{verify-deploy,
// verify-instrumentation}.ps1 (and their .sh twins).
//
// THE EXIT CODE IS THE EVIDENCE. Neither of these is a convenience wrapper: they exist so that
// "the deploy worked" and "instrumentation is live" are claims backed by a run rather than by a
// model's confidence. Never let a success be reported without one of these (or an equivalent)
// exiting 0.
//
// Both are read-only over the network and write nothing to disk. verify-instrumentation does send
// one canary EVENT, which is the only way to prove a capture pipeline end to end -- that is a
// deliberate, documented exception, not a mutation of user state.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function getWithTimeout(url, timeoutSec, init = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export async function verifyDeploy(options, write = (l) => process.stdout.write(l + '\n')) {
  const url = options.url
  const sentinel = options.sentinel ?? ''
  const timeoutSec = Number(options.timeoutSec ?? 30)
  const retries = Number(options.retries ?? 3)
  const retryDelaySec = Number(options.retryDelaySec ?? 5)
  if (!url) { process.stderr.write('verify-deploy needs -Url\n'); return 1 }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await getWithTimeout(url, timeoutSec)
      if (response.status === 200) {
        const body = sentinel ? await response.text() : ''
        if (!sentinel || body.includes(sentinel)) {
          write(`VERIFY-DEPLOY OK: ${url} -> 200${sentinel ? ', sentinel found' : ''}`)
          return 0
        }
        write(`attempt ${attempt}: 200 but sentinel '${sentinel}' NOT in response`)
      } else {
        write(`attempt ${attempt}: HTTP ${response.status}`)
      }
    } catch (err) {
      write(`attempt ${attempt}: ${err.message}`)
    }
    if (attempt < retries) await sleep(retryDelaySec * 1000)
  }
  write(`VERIFY-DEPLOY FAIL: ${url} (after ${retries} attempts)`)
  return 1
}

export async function verifyInstrumentation(options, write = (l) => process.stdout.write(l + '\n')) {
  const posthogHost = options.posthogHost ?? 'https://us.i.posthog.com'
  const projectKey = options.projectKey
  const personalApiKey = options.personalApiKey ?? ''
  const queryHost = options.queryHost ?? 'https://us.posthog.com'
  const projectId = options.projectId ?? ''
  const pollAttempts = Number(options.pollAttempts ?? 10)
  const pollDelaySec = Number(options.pollDelaySec ?? 15)
  if (!projectKey) { process.stderr.write('verify-instrumentation needs -ProjectKey\n'); return 1 }

  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const canaryId = `counsel-canary-${stamp}-${Math.floor(Math.random() * 99999)}`
  const payload = JSON.stringify({
    api_key: projectKey,
    event: 'counsel_instrumentation_canary',
    distinct_id: canaryId,
    properties: { source: 'verify-instrumentation' },
  })

  try {
    const response = await getWithTimeout(posthogHost.replace(/\/+$/, '') + '/i/v0/e/', 30, {
      method: 'POST', body: payload, headers: { 'Content-Type': 'application/json' },
    })
    if (response.status !== 200) { write(`VERIFY-INSTRUMENTATION FAIL: capture endpoint HTTP ${response.status}`); return 1 }
    write(`canary accepted by capture endpoint (${canaryId})`)
  } catch (err) {
    write(`VERIFY-INSTRUMENTATION FAIL: capture send error: ${err.message}`)
    return 1
  }

  // Accepted is not queryable. Without read credentials we can only prove the first half, and we
  // say so rather than implying the whole pipeline was verified.
  if (!personalApiKey || !projectId) {
    write('VERIFY-INSTRUMENTATION OK (capture-accepted only; pass -PersonalApiKey and -ProjectId to verify queryability)')
    return 0
  }

  const queryBody = JSON.stringify({
    query: {
      kind: 'HogQLQuery',
      query: `select count() from events where event = 'counsel_instrumentation_canary' and distinct_id = '${canaryId}'`,
    },
  })
  for (let i = 1; i <= pollAttempts; i++) {
    await sleep(pollDelaySec * 1000)
    try {
      const response = await getWithTimeout(`${queryHost.replace(/\/+$/, '')}/api/projects/${projectId}/query/`, 30, {
        method: 'POST', body: queryBody,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${personalApiKey}` },
      })
      const q = await response.json()
      const count = q?.results?.[0]?.[0]
      if (count >= 1) { write(`VERIFY-INSTRUMENTATION OK: canary queryable after ${i * pollDelaySec}s`); return 0 }
      write(`poll ${i}: not yet queryable`)
    } catch (err) {
      write(`poll ${i}: query error: ${err.message}`)
    }
  }
  write(`VERIFY-INSTRUMENTATION FAIL: canary never became queryable (accepted but not visible after ${pollAttempts * pollDelaySec}s)`)
  return 1
}
