/**
 * Standalone deterministic build for the dsh-reader plugin.
 *
 * The repo's original `tsdown.config.ts` imports a shared client-bundle preset
 * from `../../shared/tsdown.client.ts`, which only exists inside the upstream
 * dsh-web-ui monorepo — not in this standalone checkout. This config rebuilds
 * the two artefacts the running GUI actually consumes, using the exact bundle
 * contract the DSH web boot protocol expects:
 *
 * - lib/index.js  — host half, plain ESM (node + pdf-lib + dsh-llm external).
 * - lib/client.js — browser half, the `window.__ModuleLoader__.load({id,
 *   factory: (require) => …})` closure the client module system materializes;
 *   react / react-dom are require()d from the shell's module table, everything
 *   else (markdown-it, katex, pdfjs-dist, the reader UI) is bundled.
 *
 * CSS Modules and the KaTeX stylesheet are turned into JS modules (the reader
 * injects the styles at first materialization), matching the original preset's
 * behaviour. Driven by scripts/build-plugin.mjs; see `pnpm build:standalone`.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const srcDir = join(here, 'src')

const PKG = '@linxin666/dsh-client-ui-reader'

/** Virtual id for the single reader CSS module (no `.css` suffix: tsdown's
 *  built-in css-guard plugin would otherwise demand the @tsdown/css preset). */
const CSS_MODULE_ID = '\0dsh-reader/reader-module-css'
/** Virtual id for the KaTeX stylesheet (imported as a string). */
const KATEX_CSS_ID = '\0dsh-reader/katex-css'

/** Parse `.class { … }` names out of the css source for the identity map. */
function classNames(css: string): string[] {
  const out: string[] = []
  const re = /\.([A-Za-z][\w-]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) out.push(m[1])
  return [...new Set(out)]
}

function readerCssModule(): NonNullable<import('rolldown').Plugin> {
  return {
    name: 'dsh-reader-css-module',
    resolveId(source) {
      if (source.endsWith('.module.css')) return { id: CSS_MODULE_ID, moduleSideEffects: true }
      if (source === 'katex/dist/katex.min.css') return { id: KATEX_CSS_ID, moduleSideEffects: true }
      return null
    },
    load(id) {
      if (id === CSS_MODULE_ID) {
        const css = readFileSync(join(srcDir, 'client', 'styles', 'reader.module.css'), 'utf8')
        const mapping = Object.fromEntries(classNames(css).map((name) => [name, name]))
        const tagId = `${PKG}/reader.module.css`
        return [
          `const css = ${JSON.stringify(css)};`,
          `const tagId = ${JSON.stringify(tagId)};`,
          `if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {`,
          `\tconst tag = document.createElement("style");`,
          `\ttag.dataset.plugin = ${JSON.stringify(PKG)};`,
          `\ttag.dataset.pluginCss = tagId;`,
          `\ttag.textContent = css;`,
          `\tdocument.head.appendChild(tag);`,
          `}`,
          `export default ${JSON.stringify(mapping)};`,
        ].join('\n')
      }
      if (id === KATEX_CSS_ID) {
        const katexCssPath = require.resolve('katex/dist/katex.min.css')
        return `export default ${JSON.stringify(readFileSync(katexCssPath, 'utf8'))};`
      }
      return null
    },
  }
}

export default defineConfig([
  {
    name: '@linxin666/dsh-client-ui-reader/host',
    entry: ['src/index.ts'],
    root: 'src',
    outDir: 'lib-gen/host',
    format: ['esm'],
    platform: 'node',
    clean: true,
    dts: false,
    sourcemap: false,
    deps: {
      neverBundle: ['pdf-lib', '@deepseek-ai/dsh-llm'],
    },
  },
  {
    name: '@linxin666/dsh-client-ui-reader/client',
    entry: ['src/client/index.ts'],
    root: 'src/client',
    outDir: 'lib-gen/client',
    format: ['cjs'],
    platform: 'browser',
    clean: true,
    dts: false,
    sourcemap: false,
    // ReaderView lazy-loads the panels a reader only reaches on demand
    // (`React.lazy`), which is a real win for the standalone UI — vite splits
    // those into separate chunks that an ordinary visit never parses. This
    // target cannot use them: its output is one `window.__ModuleLoader__.load`
    // closure whose `require` table only knows the react family, so a chunk
    // reference like `require("./PdfPage-XXXX.cjs")` would throw at load time.
    // Inlining keeps the plugin half byte-for-byte equivalent to before.
    outputOptions: { inlineDynamicImports: true },
    deps: {
      // The browser bundle is consumed through the module loader's require
      // table, which only knows the shell-provided react family. Every other
      // npm dependency (markdown-it, katex, pdfjs-dist, ...) must be inlined.
      neverBundle: ['react', 'react-dom/client', 'react/jsx-runtime'],
      alwaysBundle: (id: string) => {
        if (id === 'react' || id === 'react-dom/client' || id === 'react/jsx-runtime') return false
        return true
      },
    },
    banner: [
      'window.__ModuleLoader__.load({',
      `\tid: ${JSON.stringify(PKG)},`,
      '\tfactory: (require) => {',
      '\t\tvar module = { exports: {} };',
      '\t\tvar exports = module.exports;',
      '',
    ].join('\n'),
    footer: [
      '',
      '\t\treturn module.exports;',
      '\t}',
      '});',
      '',
    ].join('\n'),
    plugins: [readerCssModule()],
  },
  {
    name: '@linxin666/dsh-client-ui-reader/server',
    entry: ['src/server/index.ts'],
    // root is the entry's own directory so the emitted chunk lands directly in
    // lib-gen/server/ (a wider root would nest it one level deeper).
    root: 'src/server',
    outDir: 'lib-gen/server',
    format: ['esm'],
    platform: 'node',
    clean: true,
    dts: false,
    sourcemap: false,
    deps: {
      // Both must stay external: pdf-lib is a plain runtime dependency, and
      // pdfjs-dist's worker/cmap assets are located on disk via
      // createRequire().resolve, which a bundled copy would break.
      neverBundle: ['pdf-lib', 'pdfjs-dist'],
    },
  },
  {
    name: '@linxin666/dsh-client-ui-reader/mcp',
    entry: ['src/mcp/index.ts'],
    root: 'src/mcp',
    outDir: 'lib-gen/mcp',
    format: ['esm'],
    platform: 'node',
    clean: true,
    dts: false,
    sourcemap: false,
    deps: {
      // A stdio MCP server resolves these from node_modules at run time.
      neverBundle: ['@modelcontextprotocol/sdk', 'zod'],
    },
  },
])
