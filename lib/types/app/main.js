/**
 * Standalone reader UI — the same reader, with no dsh shell around it.
 *
 * Everything visual is the *existing* client half: `mountReader` builds the same
 * floating view, the same tree, the same pdf.js stage, the same AI sidebar. Only
 * one thing had to be replaced, and it is the one thing that was genuinely
 * dsh-specific: where the root comes from. Inside dsh the root is the active
 * session's cwd; here it is a URL parameter, a remembered choice, or something
 * picked from the server's configured root list.
 *
 * The API base needs no configuration at all: this page is served by the
 * standalone server itself, so the client's relative `/dsh-reader/*` calls are
 * same-origin by construction.
 *
 * @module dsh-reader/app
 */
import { ReaderApi } from "../client/api.js";
import { setLanguage } from "../client/locales.js";
import { mountReader } from "../client/mount.js";
import { createLibraryStore, createOpenController } from "../client/store.js";
import { startThemeSync } from "../client/theme.js";
/** localStorage key remembering the root the operator last opened. */
const ROOT_KEY = 'dsh.reader.standalone.root';
/** The root list the server is configured to serve (empty when unavailable). */
async function fetchConfiguredRoots() {
    try {
        const response = await fetch('/dsh-reader/roots');
        const body = await response.json();
        if (typeof body !== 'object' || body === null)
            return [];
        const value = body.value;
        if (!Array.isArray(value?.roots))
            return [];
        return value.roots.filter((root) => typeof root === 'string' && root !== '');
    }
    catch {
        return [];
    }
}
/** Render the root chooser and resolve once the operator picks one. */
function pickRoot(roots) {
    return new Promise((resolve) => {
        const container = document.getElementById('boot');
        if (container === null)
            return;
        container.textContent = '';
        // A small centered card in the reader's own visual language (same radius /
        // shadow / accent as the floating panel), so the first screen no longer
        // looks like an unstyled fallback.
        const wrap = document.createElement('div');
        wrap.style.cssText = 'font:14px/1.6 system-ui,sans-serif;max-width:520px;margin:10vh auto 0;padding:22px 24px;'
            + 'background:#ffffff;color:#1a1a1a;border-radius:14px;'
            + 'box-shadow:0 18px 60px rgba(0,0,0,0.28);border:1px solid rgba(128,128,128,0.18);';
        const dark = document.body.hasAttribute('data-ds-dark-theme')
            || window.matchMedia('(prefers-color-scheme: dark)').matches;
        if (dark) {
            wrap.style.background = '#191a1f';
            wrap.style.color = '#dcdce0';
            wrap.style.border = '1px solid rgba(255,255,255,0.12)';
        }
        const title = document.createElement('h1');
        title.textContent = '选择要打开的库';
        title.style.cssText = 'font-size:17px;margin:0 0 4px;font-weight:600;';
        const hint = document.createElement('p');
        hint.textContent = '库位于 <root>/library。选择后可在 URL 里用 ?root= 固定。';
        hint.style.cssText = `color:${dark ? '#9a9aa2' : '#666'};margin:0 0 14px;font-size:12.5px;`;
        wrap.append(title, hint);
        for (const root of roots) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = root;
            button.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0;padding:9px 12px;'
                + `border:1px solid ${dark ? 'rgba(255,255,255,0.16)' : '#ddd'};border-radius:8px;`
                + `background:${dark ? 'rgba(255,255,255,0.04)' : '#fafafa'};color:inherit;cursor:pointer;font:inherit;font-size:13px;`;
            button.addEventListener('mouseenter', () => { button.style.background = dark ? 'rgba(90,130,230,0.22)' : 'rgba(80,120,220,0.12)'; });
            button.addEventListener('mouseleave', () => { button.style.background = dark ? 'rgba(255,255,255,0.04)' : '#fafafa'; });
            button.addEventListener('click', () => resolve(root));
            wrap.appendChild(button);
        }
        const form = document.createElement('form');
        form.style.cssText = 'display:flex;gap:8px;margin-top:16px;';
        const input = document.createElement('input');
        input.placeholder = '/path/to/workspace';
        input.style.cssText = 'flex:1;padding:8px 11px;border-radius:8px;font:inherit;font-size:13px;'
            + `border:1px solid ${dark ? 'rgba(255,255,255,0.22)' : '#ccc'};background:${dark ? 'rgba(255,255,255,0.05)' : '#fff'};color:inherit;`;
        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.textContent = '打开';
        submit.style.cssText = 'padding:8px 18px;border:0;border-radius:8px;background:rgba(80,120,220,0.9);color:#fff;cursor:pointer;font:inherit;font-size:13px;';
        form.append(input, submit);
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            const value = input.value.trim();
            if (value !== '')
                resolve(value);
        });
        wrap.appendChild(form);
        container.appendChild(wrap);
    });
}
/** Decide which root to open: URL parameter, remembered choice, then the picker. */
async function resolveRoot() {
    const fromQuery = new URLSearchParams(window.location.search).get('root');
    if (fromQuery !== null && fromQuery.trim() !== '')
        return fromQuery.trim();
    const remembered = localStorage.getItem(ROOT_KEY);
    if (remembered !== null && remembered !== '')
        return remembered;
    const configured = await fetchConfiguredRoots();
    if (configured.length === 1)
        return configured[0] ?? null;
    if (configured.length === 0) {
        const container = document.getElementById('boot');
        if (container !== null) {
            container.innerHTML = '<div style="font:14px/1.7 system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:24px">'
                + '<h1 style="font-size:18px;margin:0 0 8px">阅读器还没有配置任何库</h1>'
                + '<p style="color:#666;margin:0 0 12px">服务端配置里的 <code>roots</code> 是空的，因此每个请求都会被拒绝（这是有意的安全默认）。</p>'
                + '<p style="margin:0">编辑 <code>~/.dsh-reader/config.json</code>，加上 <code>"roots": ["/path/to/workspace"]</code>，然后重启服务；'
                + '或者直接用 <code>?root=/path/to/workspace</code> 打开本页。</p></div>';
        }
        return null;
    }
    return await pickRoot(configured);
}
/** Boot the standalone reader. */
async function bootstrap() {
    // The dsh shell owns <html lang>; standing alone the browser's own preference
    // is the only signal there is.
    setLanguage(navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en');
    // Same reasoning for the colour theme: no shell here to mark the body dark, so
    // the reader applies its own preference (OS first, then any explicit choice)
    // before mounting — otherwise a dark preference would flash light on reload.
    startThemeSync();
    const root = await resolveRoot();
    if (root === null)
        return;
    localStorage.setItem(ROOT_KEY, root);
    const boot = document.getElementById('boot');
    if (boot !== null)
        boot.textContent = '';
    const store = createLibraryStore(new ReaderApi());
    const controller = createOpenController();
    mountReader(store, controller);
    store.setRoot(root);
    controller.open();
}
void bootstrap();
