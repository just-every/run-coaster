// First: under RER_DEMO the demo guard must replace fetch before any other module can keep it.
import { withDemo } from './modules/demo/index.mjs'
import { withFirstRun } from '@runeditrun/rer/modules/first-run'
import manifest from 'virtual:coaster-company-setup'
import { applyCompanyExpenses, companyExpensesReady } from './coaster/first-run'
import { seedDemo } from './demo'
import start from '@tanstack/react-start/server-entry'
import { dispatch } from './base/dispatch'
import { staticAssetResponse } from './base/static-assets'
import { agentDoorResponse } from './coaster/agent-door';
import { api } from './coaster/api'
import { lobbyResponse } from './base/lobby'
import { setupStateResponse } from './base/setup-state'
import { authResponse, operatorAuth, runtimeBindings, type Bindings } from './auth.server'
import { identity } from './identity'
import { runHourly } from './coaster/hourly'
import { receiveEmail } from './coaster/receipts/mail-intake'

// Start documents keep their own cache policy and add no-transform, so no proxy
// rewrites the HTML React hydrates (Cloudflare's email address obfuscation
// honours it; src/base/hydration/README.md).
function noTransform(response: Response): Response {
  const headers = new Headers(response.headers), policy = headers.get('cache-control')
  headers.set('cache-control', policy ? `${policy}, no-transform` : 'no-transform')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

const companyExpenseContent = manifest.content

const worker = {
  async email(message, env) { await receiveEmail(message, env) },
  async fetch(request, env, execution) {
    const door = await agentDoorResponse(request, env)
    if (door) return door
    const asset = await staticAssetResponse(request, env)
    if (asset) return asset
    const workspaceReady = companyExpenseContent && env.RER_DEMO !== '1'
      ? () => companyExpensesReady(env.DB)
      : undefined
    const auth = await authResponse(request, env, workspaceReady, promise => execution.waitUntil(promise))
    if (auth) return auth
    // The installed variant: the Lobby at / and the public claim state it reads.
    // Local dev serves the saved origin's data at its own port (RER_DEV_ORIGIN).
    const bindings = runtimeBindings(env)
    const state = await setupStateResponse(request, bindings)
    if (state) return state
    const lobby = await lobbyResponse(request, bindings, identity, undefined, req => operatorAuth(bindings).getSession(req),
      workspaceReady ? {
        ready: workspaceReady,
        line: 'Staff can sign in with their work email to submit receipts and track reimbursements.',
      } : undefined)
    if (lobby) return lobby
    return dispatch(request, () => api.fetch(request, env, execution), async () => noTransform(await start.fetch(request)))
  },
  // The hourly Cron Trigger (src/coaster/hourly.ts).
  async scheduled(controller, env) {
    await runHourly(env, new Date(controller.scheduledTime))
  },
} satisfies ExportedHandler<Bindings>

// Demo mode only under RER_DEMO=1 (`rer demo`, a hosted demo); otherwise the worker is unchanged.
export default withDemo(withFirstRun<Bindings, typeof worker>(worker, {
  content: companyExpenseContent,
  apply: applyCompanyExpenses,
}), { seed: seedDemo })
