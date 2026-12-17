/**
 * Build for the standalone reader UI.
 *
 * Produces `web/` — a self-contained page the standalone server serves at `/`.
 * React is bundled here (unlike the dsh client bundle, which borrows the shell's
 * module table), because there is no shell to borrow from.
 *
 * @module dsh-reader/vite.config
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig, type Plugin } from 'vite'

const require = createRequire(import.meta.url)

/**
 * Serve `katex/dist/katex.min.css` as a plain string module.
 *
 * The reader imports it with a default import and injects the text itself
 * (`KATEX_CSS`), because the dsh client bundle has no CSS pipeline. Vite would
 * otherwise treat it as a stylesheet with no default export and fail the build.
 * Same contract as the standalone bundle config's CSS plugin.
 */
function katexCssAsString(): Plugin {
  const VIRTUAL_ID = '\0dsh-reader/katex-css'
  return {
    name: 'dsh-reader:katex-css-as-string',
    enforce: 'pre',
    resolveId(source) {
      return source === 'katex/dist/katex.min.css' ? VIRTUAL_ID : null
    },
    load(id) {
      if (id !== VIRTUAL_ID) return null
      const file = require.resolve('katex/dist/katex.min.css')
      return `export default ${JSON.stringify(readFileSync(file, 'utf8'))}`
    },
  }
}

export default defineConfig({
  root: 'src/app',
  plugins: [katexCssAsString()],
  // Relative asset URLs, so the page works no matter what path it is mounted
  // under (the server serves it at `/`, an iframe embeds that same URL).
  base: './',
  // src/app sits outside the client tsconfig program, so the automatic JSX
  // runtime is declared here rather than inferred from a tsconfig.
  esbuild: { jsx: 'automatic' },
  build: {
    outDir: '../../web',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
  },
})
