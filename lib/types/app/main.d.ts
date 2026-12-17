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
export {};
//# sourceMappingURL=main.d.ts.map