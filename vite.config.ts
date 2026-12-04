import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import { archiveOutputGuard } from '@runeditrun/rer/archive-output'
import { seedIcons } from '@runeditrun/rer/seed-icons'
import { demoSockets } from './src/modules/demo/vite.mjs'
import { heifVitePlugin } from './scripts/heif-worker.mjs'

// Only `vite dev` loads the local-only entry and the checkout's dev key; a build
// keeps src/server.ts and never sees either (rer build checks its output).
const local = (name: string) => process.env[name] ? { [name]: process.env[name] } : {}
const serve = { main: './src/server.dev.ts', vars: { ...local('RER_DEV_ORIGIN'), ...local('RER_DEV_KEY'), ...local('RER_DEV_IDENTITY'), ...local('RER_MODELS_SERVICE'), ...local('RER_MODELS_KEY'), ...local('RER_DEMO'), ...local('RER_DEMO_EXPIRES') } }

// `vite dev` serves only the folders the app is built from (and what they
// import, plus the public run site declaration its identity reads), never the rest of the checkout: not rer's private folders (the dev
// key, installer state), export archives, settings, local data or the private
// company roster bundled into the server entry.
const server = { fs: { allow: ['src', 'public', 'node_modules', 'deploy-site.json'], deny: ['**/.rer/**', '**/.seed/**', '**/exports/**', '**/*.rer', '**/src/first-run.json'] } }

// Load company setup data only in the Worker. The browser cannot read the
// virtual module or the underlying file in either development or production.
function companySetupSource(): Plugin {
  const module = 'virtual:coaster-company-setup'
  const resolved = '\0' + module
  const source = fileURLToPath(new URL('./src/first-run.json', import.meta.url))
  const importerPath = fileURLToPath(new URL('./src/server.ts', import.meta.url))
  return {
    name: 'coaster-company-setup',
    applyToEnvironment: environment => environment.name === 'ssr',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === module && importer === importerPath) return resolved
    },
    async load(id) {
      if (id !== resolved) return
      this.addWatchFile(source)
      return `export default ${JSON.stringify(JSON.parse(await readFile(source, 'utf8')))}`
    },
  }
}

export default defineConfig(({ command, isPreview }) => ({ server, plugins: [companySetupSource(), heifVitePlugin(), seedIcons(), demoSockets(), cloudflare({ inspectorPort: false, viteEnvironment: { name: 'ssr' }, persistState: { path: process.env.RER_STATE_DIR ?? '.wrangler/state' }, ...(command === 'serve' && !isPreview ? { config: serve } : process.env.RER_DEV_ORIGIN ? { config: { vars: local('RER_DEV_ORIGIN') } } : {}) }), tanstackStart(), react(), archiveOutputGuard()] }))
