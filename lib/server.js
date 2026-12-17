import { createRequire } from "node:module";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs, { mkdir, open, readFile, readdir, realpath, rm, stat, unlink } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, promises, readFileSync, readdirSync, statSync } from "node:fs";
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from "pdf-lib";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import zlib from "node:zlib";
//#region src/host/gate.ts
/**
* Root gate for the /dsh-reader routes: canonicalize the requested root and
* require it to live inside one of the configured roots. The library the reader
* browses is the `library/` subdirectory of that root, so the gate is the
* security boundary for every file the reader may list or serve.
*
* The gate is deliberately host-neutral: where the root list comes from is the
* host's business (the dsh adapter reads the profile's registered workspaces;
* the standalone server reads its own config file). What must never change is
* the failure direction — a host that cannot enumerate roots denies, it does
* not degrade to "allow anything".
*
* @module dsh-reader/host/gate
*/
/** Normalize a path for prefix comparison (forward slashes, no trailing slash). */
function normalizeForPrefix(value) {
	const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
/** Prefix check: child lives inside (or equals) root. */
function isPathInside(root, child) {
	if (root === "" || child === "") return false;
	const normRoot = normalizeForPrefix(root);
	const normChild = normalizeForPrefix(child);
	if (normChild === normRoot) return true;
	return normChild.startsWith(`${normRoot}/`);
}
/**
* Production gate: canonicalize the requested root and require it to be one of
* the configured roots (or a subdirectory of one).
* @param roots - supplies the allowed roots; re-read per request so a host can
*   change its list without rebuilding the services.
* @returns the gate.
*/
function createRootGate(roots) {
	return async (cwd) => {
		if (typeof cwd !== "string" || cwd === "") return {
			ok: false,
			error: {
				code: "workspace-unknown",
				message: "empty root"
			}
		};
		let canonical;
		try {
			canonical = await realpath(cwd);
		} catch {
			return {
				ok: false,
				error: {
					code: "workspace-unknown",
					message: "path does not resolve on disk"
				}
			};
		}
		let allowed;
		try {
			allowed = await roots();
		} catch {
			allowed = [];
		}
		for (const root of allowed) if (isPathInside(root, canonical)) return {
			ok: true,
			canonical
		};
		return {
			ok: false,
			error: {
				code: "workspace-unknown",
				message: "path is not inside a configured root"
			}
		};
	};
}
//#endregion
//#region src/host/openai-channel.ts
/** Drop trailing slashes so `${base}/chat/completions` never doubles up. */
function trimBaseUrl(baseURL) {
	return baseURL.replace(/\/+$/, "");
}
/** The key for one route: literal first, then the environment. */
function resolveApiKey(spec) {
	if (spec.apiKey !== void 0 && spec.apiKey !== "") return spec.apiKey;
	if (spec.apiKeyEnv !== void 0 && spec.apiKeyEnv !== "") return process.env[spec.apiKeyEnv] ?? "";
	return "";
}
/**
* Split an SSE byte stream into its `data:` payloads.
*
* Chunk boundaries fall anywhere, so payloads are buffered until a blank line
* terminates the event. A server that closes without a trailing blank line still
* gets its final event delivered.
*/
async function* ssePayloads(body) {
	if (body === null) return;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			buffer = buffer.replace(/\r\n/g, "\n");
			let boundary = buffer.indexOf("\n\n");
			while (boundary >= 0) {
				const event = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				for (const line of event.split("\n")) {
					const trimmed = line.trimStart();
					if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
				}
				boundary = buffer.indexOf("\n\n");
			}
		}
		for (const line of buffer.split("\n")) {
			const trimmed = line.trimStart();
			if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
		}
	} finally {
		reader.releaseLock();
	}
}
/** LLM channel over a fixed list of OpenAI-compatible routes. */
var OpenAiLlmChannel = class {
	models;
	/**
	* @param models - the routes this channel may call.
	*/
	constructor(models) {
		this.models = models;
	}
	/** Provider groups, in declaration order (a stable menu beats a sorted one). */
	listProviders() {
		const out = [];
		const seen = /* @__PURE__ */ new Set();
		for (const model of this.models) {
			if (seen.has(model.provider)) continue;
			seen.add(model.provider);
			out.push({
				id: model.provider,
				...model.providerLabel !== void 0 && model.providerLabel !== "" ? { name: model.providerLabel } : {}
			});
		}
		return out;
	}
	/** Models declared under one provider group. */
	async listModels(providerId) {
		return this.models.filter((model) => model.provider === providerId).map((model) => ({
			id: model.id,
			...model.label !== void 0 && model.label !== "" ? { name: model.label } : {}
		}));
	}
	/** What the config declares about one route; unknown routes advertise nothing. */
	async resolveModelInfo(provider, model) {
		const spec = this.models.find((entry) => entry.provider === provider && entry.id === model);
		const out = {};
		const reasoning = spec?.reasoning;
		if (reasoning !== void 0 && reasoning.efforts.length > 0) out.reasoning = {
			efforts: reasoning.efforts,
			...reasoning.defaultEffort !== void 0 ? { defaultEffort: reasoning.defaultEffort } : {}
		};
		if (spec?.contextWindow !== void 0) out.context = { contextWindow: spec.contextWindow };
		return out;
	}
	/** The declared route for a provider/model pair, or a hard error. */
	route(provider, model) {
		const spec = this.models.find((entry) => entry.provider === provider && entry.id === model);
		if (spec === void 0) throw new Error(`unknown model route "${provider}/${model}" (not in the reader's configured model list)`);
		return spec;
	}
	/**
	* Stream one completion. Failures keep their HTTP status (or the transport
	* message) so the reader's retry classifier can tell a gateway blip from a
	* permanent rejection.
	*/
	async *stream(request) {
		const spec = this.route(request.provider, request.model);
		const apiKey = resolveApiKey(spec);
		const headers = { "content-type": "application/json" };
		if (apiKey !== "") headers.authorization = `Bearer ${apiKey}`;
		const body = {
			model: spec.id,
			stream: true,
			messages: [...request.system !== void 0 && request.system !== "" ? [{
				role: "system",
				content: request.system
			}] : [], ...request.messages.map((message) => ({
				role: message.role,
				content: message.text
			}))]
		};
		if (request.temperature !== void 0) body.temperature = request.temperature;
		if (request.maxTokens !== void 0) body.max_tokens = request.maxTokens;
		if (request.reasoningEffort !== void 0 && request.reasoningEffort !== "") body.reasoning_effort = request.reasoningEffort;
		const url = `${trimBaseUrl(spec.baseURL)}/chat/completions`;
		let response;
		try {
			response = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				...request.signal !== void 0 ? { signal: request.signal } : {}
			});
		} catch (error) {
			throw new Error(`model request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!response.ok) {
			const collapsed = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
			throw new Error(`model request failed: HTTP ${response.status}${collapsed === "" ? "" : ` ${collapsed}`}`);
		}
		for await (const payload of ssePayloads(response.body)) {
			if (payload === "[DONE]") break;
			let parsed;
			try {
				parsed = JSON.parse(payload);
			} catch {
				continue;
			}
			const record = parsed;
			if (record.error !== void 0) throw new Error(`model stream ended with an error: ${record.error.message ?? "unknown"}`);
			const choiceDelta = record.choices?.[0]?.delta;
			const thinking = typeof choiceDelta?.reasoning_content === "string" ? choiceDelta.reasoning_content : typeof choiceDelta?.reasoning === "string" ? choiceDelta.reasoning : "";
			if (thinking !== "") yield {
				type: "reasoning-delta",
				text: thinking
			};
			const delta = choiceDelta?.content;
			if (typeof delta === "string" && delta !== "") yield {
				type: "text-delta",
				text: delta
			};
		}
		yield {
			type: "finish",
			reason: { kind: "stop" }
		};
	}
};
//#endregion
//#region src/host/library.ts
/**
* Library filesystem service: the workspace-gated directory listing and PDF
* byte serving behind /dsh-reader. The browsable area is the `library/`
* subdirectory of the requesting workspace cwd — never arbitrary host paths.
* @module dsh-reader/host/library
*/
/** Subdirectory of a workspace that the reader browses. */
const LIBRARY_DIR_NAME$1 = "library";
/** Extensions the reader can serve as document bytes. */
const READABLE_EXT = /* @__PURE__ */ new Set(["pdf", "md"]);
/** MIME type for a readable extension (md + others stay text-plain). */
function mimeOf(ext) {
	if (ext === "pdf") return "application/pdf";
	return "text/markdown; charset=utf-8";
}
const fail$12 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$12 = (value) => ({
	ok: true,
	value
});
/** Lowercase extension of a path, without the dot ('' when none). */
function extOf$4(value) {
	const base = value.split("/").pop() ?? value;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
/**
* Workspace-gated library access.
*/
var LibraryService = class {
	gate;
	constructor(gate) {
		this.gate = gate;
	}
	/** Canonical library root for a workspace cwd (joins `library/`). */
	libraryRoot(canonicalCwd) {
		return path.join(canonicalCwd, LIBRARY_DIR_NAME$1);
	}
	/** Resolve a rel path inside the library root, rejecting escapes. */
	resolveInside(libDir, rel) {
		const target = rel === "" ? libDir : path.resolve(libDir, rel);
		if (!isPathInside(libDir, target)) return { error: {
			code: "path-outside-root",
			message: "path escapes the library root"
		} };
		return { target };
	}
	/** List one directory (rel path; '' = library root). */
	async list(cwd, rel = "") {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$12(verdict.error.code, verdict.error.message);
		const libDir = this.libraryRoot(verdict.canonical);
		const resolved = this.resolveInside(libDir, rel);
		if ("error" in resolved) return fail$12(resolved.error.code, resolved.error.message);
		let entries = [];
		try {
			const dirents = await promises.readdir(resolved.target, { withFileTypes: true });
			for (const dirent of dirents) {
				if (dirent.isDirectory()) {
					entries.push({
						name: dirent.name,
						path: rel === "" ? dirent.name : `${rel}/${dirent.name}`,
						kind: "dir"
					});
					continue;
				}
				if (!dirent.isFile()) continue;
				const ext = extOf$4(dirent.name);
				if (!READABLE_EXT.has(ext)) continue;
				try {
					const stat = await promises.stat(path.join(resolved.target, dirent.name));
					entries.push({
						name: dirent.name,
						path: rel === "" ? dirent.name : `${rel}/${dirent.name}`,
						kind: "file",
						size: stat.size,
						mtimeMs: stat.mtimeMs
					});
				} catch {}
			}
		} catch (error) {
			if (error.code === "ENOENT") return ok$12({
				root: libDir,
				missing: rel === "",
				entries: []
			});
			return fail$12("not-found", "library directory unreadable");
		}
		entries.sort((a, b) => {
			if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
		return ok$12({
			root: libDir,
			missing: false,
			entries
		});
	}
	/**
	* Gate + resolve + extension check, shared by `readFile` and `openFile`.
	* Stops at `stat`, so a caller that only needs the size never reads the body.
	*/
	async resolveReadable(cwd, rel) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$12(verdict.error.code, verdict.error.message);
		const libDir = this.libraryRoot(verdict.canonical);
		const resolved = this.resolveInside(libDir, rel);
		if ("error" in resolved) return fail$12(resolved.error.code, resolved.error.message);
		const ext = extOf$4(rel);
		if (!READABLE_EXT.has(ext)) return fail$12("unsupported-type", "only pdf and markdown files can be opened");
		try {
			const stat = await promises.stat(resolved.target);
			if (stat.isDirectory()) return fail$12("is-directory", "path is a directory");
			return ok$12({
				target: resolved.target,
				ext,
				size: stat.size,
				mtimeMs: stat.mtimeMs
			});
		} catch (error) {
			if (error.code === "ENOENT") return fail$12("not-found", "file does not exist");
			return fail$12("internal", "file read failed");
		}
	}
	/** Read one PDF's bytes (rel path relative to the library root). */
	async readFile(cwd, rel) {
		const resolved = await this.resolveReadable(cwd, rel);
		if (!resolved.ok) return resolved;
		const { target, ext, size } = resolved.value;
		try {
			const buffer = await promises.readFile(target);
			const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			return ok$12({
				data,
				mime: mimeOf(ext),
				size,
				text: ext === "md" ? buffer.toString("utf8") : void 0
			});
		} catch {
			return fail$12("internal", "file read failed");
		}
	}
	/**
	* Open one library file **without reading it**, for ranged byte serving.
	*
	* Why this exists next to `readFile`: a 30 MB paper streamed through a slow
	* link must not be read into memory once per range request. Handing back the
	* resolved path lets the route stream exactly the bytes asked for (PDF.js
	* fetches the xref table plus the pages it is about to show — typically a
	* few hundred KB instead of the whole file).
	*
	* The gate has already run, so the returned path is safe to open.
	*
	* @param cwd - workspace cwd (gated).
	* @param rel - library-relative path.
	* @returns the resolved path alongside what a byte response needs.
	*/
	async openFile(cwd, rel) {
		const resolved = await this.resolveReadable(cwd, rel);
		if (!resolved.ok) return resolved;
		const { target, ext, size, mtimeMs } = resolved.value;
		return ok$12({
			path: target,
			size,
			mtimeMs,
			mime: mimeOf(ext)
		});
	}
};
//#endregion
//#region src/host/annotate.ts
/**
* In-place PDF annotation service: writes highlight / underline / text-comment
* annotations directly into the PDF file (single-file, reversible via delete),
* instead of keeping sidecar files. Writes are workspace-gated and atomic.
* @module dsh-reader/host/annotate
*/
const fail$11 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$11 = (value) => ({
	ok: true,
	value
});
/** Convert a pdf-lib PDFArray (or a plain JS array) into numbers. */
function toNumberArray(value) {
	if (value instanceof PDFArray) {
		const out = [];
		for (const element of value.asArray()) {
			const el = element;
			out.push(typeof el.asNumber === "function" ? el.asNumber() : NaN);
		}
		return out.every((n) => Number.isFinite(n)) ? out : null;
	}
	if (Array.isArray(value)) return value.every((n) => typeof n === "number" && Number.isFinite(n)) ? value : null;
	return null;
}
function asRect(value, fallback) {
	const arr = toNumberArray(value);
	if (arr === null || arr.length !== 4) return fallback;
	return arr;
}
/** Decode an annotation /Contents into plain text, tolerating string and name forms. */
function decodeContents(value) {
	if (value === void 0 || value === null) return void 0;
	const candidate = value;
	if (typeof candidate.decodeText === "function") return candidate.decodeText();
	const text = String(value);
	if (text.startsWith("/")) return text.slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
	return text;
}
/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite$3(file, bytes) {
	const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
	try {
		await promises.writeFile(tmp, bytes);
		await promises.rename(tmp, file);
	} catch (error) {
		await promises.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}
/** Color per annotation kind, as the PDF /C array (RGB 0-1). */
const KIND_COLOR = {
	highlight: [
		1,
		.84,
		.2
	],
	underline: [
		.94,
		.33,
		.31
	],
	comment: [
		1,
		.9,
		.4
	]
};
/** Encode annotation free text; CJK goes through UTF-16BE so it round-trips. */
function encodePdfText(text) {
	if (/^[\u0000-\u007F]*$/.test(text)) return PDFString.of(text);
	return PDFHexString.fromText(text);
}
/** Convert '#RRGGBB' to a PDF /C array (RGB 0-1); null when invalid. */
function hexToRgb01(hex) {
	if (typeof hex !== "string") return null;
	const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
	if (match === null) return null;
	const value = Number.parseInt(match[1], 16);
	return [
		(value >> 16 & 255) / 255,
		(value >> 8 & 255) / 255,
		(value & 255) / 255
	];
}
/** Convert a PDF /C array (RGB 0-1) back to '#RRGGBB'. */
function rgb01ToHex(values) {
	if (values.length < 3) return null;
	const clamp = (n) => Math.round(Math.min(Math.max(n, 0), 1) * 255);
	return `#${[
		clamp(values[0]),
		clamp(values[1]),
		clamp(values[2])
	].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}
/**
* Workspace-gated in-place annotation access.
*/
var AnnotateService = class {
	gate;
	constructor(gate) {
		this.gate = gate;
	}
	/** Resolve the pdf path, gated and traversal-checked. */
	async resolve(cwd, pdf) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return { error: {
			code: verdict.error.code,
			message: verdict.error.message
		} };
		if (!/\.pdf$/i.test(pdf)) return { error: {
			code: "unsupported-type",
			message: "only pdf files can be annotated"
		} };
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const pdfPath = path.resolve(libDir, pdf);
		if (!isPathInside(libDir, pdfPath)) return { error: {
			code: "path-outside-root",
			message: "path escapes the library root"
		} };
		return { pdfPath };
	}
	/** Read one PDF document (throws on missing file). */
	async loadDocument(pdfPath) {
		const bytes = await promises.readFile(pdfPath);
		return PDFDocument.load(bytes);
	}
	/** Write one annotation into the PDF and save it in place. */
	async add(cwd, pdf, input) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$11(resolved.error.code, resolved.error.message);
		try {
			const doc = await this.loadDocument(resolved.pdfPath);
			const pageIndex = Math.max(0, Math.min(Math.floor(input.page) - 1, doc.getPageCount() - 1));
			const page = doc.getPage(pageIndex);
			const dict = {
				Type: "Annot",
				Subtype: input.kind === "comment" ? "Text" : input.kind === "underline" ? "Underline" : "Highlight",
				Rect: input.rect,
				C: hexToRgb01(input.color) ?? KIND_COLOR[input.kind],
				NM: input.id,
				T: "dsh-reader",
				M: `D:${(/* @__PURE__ */ new Date()).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}Z`,
				F: 4
			};
			if (input.kind !== "comment" && Array.isArray(input.quadpoints) && input.quadpoints.length % 8 === 0) dict.QuadPoints = input.quadpoints;
			if (input.kind === "comment" && typeof input.comment === "string") dict.Contents = encodePdfText(input.comment);
			else if (input.kind !== "comment" && typeof input.quote === "string" && input.quote !== "") dict.Contents = encodePdfText(input.quote);
			const ref = page.node.context.register(page.node.context.obj(dict));
			const annots = page.node.Annots();
			if (annots !== void 0) {
				const context = page.node.context;
				const clean = [];
				for (const item of annots.asArray()) try {
					if (context.lookup(item, PDFDict) === void 0) continue;
					clean.push(item);
				} catch {}
				clean.push(ref);
				page.node.set(PDFName.of("Annots"), context.obj(clean));
			} else page.node.set(PDFName.of("Annots"), page.node.context.obj([ref]));
			const out = await doc.save();
			await atomicWrite$3(resolved.pdfPath, out);
			return ok$11({
				id: input.id,
				savedAt: Date.now()
			});
		} catch (error) {
			return fail$11("internal", error instanceof Error ? error.message : "annotation write failed");
		}
	}
	/** Update the /Contents text of one annotation (keeps position/mark intact). */
	async update(cwd, pdf, id, contents) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$11(resolved.error.code, resolved.error.message);
		try {
			const doc = await this.loadDocument(resolved.pdfPath);
			const context = doc.context;
			let updated = false;
			for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
				const annots = doc.getPage(pageIndex).node.Annots();
				if (annots === void 0) continue;
				for (const item of annots.asArray()) {
					let dict;
					try {
						dict = context.lookup(item, PDFDict);
					} catch {
						continue;
					}
					if (dict === void 0) continue;
					const name = dict.get(PDFName.of("NM"));
					if (name === void 0 || String(name).replace(/^\//, "") !== id) continue;
					dict.set(PDFName.of("Contents"), encodePdfText(contents));
					updated = true;
				}
			}
			if (updated) {
				const out = await doc.save();
				await atomicWrite$3(resolved.pdfPath, out);
			}
			return ok$11({
				updated,
				savedAt: Date.now()
			});
		} catch (error) {
			return fail$11("internal", error instanceof Error ? error.message : "annotation update failed");
		}
	}
	/** Remove the annotation with the given /NM id and save the PDF in place. */
	async remove(cwd, pdf, id) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$11(resolved.error.code, resolved.error.message);
		try {
			const doc = await this.loadDocument(resolved.pdfPath);
			const context = doc.context;
			let removed = false;
			for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
				const page = doc.getPage(pageIndex);
				const annots = page.node.Annots();
				if (annots === void 0) continue;
				const kept = [];
				for (const item of annots.asArray()) {
					let dict;
					try {
						dict = context.lookup(item, PDFDict);
					} catch {
						removed = true;
						continue;
					}
					if (dict === void 0) {
						removed = true;
						continue;
					}
					const name = dict.get(PDFName.of("NM"));
					if (name !== void 0 && String(name).replace(/^\//, "") === id) removed = true;
					else kept.push(item);
				}
				page.node.set(PDFName.of("Annots"), context.obj(kept));
			}
			if (removed) {
				const out = await doc.save();
				await atomicWrite$3(resolved.pdfPath, out);
			}
			return ok$11({
				removed,
				savedAt: Date.now()
			});
		} catch (error) {
			return fail$11("internal", error instanceof Error ? error.message : "annotation removal failed");
		}
	}
	/** List every annotation across all pages. */
	async list(cwd, pdf) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$11(resolved.error.code, resolved.error.message);
		try {
			const doc = await this.loadDocument(resolved.pdfPath);
			const context = doc.context;
			const out = [];
			for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex += 1) {
				const annots = doc.getPage(pageIndex).node.Annots();
				if (annots === void 0) continue;
				for (const item of annots.asArray()) {
					let dict;
					try {
						dict = context.lookup(item, PDFDict);
					} catch {
						continue;
					}
					if (dict === void 0) continue;
					const subtype = String(dict.get(PDFName.of("Subtype"))).replace(/^\//, "");
					const kind = subtype === "Underline" ? "underline" : subtype === "Text" ? "comment" : "highlight";
					const id = dict.get(PDFName.of("NM"));
					if (id === void 0) continue;
					const rect = asRect(dict.get(PDFName.of("Rect")), [
						0,
						0,
						0,
						0
					]);
					const quadpointValues = toNumberArray(dict.get(PDFName.of("QuadPoints")));
					const quadpoints = quadpointValues !== null ? quadpointValues.slice(0, 16) : void 0;
					const contents = decodeContents(dict.get(PDFName.of("Contents")));
					const colorValues = toNumberArray(dict.get(PDFName.of("C")));
					const color = kind === "comment" || colorValues === null ? void 0 : rgb01ToHex(colorValues) ?? void 0;
					out.push({
						id: String(id).replace(/^\//, ""),
						page: pageIndex + 1,
						kind,
						rect,
						quadpoints: quadpoints?.length ? quadpoints : void 0,
						color,
						...kind === "comment" ? { comment: contents } : { quote: contents }
					});
				}
			}
			return ok$11(out);
		} catch (error) {
			return fail$11("internal", error instanceof Error ? error.message : "annotation listing failed");
		}
	}
};
//#endregion
//#region src/core/ask-jobs.ts
/** Project one job for the wire (drops host-only bookkeeping). */
function askJobSummary(job) {
	return {
		id: job.id,
		cwd: job.cwd,
		pdf: job.pdf,
		owner: job.owner,
		request: job.request,
		status: job.status,
		text: job.text,
		reasoning: job.reasoning,
		error: job.error,
		startedAt: job.startedAt,
		updatedAt: job.updatedAt
	};
}
/** A fresh job id (no crypto dependency; the host keys jobs per process). */
function newAskJobId(now, rand = Math.random) {
	return `aj${now.toString(36)}${Math.floor(rand() * 16777216).toString(36)}`;
}
/**
* The slot a run occupies.
*
* At most one run per slot: a second run in the same slot replaces the first
* (the panel shows one answer per slot, so two concurrent runs there would burn
* quota to overwrite each other), while different slots stay independent.
*
* An ask slot is the *thread*, not the answer turn: the turn id is per-round
* bookkeeping (which turn the deltas land in), while "what this conversation is
* doing right now" is a property of the conversation.
*/
function askOwnerKey(owner) {
	return owner.tab === "ask" ? `ask:${owner.threadId}` : `single:${owner.kind}`;
}
/** Whether two runs occupy the same slot. */
function sameAskSlot(left, right) {
	return askOwnerKey(left) === askOwnerKey(right);
}
/** Build one running job. */
function createAskJob(init, now) {
	return {
		id: init.id,
		cwd: init.cwd,
		pdf: init.pdf,
		owner: init.owner,
		request: init.request,
		status: "running",
		text: "",
		reasoning: "",
		note: null,
		error: null,
		startedAt: now,
		updatedAt: now,
		seq: 0
	};
}
/** Append streamed output. */
function appendAskText(job, delta, now) {
	if (delta === "") return job;
	return {
		...job,
		text: job.text + delta,
		seq: job.seq + 1,
		updatedAt: now
	};
}
/**
* Append streamed chain-of-thought.
*
* Capped at `ASK_REASONING_CAP` characters (keeping the **tail**, where the
* model's current line of thought is): a long full-text question can think for
* thousands of characters, and this string is mirrored to disk on every settled
* frame and shipped whole to a re-attaching panel. The tail is what the panel
* shows while it is still growing.
*/
function appendAskReasoning(job, delta, now) {
	if (delta === "") return job;
	const grown = job.reasoning + delta;
	const reasoning = grown.length > 12e3 ? grown.slice(grown.length - ASK_REASONING_CAP) : grown;
	return {
		...job,
		reasoning,
		seq: job.seq + 1,
		updatedAt: now
	};
}
/**
* How much thinking text one job keeps.
*
* 12k characters is far more than the panel ever renders at once (it shows a
* collapsed preview), while staying small enough that mirroring a settled job
* to disk stays cheap.
*/
const ASK_REASONING_CAP = 12e3;
/** Record a progress note (the panel shows retries instead of a dead spinner). */
function applyAskNote(job, note, now) {
	return {
		...job,
		note,
		seq: job.seq + 1,
		updatedAt: now
	};
}
/** Move a job to its terminal state. */
function settleAskJob(job, outcome, now) {
	return {
		...job,
		status: outcome.status,
		error: outcome.status === "error" ? outcome.message ?? "generation failed" : null,
		seq: job.seq + 1,
		updatedAt: now
	};
}
/**
* Demote a job that was still running when the host went away.
*
* `dsh web` being restarted kills every in-flight generation, so a persisted
* `running` would leave a panel waiting on a stream that will never come.
*/
function askJobForStorage(job) {
	if (job.status !== "running") return job;
	return {
		...job,
		status: "stopped",
		error: null,
		updatedAt: job.updatedAt
	};
}
/**
* Upgrade a job read back from disk so every field the panel reads exists.
*
* Older stores predate `reasoning` (and any future field): a missing string
* would reach the sidebar as `undefined` and render as the literal "undefined"
* in the thinking preview. Defaulting here keeps every reader tolerant of an
* old file instead of forcing a migration.
*/
function parseAskJob(entry) {
	if (typeof entry !== "object" || entry === null) return null;
	const job = entry;
	if (typeof job.id !== "string" || job.owner === void 0) return null;
	return {
		...job,
		text: typeof job.text === "string" ? job.text : "",
		reasoning: typeof job.reasoning === "string" ? job.reasoning : "",
		note: job.note ?? null,
		error: job.error ?? null,
		seq: typeof job.seq === "number" ? job.seq : 0
	};
}
/**
* Keep every running job plus the newest settled ones.
*
* A running job is never dropped: it is the only handle a re-opened panel has on
* work that is still burning quota.
*/
function capAskJobs(jobs, limit = 30) {
	const running = jobs.filter((job) => job.status === "running");
	const settled = jobs.filter((job) => job.status !== "running").sort((a, b) => b.updatedAt - a.updatedAt);
	const kept = new Set([...running, ...settled.slice(0, Math.max(0, limit - running.length))].map((job) => job.id));
	return jobs.filter((job) => kept.has(job.id));
}
//#endregion
//#region src/host/storage-dir.ts
/**
* Where reader state lives: reading progress, glossary, chat threads, reading
* time, the search index cache, and the background-job registries.
*
* One resolver instead of eight copies of `~/.dsh/storages/dsh-reader`. The
* default deliberately keeps the historical location, so a dsh-hosted reader
* and a standalone server read the *same* state — no migration, no split
* brain — while `DSH_READER_STORAGE_DIR` lets a host point the reader at its
* own directory instead.
*
* @module dsh-reader/host/storage-dir
*/
/** Environment variable overriding the reader's state directory. */
const READER_STORAGE_DIR_ENV = "DSH_READER_STORAGE_DIR";
/**
* The reader's state directory.
* @returns the `DSH_READER_STORAGE_DIR` override when set and non-empty,
*   otherwise the historical `~/.dsh/storages/dsh-reader`.
*/
function defaultReaderStorageDir() {
	const override = process.env[READER_STORAGE_DIR_ENV];
	if (override !== void 0 && override !== "") return override;
	return path.join(os.homedir(), ".dsh", "storages", "dsh-reader");
}
//#endregion
//#region src/host/ask-jobs.ts
/**
* Ask-job service (host): the registry behind background AI generation.
*
* Precedent: `src/host/recommend-jobs.ts`. Same shape, same reason — a run must
* outlive the browser connection that started it. The three properties that
* matter, all of them learned the hard way on the search side:
*
* 1. **`start` returns immediately** and the run continues in the background.
*    Nothing in this file aborts a run because a socket closed.
* 2. **`subscribe` replays then listens** (synchronously, before any await, so
*    no frame can slip between the snapshot and the live stream).
* 3. **Only `stop` aborts.** A dropped subscriber is just a dropped view; the
*    answer keeps being written to disk, and the panel re-attaches on reopen.
*
* Slots: one run per `askOwnerKey`. Starting a second run in the same slot stops
* the first (two runs writing the same answer turn would burn quota to overwrite
* each other), while different slots — the ask tab, translate, template,
* summarize — are fully independent, which is what "decouple the modes" means
* mechanically.
*
* @module dsh-reader/host/ask-jobs
*/
/** The background AI generation registry. */
var AskJobService = class {
	llm;
	storageDir;
	hooks;
	jobs = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Map();
	aborts = /* @__PURE__ */ new Map();
	/** Serialises persistence so two runs cannot interleave a partial write. */
	writeChain = Promise.resolve();
	constructor(llm, storageDir, hooks = {}) {
		this.llm = llm;
		this.storageDir = storageDir ?? defaultReaderStorageDir();
		this.hooks = hooks;
		this.load();
	}
	/** The file every job is mirrored to (survives a host restart). */
	file() {
		return path.join(this.storageDir, "ask-jobs.json");
	}
	/** Read the parked jobs, demoting anything that was still running. */
	async load() {
		try {
			const raw = await promises.readFile(this.file(), "utf8");
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed.jobs)) return;
			for (const entry of parsed.jobs) {
				const job = parseAskJob(entry);
				if (job === null) continue;
				this.jobs.set(job.id, askJobForStorage(job));
			}
		} catch {}
	}
	/** Mirror the registry to disk (best-effort; a failed write is not fatal). */
	async persist() {
		const kept = capAskJobs([...this.jobs.values()]);
		const keepIds = new Set(kept.map((job) => job.id));
		for (const id of [...this.jobs.keys()]) if (!keepIds.has(id)) this.jobs.delete(id);
		const snapshot = kept.map(askJobForStorage);
		this.writeChain = this.writeChain.then(async () => {
			try {
				await promises.mkdir(this.storageDir, { recursive: true });
				const tmp = `${this.file()}.tmp-${process.pid.toString(36)}${Math.floor(Math.random() * 65536).toString(36)}`;
				await promises.writeFile(tmp, JSON.stringify({ jobs: snapshot }, null, 2), "utf8");
				await promises.rename(tmp, this.file());
			} catch (error) {
				console.error("[dsh-reader] ask-job persist failed", error);
			}
		});
		await this.writeChain;
	}
	/** Replace one job's stored state and notify its subscribers. */
	update(job, event) {
		this.jobs.set(job.id, job);
		for (const listener of [...this.listeners.get(job.id) ?? []]) try {
			listener(event);
		} catch (error) {
			console.error("[dsh-reader] ask-job subscriber failed", error);
		}
	}
	/**
	* Start a run (returns at once; the work happens in the background).
	*
	* A run already occupying the same slot is stopped first, so a re-run replaces
	* it instead of racing it.
	*/
	async start(input) {
		for (const job of this.jobs.values()) if (job.status === "running" && sameAskSlot(job.owner, input.owner)) this.stop(job.id);
		const now = Date.now();
		const job = createAskJob({
			id: newAskJobId(now),
			...input
		}, now);
		this.jobs.set(job.id, job);
		this.aborts.set(job.id, new AbortController());
		await this.persist();
		this.run(job.id);
		return askJobSummary(job);
	}
	/**
	* Drive one job to its terminal state (never throws).
	*
	* Reads the job from the map each step rather than closing over a stale value:
	* `stop` and `update` both replace the stored object.
	*/
	async run(jobId) {
		const controller = this.aborts.get(jobId);
		let job = this.jobs.get(jobId);
		if (controller === void 0 || job === void 0) return;
		try {
			for await (const delta of this.llm.streamAsk(job.request, controller.signal, (note) => {
				const current = this.jobs.get(jobId);
				if (current === void 0 || current.status !== "running") return;
				const next = applyAskNote(current, note, Date.now());
				this.update(next, {
					kind: "note",
					seq: next.seq,
					note
				});
			}, (text) => {
				const current = this.jobs.get(jobId);
				if (current === void 0 || current.status !== "running") return;
				const next = appendAskReasoning(current, text, Date.now());
				this.update(next, {
					kind: "reasoning",
					seq: next.seq,
					text
				});
			})) {
				const current = this.jobs.get(jobId);
				if (current === void 0 || current.status !== "running") return;
				const next = appendAskText(current, delta, Date.now());
				this.update(next, {
					kind: "delta",
					seq: next.seq,
					text: delta
				});
			}
			const current = this.jobs.get(jobId);
			if (current === void 0 || current.status !== "running") return;
			job = controller.signal.aborted ? settleAskJob(current, { status: "stopped" }, Date.now()) : settleAskJob(current, { status: "done" }, Date.now());
			this.update(job, controller.signal.aborted ? {
				kind: "stopped",
				seq: job.seq
			} : {
				kind: "done",
				seq: job.seq
			});
		} catch (error) {
			const current = this.jobs.get(jobId);
			if (current !== void 0 && current.status === "running") {
				job = controller.signal.aborted ? settleAskJob(current, { status: "stopped" }, Date.now()) : settleAskJob(current, {
					status: "error",
					message: error instanceof Error ? error.message : String(error)
				}, Date.now());
				this.update(job, controller.signal.aborted ? {
					kind: "stopped",
					seq: job.seq
				} : {
					kind: "error",
					seq: job.seq,
					message: job.error ?? "generation failed"
				});
			}
		} finally {
			this.aborts.delete(jobId);
			const settled = this.jobs.get(jobId);
			await this.persist();
			if (settled !== void 0 && this.hooks.onSettled !== void 0) try {
				await this.hooks.onSettled(settled);
			} catch (error) {
				console.error("[dsh-reader] ask-job settled hook failed", error);
			}
		}
	}
	/**
	* Watch one run: the accumulated output first, then live frames.
	*
	* The first frame is always the full text so far, so a subscriber that arrives
	* mid-answer (or after it finished) needs no delta log to catch up. Returns
	* `null` for an unknown job (evicted, or the host restarted) so the caller can
	* report that instead of waiting forever.
	*/
	subscribe(jobId, listener) {
		const job = this.jobs.get(jobId);
		if (job === void 0) return null;
		listener({
			kind: "text",
			seq: job.seq,
			text: job.text,
			reasoning: job.reasoning
		});
		if (job.status !== "running") {
			listener(job.status === "done" ? {
				kind: "done",
				seq: job.seq
			} : job.status === "stopped" ? {
				kind: "stopped",
				seq: job.seq
			} : {
				kind: "error",
				seq: job.seq,
				message: job.error ?? "generation failed"
			});
			return () => {};
		}
		const set = this.listeners.get(jobId) ?? /* @__PURE__ */ new Set();
		set.add(listener);
		this.listeners.set(jobId, set);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.listeners.delete(jobId);
		};
	}
	/** One job's current state (null when unknown). */
	get(jobId) {
		return this.jobs.get(jobId) ?? null;
	}
	/** The workspace's runs, newest first (the panel resumes from this). */
	list(cwd) {
		return [...this.jobs.values()].filter((job) => job.cwd === cwd).sort((a, b) => b.updatedAt - a.updatedAt).map(askJobSummary);
	}
	/** Abort a run. Returns whether anything was still running. */
	stop(jobId) {
		const controller = this.aborts.get(jobId);
		const job = this.jobs.get(jobId);
		if (controller === void 0 || job === void 0 || job.status !== "running") return false;
		controller.abort();
		return true;
	}
	/**
	* Resolve once every queued store write has landed.
	*
	* For callers that need the disk to be current before acting — tests tearing
	* the store directory down, or a shutdown path that wants the verdicts on
	* disk without waiting on a timer.
	*/
	async whenIdle() {
		await this.writeChain;
	}
	/** How many runs are in flight (the toolbar badge). */
	runningCount() {
		let count = 0;
		for (const job of this.jobs.values()) if (job.status === "running") count += 1;
		return count;
	}
};
/** Index of the largest "scope" turn, or -1 when there is none. */
function findHeaviestScope(turns) {
	let best = -1;
	let bestLen = 0;
	for (let i = 0; i < turns.length; i += 1) {
		if (turns[i].kind !== "scope") continue;
		if (turns[i].text.length > bestLen) {
			bestLen = turns[i].text.length;
			best = i;
		}
	}
	return best;
}
/**
* Keep only the tail of a thread when it would exceed the budget: the source
* quote turns are dropped first (heaviest, least needed for follow-ups), then
* the oldest turns — always keeping the recent Q/A rounds so a follow-up asked
* months later still has context. Returns the input unchanged when it fits.
*/
function trimThread(thread) {
	let turns = [...thread.turns];
	const total = () => turns.reduce((sum, turn) => sum + turn.text.length, 0);
	if (turns.length > 200 || total() > 2e6) {
		while (turns.length > 0) {
			if (total() <= 2e6) break;
			const scopeIdx = findHeaviestScope(turns);
			if (scopeIdx !== -1) {
				turns.splice(scopeIdx, 1);
				continue;
			}
			turns.shift();
		}
		while (turns.length > 200) turns.shift();
	}
	return turns.length === thread.turns.length ? thread : {
		...thread,
		turns
	};
}
/** Parse one stored turn; malformed entries → null. */
function parseTurn(item) {
	if (typeof item !== "object" || item === null) return null;
	const t = item;
	if (typeof t.id !== "string") return null;
	if (t.kind !== "scope" && t.kind !== "question" && t.kind !== "answer") return null;
	if (typeof t.text !== "string") return null;
	return {
		id: t.id,
		kind: t.kind,
		text: t.text
	};
}
/**
* Parse one stored thread; malformed / wrong shape → null. `fallbackId` is the
* map key the thread was stored under — a legacy file has no `id` field, and its
* key (the document path) is adopted as the id so old archives keep working.
*/
function parseThread(value, fallbackId = "") {
	if (typeof value !== "object" || value === null) return null;
	const parsed = value;
	if (typeof parsed.selected !== "string" || parsed.selected === "") return null;
	if (!Array.isArray(parsed.turns)) return null;
	const stored = typeof parsed.id === "string" && parsed.id !== "" ? parsed.id : fallbackId;
	if (stored === "") return null;
	const turns = [];
	for (const item of parsed.turns) {
		const turn = parseTurn(item);
		if (turn !== null) turns.push(turn);
	}
	return {
		id: stored,
		root: typeof parsed.root === "string" ? parsed.root : "",
		selected: parsed.selected,
		modelKey: typeof parsed.modelKey === "string" ? parsed.modelKey : "",
		targetLang: parsed.targetLang === "en" ? "en" : "zh",
		turns,
		...typeof parsed.reasoningEffort === "string" && parsed.reasoningEffort !== "" ? { reasoningEffort: parsed.reasoningEffort } : {},
		...typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? { updatedAt: parsed.updatedAt } : {},
		...typeof parsed.title === "string" && parsed.title !== "" ? { title: parsed.title } : {}
	};
}
/** Parse the persisted chat file; unreadable / malformed → an empty file. */
function parseChatFile(raw) {
	if (raw === null || raw === "") return { threads: {} };
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || typeof parsed.threads !== "object" || parsed.threads === null) return { threads: {} };
		const threads = {};
		for (const [key, value] of Object.entries(parsed.threads)) {
			const thread = parseThread(value, key);
			if (thread !== null) threads[thread.id] = thread;
		}
		return { threads };
	} catch {
		return { threads: {} };
	}
}
/**
* Insert or replace one thread (by id), enforcing both caps: the per-document
* cap and the per-workspace cap drop the least recently updated entries. Pure.
*/
function upsertThread(file, thread, nowMs) {
	const next = {
		...thread,
		updatedAt: nowMs
	};
	const threads = {
		...file.threads,
		[thread.id]: next
	};
	const dropOldest = (candidates, keep) => {
		if (candidates.length <= keep) return;
		candidates.sort((a, b) => (threads[a]?.updatedAt ?? 0) - (threads[b]?.updatedAt ?? 0)).slice(0, candidates.length - keep).forEach((stale) => {
			delete threads[stale];
		});
	};
	dropOldest(Object.keys(threads).filter((id) => threads[id]?.selected === thread.selected), 50);
	dropOldest(Object.keys(threads), 500);
	return { threads };
}
/** Remove one thread by id; returns the next file and whether it existed. */
function removeThread(file, id) {
	if (file.threads[id] === void 0) return {
		file,
		removed: false
	};
	const threads = { ...file.threads };
	delete threads[id];
	return {
		file: { threads },
		removed: true
	};
}
/** Remove every thread of one document; returns the next file and the count. */
function removeThreadsForDocument(file, selected) {
	const threads = { ...file.threads };
	let removed = 0;
	for (const [id, thread] of Object.entries(threads)) {
		if (thread.selected !== selected) continue;
		delete threads[id];
		removed += 1;
	}
	return removed === 0 ? {
		file,
		removed: 0
	} : {
		file: { threads },
		removed
	};
}
/** Every thread, or only one document's, most recently updated first. */
function listThreads(file, selected) {
	const all = Object.values(file.threads);
	return (selected === void 0 ? all : all.filter((thread) => thread.selected === selected)).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}
//#endregion
//#region src/host/atomic.ts
/**
* Shared atomic JSON persistence for the reader's small per-workspace state
* files (progress / readtime / glossary / chats / …).
*
* Why this exists: a bare `fs.writeFile` can leave a half-written file when the
* process dies mid-write (or when the disk fills), and two concurrent updates
* read-modify-write on the same file can drop each other's changes. Both are
* silent — the next load just reads an empty store or loses a patch. Annotate
* has done temp-file + rename since the beginning; the small JSON stores did
* not. `writeJsonFile` gives them the same guarantee, and the optional
* `mutation` helper serialises read-modify-write cycles per file so two
* in-flight updates cannot interleave.
* @module dsh-reader/host/atomic
*/
/** Atomically replace `file` with `bytes` (temp file in the same dir + rename). */
async function atomicWrite$2(file, bytes) {
	const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
	try {
		await promises.writeFile(tmp, bytes);
		await promises.rename(tmp, file);
	} catch (error) {
		await promises.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}
/** Atomically write JSON (UTF-8) to a state file, creating parent dirs. */
async function writeJsonFile(file, value) {
	await promises.mkdir(path.dirname(file), { recursive: true });
	await atomicWrite$2(file, new TextEncoder().encode(JSON.stringify(value)));
}
/** Best-effort read of one JSON state file (null when missing or corrupt). */
async function readJsonFile(file) {
	try {
		const raw = await promises.readFile(file, "utf8");
		return JSON.parse(raw);
	} catch {
		return null;
	}
}
/**
* A tiny per-file mutex so read-modify-write cycles on the same state file
* cannot interleave: two concurrent `update`s queue and run one after the
* other, each starting from the previous one's result. Contention on these
* small files is rare; the serialisation only ever costs one microtask.
*/
const chains = /* @__PURE__ */ new Map();
/** Run `mutate` against the file's current content, serialised per file. */
function serializeWrite(file, mutate) {
	const tracked = (chains.get(file) ?? Promise.resolve()).then(mutate, mutate).finally(() => {
		if (chains.get(file) === tracked) chains.delete(file);
	});
	chains.set(file, tracked);
	return tracked;
}
//#endregion
//#region src/host/chats.ts
/**
* Per-workspace chat-history store: every AI ask thread is kept long-term so a
* conversation can be resumed in a later session (or a later day), and a
* document may own several threads at once (a long survey thread plus a focused
* one on a single equation, say). Records live in
* `~/.dsh/storages/dsh-reader/chats-<hash>.json` — isolated per workspace, the
* same scheme as progress / readtime / glossary, and durable across browser
* cache clears and browsers (unlike the localStorage cache the client keeps as
* an instant-fallback mirror).
* @module dsh-reader/host/chats
*/
/** Workspace-gated chat-history store (many threads per document). */
var ChatService = class {
	gate;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param storageDir - directory holding the per-root JSON files.
	*/
	constructor(gate, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.storageDir = storageDir;
	}
	chatsPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `chats-${hash}.json`);
	}
	async load(canonicalCwd) {
		try {
			return parseChatFile(await promises.readFile(this.chatsPath(canonicalCwd), "utf8"));
		} catch {
			return { threads: {} };
		}
	}
	save(canonicalCwd, file) {
		return writeJsonFile(this.chatsPath(canonicalCwd), file).catch(() => {});
	}
	/** Run one read-modify-write cycle serialised against this workspace's file. */
	update(canonicalCwd, mutate) {
		return serializeWrite(this.chatsPath(canonicalCwd), async () => {
			const { file, out } = mutate(await this.load(canonicalCwd));
			await this.save(canonicalCwd, file);
			return out;
		});
	}
	/**
	* Stored threads of one workspace, most recently updated first. With
	* `selected` given, only that document's threads are returned — which is what
	* the sidebar shows while a paper is open.
	*/
	async list(cwd, selected) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return [];
		return listThreads(await this.load(verdict.canonical), selected);
	}
	/** One thread by id, or null when there is none. */
	async get(cwd, id) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || id === "") return null;
		return (await this.load(verdict.canonical)).threads[id] ?? null;
	}
	/**
	* Insert or replace one thread (keyed by its own id, so a document may own
	* many). An empty thread (no turns) is a no-op that still clears an existing
	* record, so "delete this thread" leaves nothing behind.
	*/
	async put(cwd, thread) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || thread.selected === "" || thread.id === "") return null;
		const root = thread.root !== "" ? thread.root : verdict.canonical;
		return this.update(verdict.canonical, (file) => {
			if (thread.turns.length === 0) {
				const { file: next } = removeThread(file, thread.id);
				return {
					file: next,
					out: null
				};
			}
			const next = upsertThread(file, trimThread({
				...thread,
				root
			}), Date.now());
			return {
				file: next,
				out: next.threads[thread.id] ?? null
			};
		});
	}
	/** Rename one thread; returns the updated record or null. */
	async rename(cwd, id, title) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || id === "") return null;
		return this.update(verdict.canonical, (file) => {
			const existing = file.threads[id];
			if (existing === void 0) return {
				file,
				out: null
			};
			const next = upsertThread(file, {
				...existing,
				title: title.trim()
			}, existing.updatedAt ?? Date.now());
			return {
				file: next,
				out: next.threads[id] ?? null
			};
		});
	}
	/** Drop one thread by id; returns whether one existed. */
	async remove(cwd, id) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || id === "") return false;
		return this.update(verdict.canonical, (file) => {
			const { file: next, removed } = removeThread(file, id);
			return {
				file: next,
				out: removed
			};
		});
	}
	/** Drop every thread of one document; returns how many were removed. */
	async removeForDocument(cwd, selected) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || selected === "") return 0;
		return this.update(verdict.canonical, (file) => {
			const { file: next, removed } = removeThreadsForDocument(file, selected);
			return {
				file: next,
				out: removed
			};
		});
	}
};
//#endregion
//#region src/core/references.ts
/** Reference-section heading lines (case-insensitive, trimmed). */
const REF_HEADINGS = [
	"references",
	"references:",
	"bibliography",
	"bibliography:",
	"references [1]",
	"参考文献",
	"参考⽂献",
	"references and notes [1]"
];
/**
* Find the index just past the references-section heading, or -1 when no
* heading is present or the heading sits in the first third of the text
* (a paper that lists "References" mid-document usually means a citation-style
* heading, not the end-of-paper list — we still accept it as a fallback).
*/
function findReferencesStart(text) {
	const lines = text.split("\n");
	let fallback = -1;
	for (let index = 0; index < lines.length; index += 1) {
		const lower = lines[index].trim().toLowerCase();
		if (REF_HEADINGS.some((heading) => heading === lower)) {
			const at = lines.slice(0, index + 1).join("\n").length;
			if (index > lines.length * .4) return at + (index < lines.length - 1 ? 1 : 0);
			if (fallback === -1) fallback = at + 1;
		}
	}
	return fallback;
}
/**
* Locate where a numbered reference list *likely* begins when no standard
* heading is found — the first line that opens a *bracketed* numbered entry
* (`[1]`). Used as a fallback for scanned / oddly-structured PDFs whose list
* has no "References" title. Deliberately avoids bare `1.` / `1)` markers:
* body text routinely opens "1) Introduction"-style subsection headings, but
* a real reference list is almost always `[n]`-bracketed. Returns the byte
* index right before that line, or -1 when nothing reference-like is present.
*/
function findReferenceLikeStart(text) {
	const lines = text.split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const trimmed = lines[index].trim();
		if (trimmed === "") continue;
		if (/^\[\d{1,3}\]/.test(trimmed)) return lines.slice(0, index).join("\n").length + (index > 0 ? 1 : 0);
	}
	return -1;
}
/** Whether a line opens a numbered reference entry. */
function isEntryStart(line) {
	const trimmed = line.trim();
	return /^\[\d{1,3}\]/.test(trimmed) || /^\d{1,3}\.\s+\S/.test(trimmed) || /^\d{1,3}\)\s+\S/.test(trimmed);
}
/**
* Whether a line opens an UNNUMBERED reference entry.
*
* AAAI / ACM / NeurIPS author-year style prints no ordinal at all:
*
*   Beyer, L., Steiner, A., Pinto, A. S., …, et al. Paligemma: A versatile 3b
*   vlm for transfer. arXiv preprint arXiv:2407.07726, 2024.
*   Chen, K.; Long, Y.; and Shang, M. 2026. PIPHEN: Physical Interaction …
*
* `isEntryStart` only knows ordinals, so a whole bibliography of this shape
* splits into zero entries — five of the thirteen papers in the reference
* library were in exactly this style and contributed no citation edges at all.
*
* The signal is deliberately narrow: an author list (`Surname, Initials`) at the
* start of the line, followed within the line by a 4-digit year or a `;`/`,` list
* separator. Body prose almost never begins that way, and a wrapped line of a
* previous entry starts with the continuation of a sentence, not a surname-comma.
*/
function isUnnumberedEntryStart(line) {
	const trimmed = line.trim();
	if (trimmed === "") return false;
	if (isEntryStart(trimmed)) return false;
	if (!/^[A-Z][\p{L}'’\-]+(?:\s+[A-Z][\p{L}'’\-]+){0,2},\s+\p{Lu}\./u.test(trimmed)) return false;
	return /(?:19|20)\d{2}/.test(trimmed) || /[;,]/.test(trimmed.slice(trimmed.indexOf(",") + 1));
}
/** Strip a leading numbered marker ('[3]', '12.', '7)') from an entry. */
function stripEntryMarker(raw) {
	const bracket = /^\s*\[\d{1,3}\]\s*/.exec(raw);
	if (bracket !== null) return raw.slice(bracket[0].length);
	const dot = /^\s*\d{1,3}([\.\)])\s*/.exec(raw);
	if (dot !== null) return raw.slice(dot[0].length);
	return raw;
}
/**
* Split a references segment into raw entry strings, one per reference.
*
* Handles both shapes:
*   - numbered (`[1] …`, `1. …`, `1) …`) — the original behaviour;
*   - unnumbered author-year (`Chen, K.; Long, Y. 2026. Title.`) — when the
*     segment contains no ordinal entry head at all, entry heads are recognised
*     by `isUnnumberedEntryStart` instead. Choosing the mode per segment (rather
*     than mixing both) keeps a numbered list from being re-split on surnames.
*
* Consecutive lines of one entry are joined (a hanging-indent style entry keeps
* its wrapped lines). Lines before the first entry head (e.g. a "References"
* heading that survived slicing) are skipped.
*/
function splitReferenceEntries(segment, limit = 1e3) {
	const lines = segment.split("\n");
	const isHead = lines.some((line) => isEntryStart(line)) ? isEntryStart : isUnnumberedEntryStart;
	const entries = [];
	let current = [];
	let started = false;
	let finished = false;
	const flush = () => {
		if (current.length === 0) return;
		entries.push(current.join(" ").replace(/\s+/g, " ").trim());
		current = [];
	};
	for (const line of lines) {
		if (finished) break;
		if (isHead(line)) {
			started = true;
			flush();
		} else if (!started || line.trim() === "") continue;
		if (entries.length >= limit) {
			finished = true;
			break;
		}
		current.push(line.replace(/^\s+/, ""));
	}
	flush();
	return entries;
}
/**
* Split "Author. Title." at the first period-space whose preceding token is a
* real word (not a single-letter initial "J. "). Returns '' when no such
* boundary exists — e.g. "K. Lee. Deep touch." splits at "Lee.", not "K.".
*/
function splitAtRealSentence(raw) {
	let index = 0;
	while (index < raw.length) {
		const dot = raw.indexOf(".", index);
		if (dot < 0) break;
		if (dot < raw.length - 1 && !/\s/.test(raw[dot + 1])) {
			index = dot + 1;
			continue;
		}
		let tokenStart = dot - 1;
		while (tokenStart >= 0 && /[^\s.]+/.test(raw[tokenStart] ?? "")) tokenStart -= 1;
		if (dot - (tokenStart + 1) >= 2) return {
			head: raw.slice(0, dot + 1).trim(),
			rest: raw.slice(dot + 1).trim()
		};
		index = dot + 1;
	}
	return {
		head: "",
		rest: raw.trim()
	};
}
/** Strip a leading label like "van der Waals, J." author-name seps later. */
function firstField(raw) {
	const split = splitAtRealSentence(raw);
	if (split.head === "" || split.rest === "") return raw;
	return split.head.replace(/\.$/, "");
}
/**
* Best-effort field extraction from one reference raw string:
*   [n] Authors. "Title." Venue, vol, pp, Year.
*   [n] Authors, "Title", Venue, Year.                 (quoted title)
*   [n] Authors. Title. Venue... Year                  (unquoted)
* The quoted-title heuristic is the most reliable; otherwise the title is the
* first sentence after the authors.
*/
function parseReferenceEntry(raw, index) {
	const cleaned = stripEntryMarker(raw).replace(/\s+/g, " ").trim();
	if (cleaned === "") return {
		index,
		raw: cleaned,
		title: "",
		authors: "",
		year: "",
		venue: ""
	};
	let title = "";
	let authors = "";
	let year = "";
	let venue = "";
	const yearMatch = /(?:19|20)\d{2}/.exec(cleaned);
	if (yearMatch !== null) year = yearMatch[0];
	const quote = /^(.+?)[,.\s]*"([^"]{4,})"[,.\s]*(.*)$/.exec(cleaned) ?? /^(.+?)[,.\s]*'([^']{4,})'[,.\s]*(.*)$/.exec(cleaned);
	if (quote !== null) {
		authors = quote[1].replace(/[,.\s]+$/, "").trim();
		title = quote[2].replace(/\.$/, "").trim();
		const tail = quote[3].trim();
		const venueMatch = /^([^.]+?)(?:[,.]|(?:vol|pp|no|edition|thesis)[\s.])/i.exec(tail);
		venue = venueMatch === null || venueMatch[1].trim() === "" ? firstField(tail) : venueMatch[1].trim();
		return {
			index,
			raw: cleaned,
			title,
			authors,
			year,
			venue
		};
	}
	const split = splitAtRealSentence(cleaned);
	if (split.head !== "" && split.rest !== "") {
		authors = split.head.replace(/\.$/, "").trim();
		const rest = split.rest;
		const lastYear = [...rest.matchAll(/(?:19|20)\d{2}(?!\d)/g)].pop();
		if (lastYear !== void 0 && lastYear.index !== void 0) {
			const beforeYear = rest.slice(0, lastYear.index).trim();
			const titleSplit = splitAtRealSentence(beforeYear);
			if (titleSplit.head !== "" && titleSplit.rest !== "") {
				title = titleSplit.head.replace(/\.$/, "").trim();
				venue = `${titleSplit.rest} ${rest.slice(lastYear.index)}`.replace(/\s+/g, " ").trim();
			} else {
				title = beforeYear.replace(/\.$/, "").trim();
				venue = rest.slice(lastYear.index).trim();
			}
		} else {
			const titleSplit = splitAtRealSentence(rest);
			if (titleSplit.head !== "" && titleSplit.rest !== "") {
				title = titleSplit.head.replace(/\.$/, "").trim();
				venue = firstField(titleSplit.rest);
			} else title = rest;
		}
		return {
			index,
			raw: cleaned,
			title,
			authors,
			year,
			venue
		};
	}
	return {
		index,
		raw: cleaned,
		title,
		authors,
		year,
		venue
	};
}
/** A minimal fingerprint for matching a reference against an in-library title. */
function normalizeTitle(title) {
	return title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ").replace(/\s+/g, " ").trim();
}
/** arXiv id embedded in a reference body, when present ('' otherwise). */
function arxivIdIn(raw) {
	const id = /(?:abs|pdf)\/(\d{4}\.\d{4,5})\b/.exec(raw) ?? /\barXiv:\s*(\d{4}\.\d{4,5})\b/i.exec(raw);
	return id === null ? "" : id[1];
}
//#endregion
//#region src/core/citations.ts
/**
* Citation-graph pure helpers (shared): match each library paper's reference
* list against the other in-library papers' titles (no external API — the
* ["who cites whom"] data comes straight from the PDF reference text), and lay
* the resulting graph out on a circle for the SVG panel.
*
* Titles come from FILE NAMES (paper-inbox convention:
* `force-guided-tactile-world-model-2606.11184v1.pdf`), while references print
* the human title. `citeTitleFingerprint` bridges the two — it drops the arXiv
* id tail a file name carries but a citation never does, then applies
* `normalizeTitle`. Matching also accepts a long-enough title PREFIX, because
* the paper-inbox name truncates long titles. Both corrections are needed: with
* only the old containment test, every edge of a paper-inbox library was
* silently dropped (the panel showed N nodes and 0 edges).
*
* Everything here is pure — unit-testable.
* @module dsh-reader/core/citations
*/
/** Minimum normalized title length before a match counts (reject noise). */
const MIN_MATCH_LEN = 8;
/**
* Minimum characters a *title prefix* must cover before it counts as a match.
*
* Titles here come from paper-inbox file names, which truncate long titles
* (`learning-physical-interaction-a-survey-of-2608.07558v1`), so the
* fingerprint can be a strict prefix of the title printed in the reference.
* A short floor keeps a generic two-word title from matching half the
* bibliography.
*/
const MIN_PREFIX_LEN = 24;
/** Minimum words in a matched title prefix (same guard, word-count side). */
const MIN_PREFIX_TOKENS = 3;
/** arXiv-id tail of a paper-inbox file name: "…-2606.11184v1". */
const ARXIV_TAIL = /[-_\s]*\d{4}\.\d{4,5}(?:v\d+)?$/i;
/**
* The fingerprint used to match a library paper against citation strings.
*
* Two normalizations on top of `normalizeTitle`: the paper-inbox arXiv id tail
* is dropped (a reference prints "arXiv 2026", never "2606.11184v1"), and the
* remaining punctuation/hyphen noise is folded to spaces.
*
* Without the id strip the file-name title can *never* be contained in a real
* reference — which is exactly why every edge of a paper-inbox library came out
* empty (the id sits at the end of the file name, so the containment test could
* not hold at either end).
*/
function citeTitleFingerprint(title) {
	return normalizeTitle(title.replace(ARXIV_TAIL, ""));
}
/** Whether a reference block appears to cite a given paper title. */
function referenceCitesPaper(reference, title) {
	const ref = normalizeTitle(reference);
	const paper = citeTitleFingerprint(title);
	if (ref === "" || paper === "") return false;
	if (paper.length < MIN_MATCH_LEN) return false;
	if (ref.includes(paper)) return true;
	if (ref.length >= MIN_PREFIX_LEN && paper.includes(ref)) return true;
	const tokens = paper.split(" ");
	for (let count = tokens.length - 1; count >= MIN_PREFIX_TOKENS; count -= 1) {
		const prefix = tokens.slice(0, count).join(" ");
		if (prefix.length < MIN_PREFIX_LEN) break;
		if (ref.includes(prefix)) return true;
	}
	return false;
}
/**
* Build the citation graph: an edge source→target for every paper whose
* reference list cites another in-library paper's title. The `via` snippet is
* the matching reference text (trimmed) for the tooltip.
*/
function buildCitationGraph(papersWithRefs) {
	const byTitle = /* @__PURE__ */ new Map();
	for (const { paper } of papersWithRefs) {
		const key = citeTitleFingerprint(paper.title);
		const list = byTitle.get(key);
		if (list === void 0) byTitle.set(key, [paper]);
		else list.push(paper);
	}
	const edges = [];
	for (const { paper, refs } of papersWithRefs) for (const reference of refs) {
		if (normalizeTitle(reference) === "") continue;
		for (const targets of byTitle.values()) {
			if (targets.length === 1 && targets[0]?.rel === paper.rel) continue;
			for (const target of targets) {
				if (target.rel === paper.rel) continue;
				if (referenceCitesPaper(reference, target.title)) edges.push({
					source: paper.rel,
					target: target.rel,
					via: reference.slice(0, 120)
				});
			}
		}
	}
	const seen = /* @__PURE__ */ new Set();
	const unique = edges.filter((edge) => {
		const key = `${edge.source}\u0000${edge.target}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return {
		papers: papersWithRefs.map((item) => item.paper),
		edges: unique
	};
}
/**
* Reverse-derived “cited-by” list of one target paper from the whole-library
* graph: every edge whose `target` is the given rel, with its source resolved
* to a paper. Deterministic order (respects the graph's edge order, deduped).
*/
function citedByFromGraph(graph, rel) {
	const titleByRel = new Map(graph.papers.map((paper) => [paper.rel, paper.title]));
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const edge of graph.edges) {
		if (edge.target !== rel) continue;
		if (seen.has(edge.source)) continue;
		seen.add(edge.source);
		out.push({
			rel: edge.source,
			title: titleByRel.get(edge.source) ?? edge.source,
			via: edge.via
		});
	}
	return out;
}
/** OpenAlex work-lookup endpoint parameter kept in one place. */
const OPENALEX_WORKS$1 = "https://api.openalex.org/works";
/** Build the OpenAlex title-search URL (works/works) for locating a work. */
function openAlexWorkSearchUrl(title) {
	const url = new URL(OPENALEX_WORKS$1);
	url.searchParams.set("search", title.trim());
	url.searchParams.set("per-page", "1");
	url.searchParams.set("select", "id,title,doi,cited_by_count,publication_year");
	return url.toString();
}
/** Build the OpenAlex cited-by URL (who cites the given OpenAlex work id). */
function openAlexCitedByUrl(workId, perPage = 50) {
	const url = new URL(OPENALEX_WORKS$1);
	url.searchParams.set("filter", `cites:${workId}`);
	url.searchParams.set("per-page", String(perPage));
	url.searchParams.set("sort", "cited_by_count:desc");
	url.searchParams.set("select", "id,title,doi,cited_by_count,publication_year");
	return url.toString();
}
/** Extract the OpenAlex work id (the final `W…` token of its url). */
function openalexWorkId(url) {
	if (typeof url !== "string") return "";
	const match = /(?:openalex\.org\/works\/|openalex\.org\/)(W\d+)$/.exec(url);
	return match === null ? "" : match[1];
}
/** Best-effort doi.org link from a work's DOI field. */
function openalexDoi(doi) {
	if (typeof doi !== "string" || !doi.startsWith("https://doi.org/")) return "";
	return doi;
}
/** Coerce one OpenAlex work result into a CitedByOnlineItem. */
function parseOpenAlexWork(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	return {
		openalexId: openalexWorkId(record.id),
		title: typeof record.title === "string" ? record.title : "",
		year: typeof record.publication_year === "number" ? String(record.publication_year) : "",
		citedByCount: typeof record.cited_by_count === "number" ? String(record.cited_by_count) : "",
		doi: openalexDoi(record.doi),
		url: typeof record.id === "string" ? record.id : ""
	};
}
/** Parse an OpenAlex works JSON payload into a list of citing articles. */
function parseOpenAlexCitedBy(json) {
	const payload = typeof json === "object" && json !== null ? json : {};
	if (!Array.isArray(payload.results)) return [];
	return payload.results.map(parseOpenAlexWork).filter((item) => item.title !== "");
}
/**
* Locate a work on OpenAlex by searching its title: returns the top hit when
* its normalized title is contained in (or contains a long-enough prefix of)
* the query — a confidence check so a wrong top-1 never masquerades as the
* paper. Returns null when nothing plausibly matches.
*/
function matchOpenAlexWork(json, query) {
	const payload = typeof json === "object" && json !== null ? json : {};
	if (!Array.isArray(payload.results) || payload.results.length === 0) return null;
	const top = parseOpenAlexWork(payload.results[0]);
	if (top.title === "") return null;
	const a = normalizeTitle(query);
	const b = normalizeTitle(top.title);
	if (a === "" || b === "") return null;
	const long = Math.max(a.length, b.length);
	if (a.includes(b) || b.includes(a) || long >= MIN_MATCH_LEN && (a.startsWith(b.slice(0, MIN_MATCH_LEN)) || b.startsWith(a.slice(0, MIN_MATCH_LEN)))) return top;
	return null;
}
//#endregion
//#region src/host/cited-by.ts
const fail$10 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$10 = (value) => ({
	ok: true,
	value
});
/** How long an OpenAlex call may take before we give up. */
const OPENALEX_TIMEOUT_MS = 12e3;
/**
* Workspace-gated cited-by service: in-library reverse citations (free) plus
* an optional OpenAlex lookup for the open web.
*/
var CitedByService = class {
	gate;
	citations;
	fetchImpl;
	constructor(gate, citations, fetchImpl = fetch) {
		this.gate = gate;
		this.citations = citations;
		this.fetchImpl = fetchImpl;
	}
	/** Who in the library cites the given PDF (free; reuse of the citation graph). */
	async library(cwd, rel) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$10(verdict.error.code, verdict.error.message);
		const graph = await this.citations.build(cwd);
		if (!graph.ok) return fail$10(graph.error.code, graph.error.message);
		return ok$10({ items: citedByFromGraph(graph.value, rel) });
	}
	/** Who cites the title on the open web (OpenAlex; network call). */
	async online(cwd, title) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$10(verdict.error.code, verdict.error.message);
		const query = title.trim();
		if (query === "") return fail$10("internal", "empty title");
		const searchUrl = openAlexWorkSearchUrl(query);
		let located = null;
		try {
			const searchResponse = await this.fetchImpl(searchUrl, { signal: AbortSignal.timeout(OPENALEX_TIMEOUT_MS) });
			if (!searchResponse.ok) return fail$10("internal", `openalex search ${searchResponse.status}`);
			located = matchOpenAlexWork(await searchResponse.json(), query);
		} catch (error) {
			return fail$10("internal", error instanceof Error ? error.message : String(error));
		}
		if (located === null || located.openalexId === "") return ok$10({
			located: null,
			items: []
		});
		try {
			const citedResponse = await this.fetchImpl(openAlexCitedByUrl(located.openalexId), { signal: AbortSignal.timeout(OPENALEX_TIMEOUT_MS) });
			if (!citedResponse.ok) return fail$10("internal", `openalex cited-by ${citedResponse.status}`);
			return ok$10({
				located,
				items: parseOpenAlexCitedBy(await citedResponse.json())
			});
		} catch (error) {
			return fail$10("internal", error instanceof Error ? error.message : String(error));
		}
	}
};
//#endregion
//#region src/host/citations.ts
/**
* Citation graph service: walks every PDF in the workspace library, extracts
* each one's reference list (the same ReferencesService the references panel
* uses), and matches references against the other in-library papers' titles
* to draw a "who cites whom" graph. No network calls — the data comes straight
* from the PDF reference text (feature F).
* @module dsh-reader/host/citations
*/
const fail$9 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$9 = (value) => ({
	ok: true,
	value
});
/**
* How many PDFs are parsed at once while building the graph.
*
* pdf.js extraction is CPU-bound in this process, so an unbounded fan-out just
* thrashes; four keeps every core busy on a laptop without starving the event
* loop that has to keep serving the rest of the UI.
*/
const PARSE_CONCURRENCY = 4;
/** Lowercased extension of a path. */
function extOf$3(path) {
	const base = path.split("/").pop() ?? path;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
/** Basename without extension. */
function titleOf$1(path) {
	return (path.split("/").pop() ?? path).replace(/\.pdf$/i, "");
}
/**
* Workspace-gated citation graph.
*/
var CitationService = class {
	gate;
	references;
	constructor(gate, references) {
		this.gate = gate;
		this.references = references;
	}
	/** Recursively list every PDF under a library root. */
	async walkPdfs(libDir) {
		const out = [];
		const visit = async (dirAbs, relPrefix) => {
			let dirents = [];
			try {
				dirents = await promises.readdir(dirAbs, { withFileTypes: true });
			} catch {
				return;
			}
			for (const dirent of dirents) {
				if (dirent.name.startsWith(".trash")) continue;
				const rel = relPrefix === "" ? dirent.name : `${relPrefix}/${dirent.name}`;
				const abs = path.join(dirAbs, dirent.name);
				if (dirent.isDirectory()) {
					await visit(abs, rel);
					continue;
				}
				if (dirent.isFile() && extOf$3(dirent.name) === "pdf") out.push(rel);
			}
		};
		await visit(libDir, "");
		return out;
	}
	/** Build the whole-library citation graph (best-effort per PDF). */
	async build(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$9(verdict.error.code, verdict.error.message);
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const rels = await this.walkPdfs(libDir);
		const slots = new Array(rels.length);
		let cursor = 0;
		const worker = async () => {
			while (true) {
				const index = cursor;
				cursor += 1;
				if (index >= rels.length) return;
				const rel = rels[index];
				const paper = {
					rel,
					title: titleOf$1(rel)
				};
				try {
					const extracted = await this.references.extract(cwd, rel);
					if (extracted.ok) slots[index] = {
						paper,
						refs: extracted.value.entries.map((entry) => entry.raw).filter((ref) => ref !== "")
					};
					else slots[index] = {
						paper,
						refs: []
					};
				} catch {
					slots[index] = {
						paper,
						refs: []
					};
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(PARSE_CONCURRENCY, rels.length) }, worker));
		const papersWithRefs = slots.filter((slot) => slot !== void 0);
		return ok$9(buildCitationGraph(papersWithRefs));
	}
};
//#endregion
//#region src/core/knowledge.ts
/** The directory the generated knowledge-base file lives in. */
const KNOWLEDGE_DIR = "知识库";
/** Which statuses count as "read" for the KB ask mode. */
function isReadStatus(status) {
	return status === "reading" || status === "done";
}
/** The directory part of a rel path ('' at the library root). */
function dirOf(rel) {
	const index = rel.lastIndexOf("/");
	return index > 0 ? rel.slice(0, index) : "";
}
/** Basename without a .pdf / .md extension (the pairing key). */
function baseOf(name) {
	return name.replace(/\.(pdf|md)$/i, "");
}
/**
* Pair every file into articles + their notes. Articles (PDFs) with at least
* one grouped note become entries; unlinked notes are omitted. Sidecars match
* `<base>.summary.md` / `<base>.annotations.md` in the article's own directory,
* plus a same-directory `评价.md`.
*/
function groupKbArticles(files) {
	const pdfs = files.filter((file) => file.kind === "pdf");
	const mds = files.filter((file) => file.kind === "md");
	const articles = [];
	for (const pdf of pdfs) {
		const adir = dirOf(pdf.rel);
		const abase = baseOf(pdf.name);
		const notes = mds.filter((note) => {
			if (dirOf(note.rel) !== adir) return false;
			if (note.name.toLowerCase() === "评价.md") return true;
			const key = note.name.replace(/\.(summary|annotations)\.md$/i, "");
			return note.name !== key && key === abase;
		}).map((note) => ({
			name: note.name,
			content: note.content
		})).sort((a, b) => a.name.localeCompare(b.name));
		if (notes.length === 0) continue;
		articles.push({
			rel: pdf.rel,
			title: baseOf(pdf.name),
			status: pdf.status,
			notes
		});
	}
	return articles.sort((a, b) => a.rel.localeCompare(b.rel));
}
/** Cap a single note's content kept in the KB output. */
const NOTE_BUDGET = 6e4;
/** One assembled section of a note inside the KB document. */
function renderNote(note) {
	const body = note.content.length > NOTE_BUDGET ? `${note.content.slice(0, NOTE_BUDGET)}\n\n[…笔记过长，已截断……]` : note.content;
	return `${`### ${note.name}`}\n\n${(body.replace(/^#{1,3}\s+.*$/m, "") === "" ? body : body).trim()}\n`;
}
/** A short status label for the KB document. */
function statusLabel(status) {
	if (status === "reading") return "在读";
	if (status === "done") return "读完";
	return "未读";
}
/** Assemble every article's notes into one knowledge-base markdown document. */
function assembleKnowledgeBaseMarkdown(articles, title = "阅读知识库") {
	const out = [];
	out.push(`# ${title}`);
	out.push("");
	out.push("由 dsh-reader 自动汇总：每篇已读论文的 summary / 批注 / 评价。");
	out.push("");
	out.push(`共整理 ${articles.length} 篇文章。`);
	out.push("");
	out.push("## 目录");
	out.push("");
	for (let index = 0; index < articles.length; index += 1) {
		const article = articles[index];
		out.push(`${index + 1}. [${article.title}](#${article.title.replace(/[^\w\u4e00-\u9fff-]/g, "").replace(/ /g, "-")})（${statusLabel(article.status)}）`);
	}
	out.push("");
	for (const article of articles) {
		out.push(`## ${article.title}`);
		out.push("");
		out.push(`- **文件**: ${article.rel}`);
		out.push(`- **状态**: ${statusLabel(article.status)} · **笔记**: ${article.notes.length} 条`);
		out.push("");
		for (const note of article.notes) out.push(renderNote(note));
	}
	return out.join("\n").trimEnd() + "\n";
}
//#endregion
//#region src/core/library-layout.ts
/**
* Library layout constants (shared): the directory names the reader's
* conventions are built on, in one place so the host services and the pure
* modules can agree on them without importing each other.
* @module dsh-reader/core/library-layout
*/
/** Where the compare view files its assembled tables. */
const COMPARE_DIR_NAME = "对比";
/** The per-workspace browsing root the reader is confined to. */
const LIBRARY_DIR_NAME = "library";
/** The formal archive: one folder per finished article, plus its value index. */
const FORMAL_DIR_NAME = "正式";
/** The recycle bin (`library/.trash`): soft-deleted items, permanently removable. */
const TRASH_DIR_NAME = ".trash";
/**
* Directories the reader generates rather than the operator filing: they are
* never articles, so the review index never lists them.
*/
const GENERATED_DIR_NAMES = [KNOWLEDGE_DIR, COMPARE_DIR_NAME];
//#endregion
//#region src/host/files.ts
/**
* In-place library file operations: move / copy / recycle-bin remove /
* permanent expunge / markdown write. All writes are workspace-gated through
* the same WorkspaceGate as the read paths, and path traversal is rejected.
* Deletion is soft by default: files move into `library/.trash/` (relative
* structure preserved, timestamp de-duplicated); permanent expunge is only
* allowed on paths inside `.trash/`, so a mis-click can never destroy a
* formal document with no way back.
* @module dsh-reader/host/files
*/
const fail$8 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$8 = (value) => ({
	ok: true,
	value
});
/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite$1(file, content) {
	const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
	try {
		await promises.writeFile(tmp, content, "utf8");
		await promises.rename(tmp, file);
	} catch (error) {
		await promises.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}
/** Lowercase extension of a rel path ('' when none). */
function extOf$2(value) {
	const base = value.split("/").pop() ?? value;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
/** Characters Windows forbids in a file/directory name (plus control chars). */
const WIN32_ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;
/** Win32 reserved device names — illegal as a file/dir name in any casing. */
const WIN32_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/**
* Make a *derived* name usable as a folder on the filesystem we run on.
* Only Windows needs this, and only because a library can arrive from a
* Linux/WSL machine where `:` or a trailing dot in a title was perfectly
* legal: `Foo..pdf` → folder `Foo.` would fail, and `Foo: Bar` cannot be
* created at all. Pass-through on every other platform.
*/
function safeFolderName(name, platform = process.platform) {
	if (platform !== "win32") return name;
	const replaced = name.replace(WIN32_ILLEGAL, "-").replace(/[. ]+$/, "");
	return WIN32_RESERVED.test(replaced) ? `_${replaced}` : replaced;
}
/**
* Workspace-gated in-place file operations for one library.
*/
var FileOpsService = class {
	gate;
	transformer;
	observers;
	constructor(gate, observer, transformer) {
		this.gate = gate;
		this.transformer = transformer;
		this.observers = observer === void 0 ? [] : Array.isArray(observer) ? [...observer] : [observer];
	}
	/**
	* Tell the observer what changed, best-effort.
	*
	* The file operation has already succeeded: index maintenance is a
	* convenience, and a broken index write must never make a successful move or
	* delete look like a failure to the user.
	*/
	async notify(cwd, touched) {
		for (const observer of this.observers) try {
			await observer.changed(cwd, touched);
		} catch (error) {
			console.error("[dsh-reader] file-operation observer failed", error);
		}
	}
	/** Resolve a rel path inside the library root ('' = root), rejecting escapes. */
	async resolve(cwd, rel) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return { error: verdict.error };
		const libDir = path.join(verdict.canonical, "library");
		const target = rel === "" ? libDir : path.resolve(libDir, rel);
		if (!isPathInside(libDir, target)) return { error: {
			code: "path-outside-root",
			message: "path escapes the library root"
		} };
		return {
			libDir,
			target
		};
	}
	/** Whether a rel path lives inside the recycle bin. */
	isInTrash(rel) {
		return rel === ".trash" || rel.startsWith(`.trash/`);
	}
	/** A destroyable unique rel path inside the trash (keeps the relative structure). */
	trashTarget(libDir, rel) {
		const unique = `${rel}-${Date.now()}-${randomBytes(3).toString("hex")}`;
		return path.join(libDir, TRASH_DIR_NAME, unique);
	}
	/** Move a file or directory into another directory inside the library. */
	async move(cwd, src, dstDir) {
		const srcResolved = await this.resolve(cwd, src);
		if ("error" in srcResolved) return fail$8(srcResolved.error.code, srcResolved.error.message);
		const dstResolved = await this.resolve(cwd, dstDir);
		if ("error" in dstResolved) return fail$8(dstResolved.error.code, dstResolved.error.message);
		if (src === "" || dstDir === "") return fail$8("internal", "invalid move paths");
		let dstStat;
		try {
			dstStat = await promises.stat(dstResolved.target);
		} catch {
			return fail$8("not-found", "destination directory does not exist");
		}
		if (!dstStat.isDirectory()) return fail$8("is-directory", "destination must be a directory");
		const name = src.split("/").pop() ?? src;
		const dest = path.join(dstResolved.target, name);
		if (path.resolve(dest).startsWith(`${path.resolve(srcResolved.target)}${path.sep}`)) return fail$8("internal", "cannot move a directory into itself");
		try {
			await promises.access(dest);
			return fail$8("internal", "a file or directory with that name already exists in the destination");
		} catch {}
		try {
			await promises.rename(srcResolved.target, dest);
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "move failed");
		}
		const moved = `${dstDir}/${name}`;
		await this.notify(cwd, [src, moved]);
		return ok$8({ path: moved });
	}
	/** Copy a file or directory into another directory inside the library. */
	async copy(cwd, src, dstDir) {
		const srcResolved = await this.resolve(cwd, src);
		if ("error" in srcResolved) return fail$8(srcResolved.error.code, srcResolved.error.message);
		const dstResolved = await this.resolve(cwd, dstDir);
		if ("error" in dstResolved) return fail$8(dstResolved.error.code, dstResolved.error.message);
		if (src === "" || dstDir === "") return fail$8("internal", "invalid copy paths");
		let dstStat;
		try {
			dstStat = await promises.stat(dstResolved.target);
		} catch {
			return fail$8("not-found", "destination directory does not exist");
		}
		if (!dstStat.isDirectory()) return fail$8("is-directory", "destination must be a directory");
		const name = src.split("/").pop() ?? src;
		const dest = path.join(dstResolved.target, name);
		if (path.resolve(dest).startsWith(`${path.resolve(srcResolved.target)}${path.sep}`)) return fail$8("internal", "cannot copy a directory into itself");
		try {
			await promises.access(dest);
			return fail$8("internal", "a file or directory with that name already exists in the destination");
		} catch {}
		try {
			if ((await promises.stat(srcResolved.target)).isDirectory()) await promises.cp(srcResolved.target, dest, { recursive: true });
			else await promises.copyFile(srcResolved.target, dest);
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "copy failed");
		}
		const copied = `${dstDir}/${name}`;
		await this.notify(cwd, [copied]);
		return ok$8({ path: copied });
	}
	/**
	* Promote an item out of the staging area (`tmp/`) into its own per-article
	* folder under the formal archive (`正式/`), following the library layout
	* convention: the folder is named after the item basename (extension
	* stripped for files), so `tmp/foo-2607.12345.pdf` becomes
	* `正式/foo-2607.12345/foo-2607.12345.pdf`; a directory moves in whole.
	* The staging area's own README.md is never promoted, and the destination
	* folder must not already exist (the convention always creates a fresh one).
	*/
	async promote(cwd, rel) {
		const resolved = await this.resolve(cwd, rel);
		if ("error" in resolved) return fail$8(resolved.error.code, resolved.error.message);
		if (rel === "" || rel === "tmp" || this.isInTrash(rel)) return fail$8("internal", "nothing to promote");
		if (!rel.startsWith(`tmp/`)) return fail$8("internal", `only staging area (tmp/) items can be promoted`);
		const name = rel.split("/").pop() ?? rel;
		if (name.toLowerCase() === "readme.md") return fail$8("internal", "cannot promote the staging area README");
		let srcStat;
		try {
			srcStat = await promises.stat(resolved.target);
		} catch {
			return fail$8("not-found", "source does not exist");
		}
		const folderName = safeFolderName(srcStat.isDirectory() ? name : name.replace(/\.[^.]+$/, ""));
		if (folderName === "") return fail$8("internal", "invalid item name");
		const articleDir = path.join(resolved.libDir, FORMAL_DIR_NAME, folderName);
		try {
			await promises.access(articleDir);
			return fail$8("internal", "an article folder with that name already exists in 正式/");
		} catch {}
		try {
			await promises.mkdir(path.join(resolved.libDir, FORMAL_DIR_NAME), { recursive: true });
			if (srcStat.isDirectory()) await promises.rename(resolved.target, articleDir);
			else {
				await promises.mkdir(articleDir, { recursive: false });
				await promises.rename(resolved.target, path.join(articleDir, name));
			}
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "promote failed");
		}
		const promoted = `${FORMAL_DIR_NAME}/${folderName}${srcStat.isDirectory() ? "" : `/${name}`}`;
		await this.notify(cwd, [rel, promoted]);
		return ok$8({ path: promoted });
	}
	/** Move a file or directory into the library recycle bin (soft delete). */
	async remove(cwd, rel) {
		const resolved = await this.resolve(cwd, rel);
		if ("error" in resolved) return fail$8(resolved.error.code, resolved.error.message);
		if (rel === "" || rel === ".trash") return fail$8("internal", "cannot remove the library root or the trash");
		if (this.isInTrash(rel)) return fail$8("internal", "use expunge to permanently delete trashed items");
		const dest = this.trashTarget(resolved.libDir, rel);
		try {
			await promises.mkdir(path.dirname(dest), { recursive: true });
			await promises.rename(resolved.target, dest);
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "move to trash failed");
		}
		await this.notify(cwd, [rel]);
		return ok$8({ path: `${TRASH_DIR_NAME}/${rel}-${Date.now()}` });
	}
	/** Permanently delete a trashed file or directory (trash-only). */
	async expunge(cwd, rel) {
		const resolved = await this.resolve(cwd, rel);
		if ("error" in resolved) return fail$8(resolved.error.code, resolved.error.message);
		if (!this.isInTrash(rel) || rel === ".trash") return fail$8("path-outside-root", "only items inside library/.trash can be permanently deleted");
		try {
			await promises.rm(resolved.target, {
				recursive: true,
				force: true
			});
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "expunge failed");
		}
		return ok$8({ path: "" });
	}
	/** Write markdown text into a library file (atomic, md-only). */
	async writeText(cwd, rel, content) {
		const resolved = await this.resolve(cwd, rel);
		if ("error" in resolved) return fail$8(resolved.error.code, resolved.error.message);
		if (extOf$2(rel) !== "md") return fail$8("unsupported-type", "only markdown files can be written");
		let text = content;
		if (this.transformer !== void 0) {
			const previous = await promises.readFile(resolved.target, "utf8").catch(() => "");
			try {
				text = await this.transformer.transform(cwd, rel, content, previous);
			} catch (error) {
				console.error("[dsh-reader] markdown transform failed", error);
				text = content;
			}
		}
		try {
			await promises.mkdir(path.dirname(resolved.target), { recursive: true });
			await atomicWrite$1(resolved.target, text);
		} catch (error) {
			return fail$8("internal", error instanceof Error ? error.message : "markdown write failed");
		}
		await this.notify(cwd, [rel]);
		return ok$8({ path: rel });
	}
};
//#endregion
//#region src/core/glossary.ts
/** Normalize a term into its stable key. */
function normalizeTerm(term) {
	return term.trim().toLowerCase().replace(/\s+/g, " ");
}
//#endregion
//#region src/host/glossary.ts
/**
* Glossary service: a per-workspace term→definition table (cross-article, so
* one concept is defined once and reused everywhere). Lives in
* `~/.dsh/storages/dsh-reader/glossary-<hash>.json` (isolated per workspace,
* same scheme as progress / recommend recall), gated exactly like the other
* /dsh-reader routes.
* @module dsh-reader/host/glossary
*/
/**
* Workspace-gated glossary store.
*/
var GlossaryService = class {
	gate;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param storageDir - directory holding the per-root JSON files.
	*/
	constructor(gate, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.storageDir = storageDir;
	}
	glossaryPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `glossary-${hash}.json`);
	}
	async load(canonicalCwd) {
		const parsed = await readJsonFile(this.glossaryPath(canonicalCwd));
		return { terms: typeof parsed?.terms === "object" && parsed.terms !== null ? parsed.terms : {} };
	}
	save(canonicalCwd, file) {
		return writeJsonFile(this.glossaryPath(canonicalCwd), file).catch(() => {});
	}
	/** Run one read-modify-write cycle serialised against this workspace's file. */
	update(canonicalCwd, mutate) {
		return serializeWrite(this.glossaryPath(canonicalCwd), async () => {
			const file = await this.load(canonicalCwd);
			const result = await mutate(file);
			await this.save(canonicalCwd, file);
			return result;
		});
	}
	/** List every glossary entry of one workspace (insertion order). */
	async list(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return [];
		const file = await this.load(verdict.canonical);
		return Object.values(file.terms);
	}
	/** Insert or replace one term; aliases are normalized. */
	async upsert(cwd, term, definition, aliases = []) {
		const verdict = await this.gate(cwd);
		const key = normalizeTerm(term);
		if (!verdict.ok || key === "" || definition.trim() === "") return null;
		return this.update(verdict.canonical, (file) => {
			const entry = {
				term: term.trim(),
				definition: definition.trim(),
				aliases: aliases.filter((alias) => normalizeTerm(alias) !== "").map((alias) => alias.trim()),
				updatedAt: Date.now()
			};
			file.terms[key] = entry;
			return entry;
		});
	}
	/** Remove one term; returns whether it existed. */
	async remove(cwd, term) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return false;
		return this.update(verdict.canonical, (file) => {
			const key = normalizeTerm(term);
			const existed = file.terms[key] !== void 0;
			delete file.terms[key];
			return existed;
		});
	}
};
//#endregion
//#region src/host/institutional.ts
/**
* Institutional-library download (half-automatic): for papers not on arXiv
* (IEEE / ACM / Springer …) the only reliable way past the publisher's
* browser-JS anti-bot is to let a REAL authenticated browser perform the
* download — and here the user already has a USTC (CAS) session in their
* CDP browser. This service:
*
*  1. opens the paper page in that browser (CDP),
*  2. points the browser's downloads at a host-readable staging dir,
*  3. after the user clicks the publisher's PDF button, collects the fresh
*     PDF from that dir, validates the %PDF magic, renames it to the
*     paper-inbox convention (`<short-title>-<source>.pdf`) and moves it
*     into `library/tmp/`.
*
* The one step that cannot be automated is the actual click on the
* publisher's PDF button (their anti-bot is designed exactly to require a
* real user gesture) — everything else is automatic.
*
* Everything this module needs to know about the *machine* (as opposed to the
* workspace) is derived at call time and never hard-coded: DSH gets migrated
* between boxes, and this plugin grew up in WSL with the Windows browser on
* the far side of `/mnt/c` (a host-side `/mnt/c/Users/<old-user>/Downloads`
* path means nothing on the next machine). So the CDP endpoint, the staging
* dir and the browser's download dir are all resolved from the environment —
* see `cdpBase()`, `stagingDir()` and `userDownloadsDirs()`.
* @module dsh-reader/host/institutional
*/
/**
* CDP endpoint of the user's real browser. Defaults to `127.0.0.1` rather than
* `localhost`: on Windows the browser is typically told to bind IPv4 only,
* while Node resolves `localhost` to `::1` first and fails with ECONNREFUSED.
* Read per call so an env var set after process start still applies.
*/
function cdpBase() {
	const env = process.env.BROWSER_CDP;
	return env !== void 0 && env !== "" ? env : "http://127.0.0.1:9222";
}
/**
* Where downloads land in staging, readable by the host. The browser is told
* to save into a dedicated dir (not the user's normal Downloads) so we never
* mistake unrelated PDFs for "the one the user just downloaded".
*
* Precedence: explicit `DSH_INSTITUTIONAL_DL` → a stable dir under the DSH home
* (survives reboots / OS temp cleanups and is always on the same side of the
* host/browser boundary) → the OS temp dir as a last resort.
*/
function stagingDir(fallback = "institutional-dl") {
	const env = process.env.DSH_INSTITUTIONAL_DL;
	if (env !== void 0 && env !== "") return env;
	const home = process.env.DSH_HOME;
	if (home !== void 0 && home !== "") return path.join(home, "tmp", "dsh-reader", fallback);
	return path.join(os.tmpdir(), "dsh-reader", fallback);
}
/** Short-title slug for the paper-inbox naming convention. */
function slugFor(title) {
	return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "paper";
}
const ok$7 = (value) => ({
	ok: true,
	value
});
const fail$7 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
/** Minimal CDP HTTP call (open a tab / list tabs). */
async function cdpJson(sub, init) {
	const response = await fetch(`${cdpBase()}/${sub}`, init);
	if (!response.ok) throw new Error(`cdp ${sub} -> ${response.status}`);
	return await response.json();
}
/** Whether the user's real browser (CDP) is reachable right now. */
async function cdpAlive() {
	try {
		await cdpJson("json/version", { signal: AbortSignal.timeout(4e3) });
		return true;
	} catch {
		return false;
	}
}
/** Open a tab at the given URL and return its CDP target (null when offline). */
async function cdpOpenTab(url) {
	try {
		return await cdpJson("json/new", {
			method: "PUT",
			body: url
		});
	} catch {
		return null;
	}
}
/** Hosts whose pages carry the publisher's PDF button (used to find the tab). */
const PUBLISHER_HINTS = [
	"ieeexplore",
	"doi.org",
	"dl.acm.org",
	"link.springer",
	"sciencedirect",
	"onlinelibrary.wiley",
	"arxiv.org",
	"scholar.google",
	"openreview",
	"researchgate",
	"nature.com",
	"ieee.org",
	"springer",
	"tandfonline"
];
/** Host of a URL, '' when unparseable. */
function hostOf(url) {
	if (url === void 0 || url === "") return "";
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return "";
	}
}
/**
* Pick the tab whose downloads we should redirect: the tab we just opened when
* we can identify it, otherwise any publisher-looking tab, otherwise the most
* recently created one. The old hard-coded `ieeexplore || doi.org` filter sent
* Springer / ACM / ScienceDirect downloads to the browser's default dir.
*/
function pickDownloadTab(tabs, openedUrl) {
	const newestFirst = [...tabs].reverse();
	const host = hostOf(openedUrl);
	if (host !== "") {
		const sameHost = newestFirst.find((tab) => hostOf(tab.url) === host);
		if (sameHost !== void 0) return sameHost;
	}
	return newestFirst.find((tab) => PUBLISHER_HINTS.some((hint) => (tab.url ?? "").includes(hint))) ?? newestFirst[0] ?? null;
}
/**
* Point a specific tab's downloads at the staging dir. Uses the CDP
* WebSocket (Node ≥21 global WebSocket) and Browser.setDownloadBehavior, and
* waits for the command's reply so the redirect is in place *before* the user
* clicks the publisher's PDF button.
*/
async function pointDownloadsAt(tabWsUrl, dir) {
	const ws = new WebSocket(tabWsUrl);
	await new Promise((resolve, reject) => {
		const finish = (error) => {
			clearTimeout(timer);
			try {
				ws.close();
			} catch {}
			if (error === void 0) resolve();
			else reject(error);
		};
		const timer = setTimeout(() => finish(/* @__PURE__ */ new Error("cdp setDownloadBehavior timed out")), 4e3);
		ws.onerror = () => finish(/* @__PURE__ */ new Error("cdp websocket error"));
		ws.onopen = () => {
			ws.send(JSON.stringify({
				id: 1,
				method: "Browser.setDownloadBehavior",
				params: {
					behavior: "allow",
					downloadPath: dir,
					eventsEnabled: true
				}
			}));
		};
		ws.onmessage = (event) => {
			let payload;
			try {
				payload = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (payload.id !== 1) return;
			finish(payload.error === void 0 ? void 0 : new Error(payload.error.message ?? "setDownloadBehavior failed"));
		};
	});
}
/** Read a small slice of a file to check the %PDF magic. */
async function isPdf(file) {
	try {
		const fh = await promises.open(file, "r");
		const buf = Buffer.alloc(8);
		try {
			const { bytesRead } = await fh.read(buf, 0, 8, 0);
			return bytesRead >= 4 && buf.toString("latin1", 0, 4) === "%PDF";
		} finally {
			await fh.close();
		}
	} catch {
		return false;
	}
}
/** Expand `%VAR%` (Windows) and `$VAR` / `${VAR}` (POSIX) against an env map. */
function expandVars(value, env) {
	return value.replace(/%([^%]+)%/g, (_, name) => env[name] ?? env[name.toUpperCase()] ?? "").replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => env[braced ?? bare ?? ""] ?? "");
}
/**
* Resolve a Windows shell-folder registration (e.g. the Downloads folder id),
* so a OneDrive-redirected Downloads is still found. Best-effort: any failure
* (non-Windows, `reg` unavailable, sandboxed process) returns ''.
*/
function windowsShellFolder(id, env) {
	try {
		const line = execFileSync("reg", [
			"query",
			"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
			"/v",
			id
		], {
			encoding: "utf8",
			windowsHide: true,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			]
		}).split(/\r?\n/).find((row) => row.includes(id));
		if (line === void 0) return "";
		const cols = line.trim().split(/\s{2,}/);
		return cols.length >= 3 ? cols[cols.length - 1] ?? "" : "";
	} catch {
		return "";
	}
}
/**
* Candidate "the browser probably saved it here" directories for the machine we
* actually run on — never a hard-coded user name:
*
*  - Windows: the registered Downloads shell folder (authoritative, follows a
*    OneDrive redirect), then `%USERPROFILE%\Downloads`, then the OneDrive
*    variants.
*  - WSL: the Windows profiles under `/mnt/c/Users/*` plus `$HOME/Downloads` —
*    the browser is usually a Windows process (so it saves on the Windows side
*    of the boundary), but a Linux-side / WSLg browser saves under the Linux
*    home instead.
*  - Elsewhere: `$HOME/Downloads`.
*
* Missing dirs are kept in the list (the caller skips unreadable ones) so the
* "nothing found" error can show what was looked at.
*/
function userDownloadsDirs(env = process.env, platform = process.platform) {
	const out = [];
	const add = (value) => {
		if (value === void 0 || value === "") return;
		const expanded = expandVars(value, env);
		if (expanded !== "" && !out.includes(expanded)) out.push(expanded);
	};
	if (platform === "win32") {
		add(windowsShellFolder("{374DE290-123F-4565-9164-39C4925E467B}", env));
		const profile = env.USERPROFILE ?? env.HOME;
		if (profile !== void 0 && profile !== "") add(path.win32.join(profile, "Downloads"));
		if (env.OneDrive !== void 0) add(path.win32.join(env.OneDrive, "Downloads"));
		if (env.OneDriveCommercial !== void 0) add(path.win32.join(env.OneDriveCommercial, "Downloads"));
	} else if (platform === "linux" && existsSync("/mnt/c/Users")) {
		try {
			for (const name of readdirSync("/mnt/c/Users")) {
				const profile = `/mnt/c/Users/${name}`;
				try {
					if (!statSync(profile).isDirectory()) continue;
				} catch {
					continue;
				}
				add(`${profile}/Downloads`);
			}
		} catch {}
		const home = env.HOME;
		if (home !== void 0 && home !== "") add(path.posix.join(home, "Downloads"));
	} else {
		const home = env.HOME;
		if (home !== void 0 && home !== "") add(path.posix.join(home, "Downloads"));
	}
	return out;
}
/** How recent a PDF must be when it is picked out of the user's own Downloads
*  (a shared folder full of unrelated papers) and the client did not tell us
*  when the download round started. */
const FALLBACK_FRESH_MS = 3600 * 1e3;
/** Clock slack between "page opened" and the file's mtime. */
const SINCE_SLACK_MS = 5e3;
/**
* Institutional-library half-auto download service.
*/
var InstitutionalService = class {
	gate;
	downloadDirs;
	constructor(gate, downloadDirs = userDownloadsDirs) {
		this.gate = gate;
		this.downloadDirs = downloadDirs;
	}
	/**
	* Step 1: open the paper in the user's browser and direct downloads to a
	* staging dir. Returns what the user must do next (click the PDF button) —
	* the host cannot do that step for them. `openedAt` is echoed back on the
	* collect call so only files downloaded after this moment are considered.
	*/
	async prepare(cwd, target) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$7(verdict.error.code, verdict.error.message);
		const url = target.url !== void 0 && target.url !== "" ? target.url : target.doi !== void 0 && target.doi !== "" ? `https://doi.org/${target.doi}` : target.title.trim() !== "" ? `https://scholar.google.com/scholar?q=${encodeURIComponent(target.title)}` : "";
		if (url === "") return fail$7("not-found", "no resolvable url, doi or title");
		try {
			const dir = stagingDir();
			await promises.mkdir(dir, { recursive: true });
			const cdpUp = await cdpAlive();
			if (cdpUp) {
				let wsUrl = (await cdpOpenTab(url))?.webSocketDebuggerUrl ?? "";
				if (wsUrl === "") try {
					wsUrl = pickDownloadTab(await cdpJson("json/list"), url)?.webSocketDebuggerUrl ?? "";
				} catch {}
				if (wsUrl !== "") try {
					await pointDownloadsAt(wsUrl, dir);
				} catch {}
			}
			return ok$7({
				openedUrl: url,
				stagingDir: dir,
				openedAt: Date.now(),
				instruction: cdpUp ? "已在你的浏览器打开该文章页。请在浏览器里点击该文章的 PDF / 下载按钮保存，完成后点「下好了，取回」，我会自动取回 PDF 并归位。" : `请在浏览器打开 ${url} ，点该文章的 PDF / 下载按钮保存（机构登录态）。完成后点「下好了，取回」，我会自动取回并归位。`
			});
		} catch (error) {
			return fail$7("internal", error instanceof Error ? error.message : String(error));
		}
	}
	/**
	* Step 2: collect the PDF the user just downloaded. Scans the staging dir
	* first, then falls back to the browser's own download dir(s) for this
	* machine; takes the newest *.pdf, validates %PDF, renames to
	* `<short-title>-<source>.pdf` and moves it into `library/tmp/`.
	*
	* The staging dir is ours and dedicated, so anything in it is fair game. The
	* user's Downloads is shared with everything else they save, so there only a
	* file newer than `since` (the prepare timestamp) counts — or, when the
	* client did not send one, a file from the last `FALLBACK_FRESH_MS`.
	*/
	async collect(cwd, target) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$7(verdict.error.code, verdict.error.message);
		const libRoot = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const tmpDir = path.join(libRoot, "tmp");
		const explicitStaging = process.env.DSH_INSTITUTIONAL_DL !== void 0 && process.env.DSH_INSTITUTIONAL_DL !== "";
		const freshAfter = target.since !== void 0 && Number.isFinite(target.since) ? target.since - SINCE_SLACK_MS : Date.now() - FALLBACK_FRESH_MS;
		const searches = [{
			dir: stagingDir(),
			freshAfter: 0
		}];
		if (!explicitStaging) for (const dir of this.downloadDirs()) searches.push({
			dir,
			freshAfter
		});
		let candidate = null;
		const scanned = [];
		for (const { dir, freshAfter: after } of searches) {
			let names;
			try {
				names = await promises.readdir(dir);
			} catch {
				continue;
			}
			scanned.push(dir);
			for (const name of names) {
				if (!name.toLowerCase().endsWith(".pdf")) continue;
				const file = path.join(dir, name);
				const stat = await promises.stat(file).catch(() => null);
				if (stat === null) continue;
				if (stat.mtimeMs < after) continue;
				if (!await isPdf(file)) continue;
				if (candidate === null || stat.mtimeMs > candidate.mtime) candidate = {
					file,
					mtime: stat.mtimeMs
				};
			}
		}
		if (candidate === null) {
			const where = scanned.length > 0 ? `（已查找：${scanned.join("、")}）` : "";
			return fail$7("not-found", `未在下载目录找到新的 PDF${where}${explicitStaging ? "" : "，且只认本轮新下载的文件"}。请在浏览器里先点击该文章 PDF 按钮保存为 PDF。`);
		}
		const name = `${slugFor(target.title)}-${(target.source ?? "inst").toLowerCase()}.pdf`;
		const targetPath = path.join(tmpDir, name);
		if (!isPathInside(libRoot, targetPath)) return fail$7("path-outside-root", "path escapes library");
		await promises.mkdir(tmpDir, { recursive: true });
		await promises.copyFile(candidate.file, targetPath);
		const rel = `tmp/${name}`;
		return ok$7({
			downloadedPath: rel,
			name
		});
	}
};
//#endregion
//#region src/host/knowledge.ts
/**
* Knowledge-base service: aggregates the notes of every library article
* (`<base>.summary.md` / `<base>.annotations.md` / same-dir `评价.md`) into a
* cohesive local markdown knowledge base (`library/知识库/README.md`), and
* answers questions restricted to the notes of papers the user has actually
* read (status reading/done). Generation writes through the same workspace
* gate as the other /dsh-reader routes; the ask mode reuses the DSH LLM.
* @module dsh-reader/host/knowledge
*/
const fail$6 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$6 = (value) => ({
	ok: true,
	value
});
/** The notes payload handed to the model during a KB ask. */
const KB_ASK_TEXT_BUDGET = 8e4;
function extOf$1(rel) {
	const base = rel.split("/").pop() ?? rel;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
/** Walk the library and read every md note + list every pdf. */
async function walkWithContent(libDir) {
	const out = [];
	const visit = async (dirAbs, relPrefix) => {
		let dirents = [];
		try {
			dirents = await promises.readdir(dirAbs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const dirent of dirents) {
			if (dirent.name.startsWith(".trash")) continue;
			const rel = relPrefix === "" ? dirent.name : `${relPrefix}/${dirent.name}`;
			const abs = path.join(dirAbs, dirent.name);
			if (dirent.isDirectory()) {
				await visit(abs, rel);
				continue;
			}
			if (!dirent.isFile()) continue;
			const ext = extOf$1(dirent.name);
			if (ext === "md") {
				let content = "";
				try {
					content = await promises.readFile(abs, "utf8");
				} catch {
					content = "";
				}
				out.push({
					rel,
					name: dirent.name,
					kind: "md",
					status: "todo",
					content
				});
			} else if (ext === "pdf") out.push({
				rel,
				name: dirent.name,
				kind: "pdf",
				status: "todo",
				content: ""
			});
		}
	};
	await visit(libDir, "");
	return out;
}
/** The collection shape lives in core/knowledge.ts (re-used here by import). */
/**
* Workspace-gated knowledge-base service.
*/
var KnowledgeService = class {
	gate;
	progress;
	llm;
	constructor(gate, progress, llm) {
		this.gate = gate;
		this.progress = progress;
		this.llm = llm;
	}
	/** Resolve the gated library root for one workspace. */
	async libRoot(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return { error: verdict.error };
		return path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
	}
	/** Collect every article + its notes (with the read status filled in). */
	async collect(cwd) {
		const root = await this.libRoot(cwd);
		if (typeof root !== "string") return fail$6(root.error.code, root.error.message);
		const files = await walkWithContent(root);
		const statuses = await this.progress.list(cwd);
		const articles = groupKbArticles(files.map((file) => ({
			...file,
			status: (file.kind === "pdf" ? statuses[file.rel]?.status : "todo") ?? "todo"
		})));
		return ok$6({ articles });
	}
	/** Assemble the notes of every article into a knowledge-base md and write it. */
	async generate(cwd) {
		const collection = await this.collect(cwd);
		if (!collection.ok) return collection;
		const root = await this.libRoot(cwd);
		if (typeof root !== "string") return fail$6(root.error.code, root.error.message);
		const markdown = assembleKnowledgeBaseMarkdown(collection.value.articles);
		const kbDir = path.join(root, KNOWLEDGE_DIR);
		const target = path.join(kbDir, "README.md");
		try {
			await promises.mkdir(kbDir, { recursive: true });
			const tmp = `${target}.tmp-${Date.now()}`;
			await promises.writeFile(tmp, markdown, "utf8");
			await promises.rename(tmp, target);
		} catch (error) {
			return fail$6("internal", error instanceof Error ? error.message : "knowledge base write failed");
		}
		return ok$6({
			file: `${KNOWLEDGE_DIR}/README.md`,
			savedAt: Date.now(),
			articles: collection.value.articles.length
		});
	}
	/** Concatenate the notes of the user's read papers (status reading/done). */
	async readNotesText(cwd) {
		const collection = await this.collect(cwd);
		if (!collection.ok) return {
			text: "",
			read: 0
		};
		const read = collection.value.articles.filter((article) => isReadStatus(article.status));
		const blocks = [];
		for (const article of read) for (const note of article.notes) blocks.push(`【${article.title} / ${note.name}】\n${note.content}`);
		let text = blocks.join("\n\n");
		if (text.length > KB_ASK_TEXT_BUDGET) text = `${text.slice(0, KB_ASK_TEXT_BUDGET)}\n\n[…笔记过长，已截断……]`;
		return {
			text,
			read: read.length
		};
	}
};
/** Empty clues (the identity element). */
function emptyClues() {
	return {
		arxivId: "",
		doi: "",
		title: "",
		authors: [],
		year: ""
	};
}
/**
* Whether a query is entirely CJK, i.e. one that every configured source will
* almost certainly answer with nothing.
*
* arXiv, Semantic Scholar and OpenAlex index English metadata. A Chinese title
* pasted from a Chinese-language note or a translated abstract therefore has no
* chance of matching, and the failure is silent — the caller must say WHY
* instead of showing an empty list, which reads as “this paper does not exist”.
*/
function isCjkOnlyQuery(raw) {
	if (!/[\u4e00-\u9fff]/u.test(raw)) return false;
	return !/[A-Za-z]{2,}/.test(raw);
}
/** Whether anything at all can be looked up with these clues. */
function hasAnyClue(clues) {
	return clues.arxivId !== "" || clues.doi !== "" || clues.title !== "" || clues.authors.length > 0;
}
/** Trim trailing punctuation that belongs to the sentence, not to the id. */
function trimTail(value) {
	return value.replace(/[.,;:、，。；：)\]}'"”’]+$/u, "").trim();
}
/** Modern (0704.0001) or legacy (cs/0601001) arXiv id, version stripped. */
const ARXIV_MODERN = /\b(\d{4}\.\d{4,5})(?:v\d+)?\b/;
const ARXIV_LEGACY = /\b([a-z]{1,3}(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?\b/;
/** Drop a trailing `vN` version suffix from an arXiv id. */
function stripArxivVersion(id) {
	return id.trim().replace(/v\d+$/i, "");
}
/** Pull an arXiv id out of a URL, a `arXiv:` prefix, or bare text. */
function extractArxivId(raw) {
	const text = raw.trim();
	if (text === "") return "";
	const fromUrl = /arxiv\.org\/(?:abs|pdf|format)\/([^?#\s]+)/i.exec(text);
	if (fromUrl !== null) {
		const segment = trimTail(fromUrl[1] ?? "");
		const modern = ARXIV_MODERN.exec(segment);
		if (modern !== null) return modern[1] ?? "";
		const legacy = ARXIV_LEGACY.exec(segment);
		if (legacy !== null) return legacy[1] ?? "";
	}
	const prefixed = /arxiv\s*:\s*([0-9]{4}\.[0-9]{4,5}|[a-z]{1,3}(?:\.[A-Z]{2})?\/[0-9]{7})/i.exec(text);
	if (prefixed !== null) return prefixed[1] ?? "";
	const doi = extractDoi(text);
	if (doi !== "") {
		const insideDoi = /arxiv[./](\d{4}\.\d{4,5})/i.exec(doi);
		if (insideDoi !== null) return insideDoi[1] ?? "";
		const withoutDoi = text.replace(doi, " ");
		const modern = ARXIV_MODERN.exec(withoutDoi);
		if (modern !== null) return modern[1] ?? "";
		return "";
	}
	const modern = ARXIV_MODERN.exec(text);
	if (modern !== null) return modern[1] ?? "";
	const legacy = ARXIV_LEGACY.exec(text);
	return legacy === null ? "" : legacy[1] ?? "";
}
/** Bare DOI without the `https://doi.org/` wrapper or a trailing `doi:` label. */
function extractDoi(raw) {
	const match = /(10\.\d{4,9}\/[^\s"'<>,;]+)/.exec(raw);
	if (match === null) return "";
	return trimTail(match[1] ?? "");
}
/**
* Split a reference-style line into author list + title.
*
* Only fires on the shape a bibliography actually uses — `Authors. Title. Year`
* (or `Authors. Title, in: Venue, Year`) — and only when the leading segment
* reads as a name list. Everything else stays one title string, because a false
* positive here searches for the wrong paper and the user never finds out why.
*/
function splitCitationLine(text) {
	const trimmed = text.trim();
	if (trimmed === "") return {
		authors: [],
		title: ""
	};
	const shaped = /^(.{3,200}?)\.\s+([^.].{2,400}?)(?:\.\s*(?:19|20)\d{2}\b.*)?$/u.exec(trimmed);
	if (shaped !== null) {
		const authorPart = (shaped[1] ?? "").trim();
		const titlePart = trimTail(shaped[2] ?? "");
		const authors = splitAuthorList(authorPart);
		if (authors.length > 0 && looksLikeTitle(titlePart)) return {
			authors,
			title: titlePart
		};
	}
	return {
		authors: [],
		title: trimmed
	};
}
/**
* Split `A, B and C` into names, accepting only name-shaped segments.
*
* This is a **tokenizer, not an intent check**: `Tactile Sensing, A Review` is
* two two-word capitalised segments and splits happily. Deciding whether a
* string is an author list at all is `splitCitationLine`'s job — it additionally
* requires the tail to read as a title. Keep that split: name-shape alone has no
* way to tell a title's comma from a name list's, and guessing here would
* silently search for the wrong paper.
*/
function splitAuthorList(text) {
	const segments = text.split(/\s*(?:,|;|\band\b|&|、|，)\s*/u).map((segment) => segment.trim()).filter((segment) => segment !== "");
	const out = [];
	for (const segment of segments) {
		if (!looksLikePersonName(segment)) return [];
		out.push(segment);
		if (out.length >= 4) break;
	}
	return out;
}
/**
* A person name in bibliography form.
*
* Two independent shapes, because the reader's library mixes both:
* - **Latin**: 2–4 capitalised tokens, initials allowed (`V. Koltun`,
*   `Chen Chen`), no digits.
* - **CJK**: 2–4 Han characters with no spaces (`蔡俊煜`, `陈景润`). Requiring two
*   Latin words rejected every Chinese name outright, which made a Chinese
*   `作者：` field silently search for nothing.
*
* Both reject sentences, so a title can never masquerade as a name here.
*/
function looksLikePersonName(value) {
	const text = value.trim();
	if (text === "" || text.length > 60 || /\d/.test(text)) return false;
	if (/^[\u4e00-\u9fff]{2,4}(?:[·•][\u4e00-\u9fff]{2,4})?$/u.test(text)) return true;
	const tokens = text.split(/\s+/).filter((token) => token !== "");
	if (tokens.length < 2 || tokens.length > 4) return false;
	return tokens.every((token) => /^[A-Z]\.?$|^[A-Z][a-zA-Z'’-]+$/u.test(token));
}
/** A title is prose, not a name list: it has a lowercase word and real length. */
function looksLikeTitle(value) {
	const text = value.trim();
	if (text.length < 8) return false;
	const words = text.split(/\s+/).filter((word) => word !== "");
	if (words.length < 2) return false;
	return words.some((word) => /^[a-z]/.test(word));
}
/** Field labels users naturally type (`author:`, `标题：`, `ti:`). */
const LABEL_PATTERNS = [
	{
		key: "title",
		regex: /(?:^|[\s,;，；])(?:title|ti|标题)\s*[:：=]\s*/i
	},
	{
		key: "authors",
		regex: /(?:^|[\s,;，；])(?:author|authors|au|by|作者)\s*[:：=]\s*/i
	},
	{
		key: "year",
		regex: /(?:^|[\s,;，；])(?:year|yr|年份|年)\s*[:：=]\s*/i
	}
];
/**
* Parse free text into clues.
*
* Accepts, in any combination: an arXiv URL, `arXiv:2405.12345`, a bare arXiv
* id, a DOI or doi.org link, a reference-style line, or a plain title. Anything
* that survives identification becomes the title — which is what makes “paste
* whatever you have” a single box instead of a form with a mode switch.
*/
function parseLookupClues(raw) {
	const source = (raw ?? "").trim();
	if (source === "") return emptyClues();
	const labelled = {};
	const spans = [];
	for (const { key, regex } of LABEL_PATTERNS) {
		const match = regex.exec(source);
		if (match === null) continue;
		spans.push({
			start: match.index,
			end: match.index + match[0].length,
			key
		});
	}
	spans.sort((a, b) => a.start - b.start);
	for (let index = 0; index < spans.length; index += 1) {
		const span = spans[index];
		const until = index + 1 < spans.length ? spans[index + 1].start : source.length;
		const value = source.slice(span.end, until).trim().replace(/[，,;；]+$/u, "");
		if (value !== "") labelled[span.key] = value;
	}
	const hasLabels = spans.length > 0;
	const arxivId = extractArxivId(hasLabels ? `${source} ${labelled.title ?? ""}` : source);
	const doi = extractDoi(source);
	let text = hasLabels ? source.slice(0, spans[0].start) : source;
	if (arxivId !== "") text = text.replace(/https?:\/\/arxiv\.org\/(?:abs|pdf|format)\/[^\s]+/gi, " ").replace(/arxiv\s*:\s*[0-9a-z./-]+/gi, " ").replace(new RegExp(arxivId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(v\\d+)?", "g"), " ");
	if (doi !== "") text = text.replace(doi, " ");
	text = text.replace(/\s+/g, " ").trim();
	let title = (labelled.title ?? "").trim();
	let authors = labelled.authors === void 0 ? [] : splitAuthorList(labelled.authors);
	if (labelled.authors !== void 0 && authors.length === 0) {
		const single = labelled.authors.trim();
		if (single !== "" && single.length <= 60) {
			const words = single.split(/\s+/).filter((word) => word !== "");
			let end = words.length;
			while (end > 0 && !looksLikePersonName(words.slice(0, end).join(" "))) end -= 1;
			if (end > 0) {
				authors = [words.slice(0, end).join(" ")];
				if (end < words.length) {
					const rest = words.slice(end).join(" ");
					if (title === "") title = rest;
				}
			}
		}
	}
	if (title === "" && text !== "") {
		const cited = splitCitationLine(text);
		title = cited.title;
		if (authors.length === 0) authors = cited.authors;
	}
	let year = (labelled.year ?? "").trim();
	if (year === "") {
		const found = [...text.matchAll(/\b(19|20)\d{2}\b/g)].at(-1);
		if (found !== void 0) year = found[0];
	}
	year = /^(19|20)\d{2}$/.test(year) ? year : "";
	if (year !== "" && title.endsWith(year)) title = trimTail(title.slice(0, -year.length));
	title = trimTail(title);
	title = title.replace(/^["“”'']+/, "").replace(/["“”'']+$/, "").trim();
	return {
		arxivId,
		doi,
		title: title.length > 400 ? title.slice(0, 400) : title,
		authors: authors.slice(0, 4),
		year
	};
}
/** Words that carry no identity in a title comparison. */
const TITLE_STOPWORDS = /* @__PURE__ */ new Set([
	"a",
	"an",
	"the",
	"of",
	"for",
	"and",
	"or",
	"in",
	"on",
	"with",
	"to",
	"from",
	"at",
	"by",
	"via",
	"over",
	"under",
	"its",
	"their",
	"towards",
	"toward"
]);
/** Identity-bearing words of a title (normalized, stopwords dropped). */
function titleWords(title) {
	return normalizeTitle(title).split(" ").filter((word) => word !== "" && !TITLE_STOPWORDS.has(word));
}
/**
* How much two titles name the same paper, 0..1.
*
* Two independent signals, because each fails on a different shape:
* - the **word-set Jaccard index** survives word order and punctuation noise;
* - the **containment ratio** survives a subtitle being present on one side
*   only (“Tactile Representation Learning” vs “Tactile Representation
*   Learning: A Survey”), which Jaccard scores far too low.
* The score is the larger of the two, so neither shape is systematically
* under-scored.
*/
function titleSimilarity(left, right) {
	const a = titleWords(left);
	const b = titleWords(right);
	if (a.length === 0 || b.length === 0) return 0;
	const setA = new Set(a);
	const setB = new Set(b);
	let shared = 0;
	for (const word of setA) if (setB.has(word)) shared += 1;
	const jaccard = shared / (setA.size + setB.size - shared);
	const containment = shared / Math.min(setA.size, setB.size);
	const equalsSingleWord = setA.size === 1 && setB.size === 1 && shared === 1;
	return Math.max(jaccard, containment * (shared >= 2 || equalsSingleWord ? 1 : 0));
}
/** The surname + first name of one author, lowercased and normalized. */
function authorTokens(name) {
	const tokens = normalizeTitle(name).split(" ").filter((token) => token !== "");
	if (tokens.length === 0) return {
		surname: "",
		given: ""
	};
	return {
		surname: tokens[tokens.length - 1] ?? "",
		given: tokens[0] ?? ""
	};
}
/**
* Whether one author list plausibly contains the author the user named.
*
* Surname equality is required; the given name may match as a full name OR as
* an initial (`V. Koltun` vs `Vladlen Koltun`), which is how bibliographies
* actually differ from arXiv metadata.
*/
function authorMatches(wanted, haystack) {
	const needle = authorTokens(wanted);
	if (needle.surname === "" || haystack.trim() === "") return false;
	for (const part of haystack.split(/,|;|\band\b|&/u)) {
		const candidate = authorTokens(part);
		if (candidate.surname !== needle.surname) continue;
		if (needle.given === "" || candidate.given === "") return true;
		if (candidate.given === needle.given) return true;
		if (candidate.given.length === 1 && needle.given.startsWith(candidate.given)) return true;
		if (needle.given.length === 1 && candidate.given.startsWith(needle.given)) return true;
	}
	return false;
}
/** Year extracted from an ISO-ish date (`2024-05-01` → `2024`). */
function yearOf(published) {
	const match = /^(\d{4})/.exec(published.trim());
	return match === null ? "" : match[1] ?? "";
}
/**
* Score one fetched record against the user's clues.
*
* Order of authority: an identifier hit outranks any textual similarity — when
* the arXiv id matches, nothing else can change the conclusion. Textual scoring
* combines title similarity with author/year corroboration, so “same title,
* wrong authors, ten years earlier” (a real hazard for a re-titled preprint)
* does not land at the top by title alone.
*/
function scoreLookupRecord(record, clues) {
	const matchedBy = [];
	let score = 0;
	if (clues.arxivId !== "" && stripArxivVersion(record.id) === stripArxivVersion(clues.arxivId)) {
		matchedBy.push("arXiv id 精确命中");
		score = 100;
	} else if (clues.doi !== "" && (record.doi ?? "").toLowerCase() === clues.doi.toLowerCase()) {
		matchedBy.push("DOI 精确命中");
		score = 100;
	}
	if (score === 0 && clues.title !== "") {
		const similarity = titleSimilarity(clues.title, record.title);
		if (similarity > 0) {
			score = Math.round(30 + similarity * 65);
			if (similarity >= .85) matchedBy.push("标题高度吻合");
			else if (similarity >= .55) matchedBy.push("标题吻合");
			else matchedBy.push("标题部分吻合");
		}
	}
	if (score === 0 && clues.authors.length > 0 && clues.title === "") score = 60;
	if (clues.authors.length > 0) {
		const hits = clues.authors.filter((name) => authorMatches(name, record.authors));
		if (hits.length > 0) {
			matchedBy.push(`作者吻合（${hits[0]}）`);
			score += 6;
		} else if (score > 0) score -= 6;
	}
	if (clues.year !== "") {
		const candidateYear = yearOf(record.published);
		if (candidateYear !== "") {
			const delta = Math.abs(Number(candidateYear) - Number(clues.year));
			if (delta === 0) {
				matchedBy.push("年份吻合");
				score += 4;
			} else if (delta <= 1) {
				matchedBy.push("年份接近");
				score += 2;
			} else if (score > 0) score -= Math.min(10, delta);
		}
	}
	if (score === 0 && clues.authors.length > 0 && clues.title === "") score = 60;
	const clamped = Math.max(0, Math.min(100, score));
	return {
		record,
		score: clamped,
		verdict: clamped >= 85 ? "high" : clamped >= 60 ? "medium" : "low",
		matchedBy
	};
}
/**
* Every identity a record carries, normalized for comparison.
*
* A paper does not have ONE id: Semantic Scholar reports the arXiv id as its id
* and the DOI in `externalIds.DOI`, while OpenAlex reports the DOI as its id and
* has no arXiv id at all. Keying on a single string listed such a paper twice,
* and no amount of normalizing one id fixes it — the two sources simply speak
* different id spaces. So a record's identity is the SET of ids it knows, and
* two records are the same paper when any member overlaps.
*/
function recordKeys(record) {
	const keys = [];
	const id = record.id.trim();
	const doiFromId = /^doi:(.+)$/i.exec(id);
	if (doiFromId !== null) keys.push(`doi:${(doiFromId[1] ?? "").toLowerCase()}`);
	else if (id !== "") keys.push(stripArxivVersion(id));
	if (record.doi !== void 0 && record.doi.trim() !== "") keys.push(`doi:${record.doi.trim().replace(/^https?:\/\/doi\.org\//i, "").toLowerCase()}`);
	return [...new Set(keys)];
}
/** Rank records by score (stable: ties keep source order), de-duplicated by paper. */
function rankLookupRecords(records, clues, limit = 30) {
	const entries = [];
	const alias = /* @__PURE__ */ new Map();
	for (const record of records) {
		if (record.id === "" || record.title.trim() === "") continue;
		const keys = recordKeys(record);
		if (keys.length === 0) continue;
		const scored = scoreLookupRecord(record, clues);
		const owners = [...new Set(keys.map((key) => alias.get(key)).filter((entry) => entry !== void 0))];
		if (owners.length === 0) {
			entries.push(scored);
			for (const key of keys) alias.set(key, scored);
			continue;
		}
		const best = owners.reduce((winner, entry) => entry.score > winner.score ? entry : winner, owners[0]);
		best.matchedBy = [.../* @__PURE__ */ new Set([
			...best.matchedBy,
			...scored.matchedBy,
			...owners.flatMap((entry) => entry.matchedBy)
		])];
		if (scored.score > best.score) {
			best.record = scored.record;
			best.score = scored.score;
			best.verdict = scored.verdict;
		} else if (scored.score === best.score && best.record.pdfUrl === "" && scored.record.pdfUrl !== "") best.record = scored.record;
		for (const key of keys) alias.set(key, best);
		for (const entry of owners) if (entry !== best) {
			const index = entries.indexOf(entry);
			if (index >= 0) entries.splice(index, 1);
		}
		for (const [key, entry] of alias) if (entry === owners.find((owner) => owner !== best)) alias.set(key, best);
	}
	return entries.sort((a, b) => b.score - a.score).slice(0, Math.max(0, limit));
}
/** The versionless arXiv id inside a candidate id or file name ('' when none). */
function arxivIdOf(value) {
	const match = /(\d{4}\.\d{4,5})/.exec(value);
	return match === null ? "" : match[1];
}
/**
* Map each candidate to the library path that already holds it.
*
* A candidate matches when its arXiv id appears in some file name, or when the
* two normalized titles contain each other. Unmatched candidates are simply
* absent from the map.
*/
function matchCandidatesToLibrary(candidates, papers) {
	const out = /* @__PURE__ */ new Map();
	if (papers.length === 0) return out;
	const byId = /* @__PURE__ */ new Map();
	const byTitle = [];
	for (const paper of papers) {
		const id = arxivIdOf(paper.title);
		if (id !== "" && !byId.has(id)) byId.set(id, paper.rel);
		const normalized = normalizeTitle(paper.title);
		if (normalized.length >= 18) byTitle.push({
			normalized,
			rel: paper.rel
		});
	}
	for (const candidate of candidates) {
		const id = arxivIdOf(candidate.id);
		if (id !== "") {
			const hit = byId.get(id);
			if (hit !== void 0) {
				out.set(candidate.id, hit);
				continue;
			}
		}
		const normalized = normalizeTitle(candidate.title);
		if (normalized.length < 18) continue;
		const hit = byTitle.find((paper) => paper.normalized.includes(normalized) || normalized.includes(paper.normalized));
		if (hit !== void 0) out.set(candidate.id, hit.rel);
	}
	return out;
}
/**
* A readable title from a library file name.
*
* Files follow the paper-inbox convention (`short-title-2607.12345v1.pdf`), so
* the arXiv id tail is stripped and separators become spaces. A name that is
* only an id keeps its id rather than degrading to an empty string.
*/
function titleFromFileName(name) {
	const base = (name.split("/").pop() ?? name).replace(/\.(pdf|md)$/i, "");
	const withoutId = base.replace(/[-\s]*\d{4}\.\d{4,5}(v\d+)?$/i, "").replace(/[-_.]+/g, " ").replace(/\s+/g, " ").trim();
	return withoutId !== "" ? withoutId : base.trim();
}
/**
* The papers whose titles deserve to seed a search: the ones the user is reading
* or has finished (the same “read” rule the knowledge base uses), most recently
* touched first.
*
* A starred-but-unread paper does NOT qualify — a bookmark is not evidence that
* the direction was studied, and seeding from it would just re-search whatever
* looked interesting once.
*/
function selectSeeds(items, limit = 3) {
	return Object.entries(items).filter(([, progress]) => progress.status === "reading" || progress.status === "done").map(([rel, progress]) => ({
		rel,
		title: titleFromFileName(rel),
		status: progress.status,
		starred: progress.starred === true,
		updatedAt: typeof progress.updatedAt === "number" ? progress.updatedAt : 0
	})).filter((seed) => seed.title !== "").sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, limit));
}
/**
* Sanitize seed titles arriving from a request.
*
* Untrusted input: only non-empty strings survive, trimmed and de-duplicated
* case-insensitively, capped at `limit`. An over-long entry is dropped rather
* than truncated — a 5000-character “title” is not a paper title.
*/
function normalizeSeedTitles(raw, limit = 3) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	const seen = /* @__PURE__ */ new Set();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const title = item.trim().replace(/\s+/g, " ");
		if (title === "" || title.length > 300) continue;
		const key = title.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(title);
		if (out.length >= Math.max(0, limit)) break;
	}
	return out;
}
//#endregion
//#region src/host/net.ts
/**
* Outbound-network diagnostics shared by the host services that fetch from the
* public internet (arXiv PDFs, the arXiv API). Nothing here routes traffic —
* it only turns a low-level fetch failure into something a user can act on.
*
* Why this exists: Node's `fetch` ignores the Windows *system* proxy. On a
* machine whose only route out is a local proxy client (the usual DSH setup),
* every request therefore dies with a bare `TypeError: fetch failed` — useless,
* and especially so right after the install was migrated to a new box where the
* proxy environment was never recreated. Node ≥24 does honour the standard
* proxy variables when `NODE_USE_ENV_PROXY=1` is set, so that is what the hint
* points at.
* @module dsh-reader/host/net
*/
/** Error codes that mean "the connection never got anywhere". */
const NETWORK_CODES = /* @__PURE__ */ new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EPROTO",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT"
]);
/** First proxy URL configured in the environment ('' when none). */
function proxyUrlOf(env = process.env) {
	for (const name of [
		"HTTPS_PROXY",
		"https_proxy",
		"HTTP_PROXY",
		"http_proxy",
		"ALL_PROXY",
		"all_proxy"
	]) {
		const value = env[name];
		if (value !== void 0 && value.trim() !== "") return value.trim();
	}
	return "";
}
/** Whether the env-proxy switch Node needs to actually use `proxyUrlOf` is on. */
function envProxyEnabled(env = process.env) {
	const flag = env.NODE_USE_ENV_PROXY;
	return flag !== void 0 && flag !== "" && flag !== "0" && flag !== "false";
}
/** Whether an error looks like "the request never completed on the network". */
function isNetworkFailure(error) {
	if (!(error instanceof Error)) return false;
	if (error.name !== "TypeError" && error.name !== "AbortError" && error.name !== "TimeoutError") return false;
	const cause = error.cause;
	if (cause !== void 0 && cause !== null && typeof cause === "object") {
		const code = cause.code;
		if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
	}
	return /fetch failed|network|socket|connect|timeout|timed out/i.test(error.message);
}
/**
* Describe a failed outbound request: the raw message plus, when the failure
* looks like a blocked connection, what to check on this machine.
*/
function describeFetchError(error, url, env = process.env) {
	const message = error instanceof Error ? error.message : String(error);
	const target = `（目标 ${url}）`;
	if (!isNetworkFailure(error)) return `${message}${target}`;
	const proxy = proxyUrlOf(env);
	if (proxy !== "" && envProxyEnabled(env)) return `${message}${target}：已配置代理 ${proxy}，请确认代理客户端正在运行且端口一致（或改用其 TUN 模式）。`;
	if (proxy !== "") return `${message}${target}：检测到代理 ${proxy}，但 Node 需要 NODE_USE_ENV_PROXY=1 才会使用它。`;
	return `${message}${target}：Node 不走 Windows 系统代理。如需经代理联网，请设置 NODE_USE_ENV_PROXY=1 与 HTTPS_PROXY（并让 NO_PROXY 含 localhost,127.0.0.1），或改用代理客户端的 TUN 模式。`;
}
//#endregion
//#region src/host/semantic-scholar.ts
const S2_SEARCH_API = "https://api.semanticscholar.org/graph/v1/paper/search";
/** Fields one search/recommendation call asks for (they must all be listed). */
const S2_FIELDS = "title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf";
/** S2's own cap on `limit` per request. */
const S2_MAX_LIMIT = 100;
/** Attempts per request: 429 (public pool) and transient 5xx are both retried. */
const S2_MAX_ATTEMPTS = 3;
const S2_RETRY_BASE_MS = 1200;
/**
* Minimum spacing between S2 calls.
*
* The public pool tolerates roughly one request per second; measured 429s came
* back within a handful of rapid calls. With a key the ceiling is higher, but the
* funnel only issues a few calls per run, so one grid for both is simpler and
* slower by nothing that matters.
*/
const S2_MIN_INTERVAL_MS = 1100;
let s2NextSlot = 0;
/** Serialise S2 calls onto a ≥S2_MIN_INTERVAL_MS grid. */
async function s2Throttle() {
	const now = Date.now();
	const wait = Math.max(0, s2NextSlot - now);
	s2NextSlot = Math.max(now, s2NextSlot) + S2_MIN_INTERVAL_MS;
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
/**
* Headers for one request. No key is a valid configuration — the public pool
* answers, just slowly — so this never throws.
*/
function semanticScholarHeaders(apiKey) {
	return apiKey === "" ? {} : { "x-api-key": apiKey };
}
/** Where the API key comes from (empty = public pool). */
function semanticScholarApiKey(env = process.env) {
	return (env.S2_API_KEY ?? "").trim();
}
/** One non-empty author name list, joined the way the cards expect. */
function authorsOf(value) {
	if (!Array.isArray(value)) return "";
	return value.map((item) => {
		const record = typeof item === "object" && item !== null ? item : {};
		return typeof record.name === "string" ? record.name.trim() : "";
	}).filter((name) => name !== "").join(", ");
}
/**
* Map one S2 paper record onto the recommender's shape; null when it carries no
* usable identity (S2 sometimes returns stubs without a title or any id).
*/
function mapSemanticScholarPaper(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	const title = typeof record.title === "string" ? record.title.trim() : "";
	if (title === "") return null;
	const external = typeof record.externalIds === "object" && record.externalIds !== null ? record.externalIds : {};
	const arxiv = typeof external.ArXiv === "string" ? external.ArXiv.trim() : "";
	const paperId = typeof record.paperId === "string" ? record.paperId.trim() : "";
	const id = arxiv !== "" ? arxiv : paperId !== "" ? `s2:${paperId}` : "";
	if (id === "") return null;
	const openPdf = typeof record.openAccessPdf === "object" && record.openAccessPdf !== null ? record.openAccessPdf : {};
	const openPdfUrl = typeof openPdf.url === "string" ? openPdf.url.trim() : "";
	const year = typeof record.year === "number" ? String(record.year) : "";
	const published = typeof record.publicationDate === "string" && record.publicationDate !== "" ? record.publicationDate.slice(0, 10) : year !== "" ? `${year}-01-01` : "";
	return {
		id,
		source: "semantic-scholar",
		title,
		authors: authorsOf(record.authors),
		published,
		abstract: typeof record.abstract === "string" ? record.abstract : "",
		absUrl: typeof record.url === "string" && record.url !== "" ? record.url : arxiv !== "" ? `https://arxiv.org/abs/${arxiv}` : "",
		pdfUrl: arxiv !== "" ? `https://arxiv.org/pdf/${arxiv}` : openPdfUrl,
		...typeof record.venue === "string" && record.venue.trim() !== "" ? { venue: record.venue.trim() } : {},
		...typeof record.citationCount === "number" && Number.isFinite(record.citationCount) ? { citationCount: Math.max(0, Math.floor(record.citationCount)) } : {}
	};
}
/** S2's `year` range clause for a time window ('' when unbounded). */
function semanticScholarYearRange(days, now = Date.now()) {
	if (!Number.isFinite(days) || days <= 0) return "";
	const from = (/* @__PURE__ */ new Date(now - days * 864e5)).getFullYear();
	if (!Number.isFinite(from)) return "";
	return `${from}-`;
}
/** Run one S2 search/recommendation URL and map its `data` array. */
async function s2Request(url, apiKey, signal, fetchImpl) {
	let lastFailure = "";
	for (let attempt = 1; attempt <= S2_MAX_ATTEMPTS; attempt += 1) {
		await s2Throttle();
		try {
			const response = await fetchImpl(url.toString(), {
				signal,
				headers: semanticScholarHeaders(apiKey)
			});
			if (response.status === 429 || response.status >= 500) {
				lastFailure = response.status === 429 ? "Semantic Scholar 公共池限流（429，配置 S2_API_KEY 可提高配额）" : `semantic scholar api ${response.status}`;
				if (attempt < S2_MAX_ATTEMPTS) {
					await new Promise((resolve) => setTimeout(resolve, S2_RETRY_BASE_MS * attempt));
					continue;
				}
				throw new Error(lastFailure);
			}
			if (!response.ok) throw new Error(`semantic scholar api ${response.status}`);
			const payload = await response.json();
			const data = typeof payload === "object" && payload !== null ? payload.data : void 0;
			if (!Array.isArray(data)) return [];
			return data.map(mapSemanticScholarPaper).filter((record) => record !== null);
		} catch (error) {
			if (signal?.aborted === true) throw error;
			if (attempt >= S2_MAX_ATTEMPTS) throw error;
			lastFailure = describeFetchError(error, "semantic scholar");
			await new Promise((resolve) => setTimeout(resolve, S2_RETRY_BASE_MS * attempt));
		}
	}
	throw new Error(lastFailure === "" ? "semantic scholar 无响应" : lastFailure);
}
/**
* Fetch S2 candidates for one query.
*
* Each topic phrase is its own relevance query (the same sub-topic-per-call shape
* the arXiv source uses, so a multi-class need keeps quota per category); a
* `preciseTitle` is looked up first and flagged `isTarget`.
*/
async function fetchSemanticScholarCandidates(query, signal, fetchImpl = fetch) {
	const apiKey = semanticScholarApiKey();
	const byId = /* @__PURE__ */ new Map();
	if (query.preciseTitle !== void 0 && query.preciseTitle.trim() !== "") {
		const anchor = new URL(S2_SEARCH_API);
		anchor.searchParams.set("query", query.preciseTitle.trim());
		anchor.searchParams.set("limit", String(Math.min(query.maxCandidates, 5)));
		anchor.searchParams.set("fields", S2_FIELDS);
		for (const record of await s2Request(anchor, apiKey, signal, fetchImpl)) byId.set(record.id, {
			...record,
			isTarget: true
		});
	}
	const phrases = (query.phrases ?? []).map((phrase) => phrase.trim()).filter((phrase) => phrase !== "");
	if (phrases.length === 0) return [...byId.values()].slice(0, query.maxCandidates);
	const remaining = query.maxCandidates - byId.size;
	if (remaining <= 0) return [...byId.values()].slice(0, query.maxCandidates);
	const perTopic = Math.max(4, Math.ceil(remaining / phrases.length));
	const year = semanticScholarYearRange(query.timeWindowDays);
	for (const phrase of phrases) {
		const url = new URL(S2_SEARCH_API);
		url.searchParams.set("query", phrase);
		url.searchParams.set("limit", String(Math.min(perTopic, S2_MAX_LIMIT)));
		url.searchParams.set("fields", S2_FIELDS);
		if (year !== "") url.searchParams.set("year", year);
		if (query.typeFilter === true) url.searchParams.set("publicationTypes", "Review");
		for (const record of await s2Request(url, apiKey, signal, fetchImpl)) if (!byId.has(record.id)) byId.set(record.id, record);
	}
	return [...byId.values()].slice(0, query.maxCandidates);
}
/**
* Papers S2 considers similar to one it can identify.
*
* This is the source's distinctive trick and the reason “find similar” quality
* jumps when it is enabled: the candidate pool is built from the citation graph
* rather than from keyword overlap.
*/
async function fetchSemanticScholarSimilar(paper, limit, signal, fetchImpl = fetch) {
	const apiKey = semanticScholarApiKey();
	const arxiv = /^\d{4}\.\d{4,5}(v\d+)?$/.test(paper.id) ? paper.id : "";
	const lookup = arxiv !== "" ? `ARXIV:${arxiv}` : paper.id.startsWith("s2:") ? paper.id.slice(3) : "";
	if (lookup === "") return [];
	const url = new URL(`https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(lookup)}/recommendations`);
	url.searchParams.set("limit", String(Math.min(Math.max(1, limit), S2_MAX_LIMIT)));
	url.searchParams.set("fields", S2_FIELDS);
	return await s2Request(url, apiKey, signal, fetchImpl);
}
/** Backoff before retry N (index 0 = before the 2nd attempt), in ms. */
const ASK_RETRY_DELAYS = [800, 2e3];
/**
* Wall-clock ceiling for the retry loop. The gateway's own idle watchdog can
* spend five minutes on a single stalled attempt, so retrying unconditionally
* would leave the sidebar spinning for a quarter of an hour; past this budget
* the last failure is reported instead.
*/
const ASK_RETRY_TOTAL_BUDGET_MS = 24e4;
/**
* Whether a failed attempt is worth retrying: upstream throttling, gateway
* errors, dropped/idle connections, or the school gateway's auth-timeout
* hiccup. A 4xx that is not 408/429 (a real permission/format error) is not
* retried — retrying it just burns quota.
*
* The connection-layer family matters more here than it looks. On this machine
* `http://localhost:4000` is an autossh port-forward to the campus gateway, and
* when that tunnel blips, the openai SDK reports a bare `Connection error.` —
* a string that matches none of the HTTP-status/token patterns above. It used
* to be classified as permanent and thrown on the first try, so a ~90s tunnel
* hiccup surfaced to the user as "自动翻译检索词失败（Connection error.）"
* even though `completeText` retries. Cover the SDK/undici/socket vocabulary
* (`Connection error.`, `other side closed`, `UND_ERR_*`, …) so an idempotent
* completion is re-sent instead of failing the whole search.
*/
function isTransientAskFailure(message) {
	return /\b(?:408|429|5\d\d)\b|timed?\s?out|timeout|terminated|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+|socket hang up|fetch failed|connection (?:error|refused|reset|closed|aborted)|premature close|other side closed|network error|getaddrinfo|empty response|idle timeout/i.test(message);
}
/** Trim a failure message so a note stays a one-liner. */
function shortReason(error) {
	const collapsed = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
	return collapsed.length > 120 ? `${collapsed.slice(0, 117)}…` : collapsed;
}
/** Abortable sleep; rejects when the caller cancels during the backoff. */
function backoff(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(/* @__PURE__ */ new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(/* @__PURE__ */ new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/**
* Preset summarization lenses for one-click template generation. Each maps a
* stable key to a human label and the instruction that shapes the answer. The
* dimensions follow the user's deep-paper-reader skill (背景 / 动机 / 进展 /
* 原理方法 / 实验) plus three common academic dimensions (贡献 / 局限 / 启发).
*/
const READER_TEMPLATES = {
	background: {
		label: "背景",
		instruction: "说明本文研究的问题处于什么领域背景，该问题为什么重要，以及本文针对的是哪类场景或任务。"
	},
	motivation: {
		label: "动机",
		instruction: "说明作者做这件事的动机：现有方法存在哪些不足或空白，本文要解决的具体痛点是什么。"
	},
	progress: {
		label: "进展",
		instruction: "梳理文中涉及的相关工作进展：已有方法如何演进、各自的思路与局限，以及本文相对它们的位置。"
	},
	method: {
		label: "原理方法",
		instruction: "归纳本文的核心原理与方法：整体管线（输入 → 各模块 → 输出）、关键设计选择与为什么这样设计。"
	},
	experiment: {
		label: "实验",
		instruction: "归纳实验部分：实验设置（数据集 / 基线 / 指标）、关键结果数字、消融与对比结论，标注提升幅度。"
	},
	contribution: {
		label: "贡献",
		instruction: "用一句话加条目式列出本文的核心贡献：做了什么以前没做过的事，创新点在 idea 层面还是工程层面。"
	},
	limitation: {
		label: "局限",
		instruction: "找出本文的真实局限：数据缺陷、方法盲区、未讨论的 tradeoff、实验矛盾或过拟合风险，不做套话。"
	},
	insight: {
		label: "启发",
		instruction: "归纳这篇能给你的研究带来的启发：可借鉴的设计、作者没做而你能做的地方，以及具体的下一步机会。"
	},
	survey_background: {
		label: "综述·背景",
		instruction: "说明这篇综述所处的研究领域及其重要性：该领域为什么值得系统梳理，综述开场建立的宏观图景是什么。"
	},
	survey_scope: {
		label: "综述·范围定位",
		instruction: "归纳综述的覆盖范围与定位：它梳理了哪些子主题 / 方法族 / 时间窗，纳入与排除哪些内容，它想回答的核心问题是什么。"
	},
	survey_taxonomy: {
		label: "综述·分类体系",
		instruction: "归纳综述采用的分类法 / 组织框架：作者按什么维度把领域内的工作分类（如按感知模态、表示粒度、学习范式、应用场景），每类涵盖什么。"
	},
	survey_lineage: {
		label: "综述·方法谱系",
		instruction: "梳理综述沿线各方法家族的代表性工作与演进脉络：关键节点方法、其思路、改进链，以及它们之间的继承 / 分叉关系。"
	},
	survey_comparison: {
		label: "综述·横向比较",
		instruction: "归纳综述中的横向比较：不同方法 / 流派在数据集、指标、适用场景、代价上的差异，综述给出的对比结论或档次划分是什么。"
	},
	survey_trends: {
		label: "综述·趋势",
		instruction: "提炼综述揭示的领域趋势：近年明显的技术走向、融合或分化方向、以及作者预测的下一个热点。"
	},
	survey_challenges: {
		label: "综述·挑战与开放问题",
		instruction: "归纳综述指出的当前挑战与未解决的开放问题：公认难点、评价缺失、理论或工程瓶颈，标的每类问题的具体表现。"
	},
	survey_gap: {
		label: "综述·缺口与你的机会",
		instruction: "从综述的开放问题与空白推导出可切入的缺口：综述没覆盖或没做好的地方、可借鉴的设计，以及具体下一步研究机会。"
	},
	survey_insight: {
		label: "综述·启发",
		instruction: "总结这篇综述整体给你的启发：整个领域的骨架如何、你能站在哪个位置做出差异化贡献，以及与你自己研究方向的接口。"
	}
};
/** Human-readable label of a scope (used inside the prompt). */
function scopeLabel(scope) {
	if (scope === "full") return "论文全文";
	if (scope === "range") return "论文某一大段";
	if (scope === "page") return "当前一页";
	return "选中的一段文字";
}
/** Language rule every Chinese-default mode must respect (see module doc). */
const LANGUAGE_RULE = "始终用简体中文回答；仅以下情况允许英文（属于必要例外）：任务目标是输出另一种语言（如翻译成英文）、无法直接翻译的专有名词 / 术语 / 论文标题 / 代码 / API 名（首次出现可保留原文并附中文说明）、或用户明确要求其他语言。除此之外一律中文，不要中英混杂。";
/** Formula rule every academic mode must respect: emit renderable LaTeX.
*  The reader renders `$...$` (inline) / `$$...$$` (display) through KaTeX,
*  so ASCII handwritten math (x̂, x_m^k, σ = ε − x) must not be used. */
const FORMULA_RULE = "数学公式一律写成标准 LaTeX 并用 `$...$`（行内）或 `$$...$$`（独立行）包裹，可用 `\\hat{x}`、`x_m^{k,j}`、`\\sigma_m^{k,j}`、`\\frac{d\\hat{x}}{d\\sigma}` 这样的写法；禁止用 ASCII 手写公式（如 x̂、x_m^k、σ = ε − x 这类不带 $ 且用 ASCII 表示上下标的形式），否则公式无法渲染。";
/**
* Truncation budget for full-text contexts. A whole paper can exhaust the
* model window and drown the question near the end; keep a head + tail slice
* so the model always sees the question (injected into the system prompt
* anyway) with enough surrounding text to answer. The budget is now derived
* from the active model's advertised context window (see streamAsk), so
* full-text passages far below the window ship intact instead of being cut at
* an arbitrary 60k characters.
*/
const FULL_TEXT_HEAD = 48e3;
/**
* Fraction of a model's advertised context window reserved for the source
* text. Headroom keeps room for the system prompt, replayed history, and the
* answer itself.
*/
const WINDOW_SOURCE_FRACTION = .7;
/**
* Fallback character budget when a model's context window cannot be resolved
* or advertised. Generous, far above the old hard-coded 60k — it only applies
* when the window is unknown.
*/
const FALLBACK_CHAR_BUDGET = 12e5;
/** Per-turn cap for replayed conversation history (safety against runaway turns). */
const HISTORY_TURN_BUDGET = 8e3;
/**
* Aggregate cap on all replayed history turns combined. A long thread replayed
* verbatim floods the window with the model's own past answers — the model then
* pattern-matches to echoing them ("每个追问都返回同样的样板答案") instead of
* following the new question. Keep only the most recent turns that fit.
*/
const HISTORY_TOTAL_BUDGET = 24e3;
/**
* Slice an over-long context text to an explicit character budget; unchanged
* when within budget. The budget is derived from the model's token window
* upstream (see charBudgetForWindow). Truncation keeps a head + tail slice
* and a visible marker.
*/
function budgetText(text, budget) {
	if (budget <= 0 || text.length <= budget) return {
		text,
		truncated: false
	};
	const headLen = Math.min(FULL_TEXT_HEAD, Math.max(0, Math.floor(budget * .8)));
	return {
		text: `${text.slice(0, headLen)}\n\n[…原文过长，已超过模型上下文预算，已节选首尾部分…]\n\n${text.slice(-12e3)}`,
		truncated: true
	};
}
/**
* Convert a model's advertised token window into a conservative character
* budget for the full-text source payload. Assumes 1 token ≈ 1 char (the
* dense CJK case): for mixed/English text characters are fewer than tokens’
* worth of characters at that density, so the slice can never exceed the
* token window.
*/
function charBudgetForWindow(contextWindow) {
	return Math.floor(Math.max(contextWindow, 0) * WINDOW_SOURCE_FRACTION);
}
/** Neutral statement of what the user handed over (info only, no instruction). */
function scopeStatement(scope) {
	if (scope === "full") return "以下是用户提供的论文全文（可能较长或经节选）。";
	if (scope === "range") return "以下是用户提供的论文中连续的一段（可能跨多页）。";
	if (scope === "page") return "以下是用户提供的某一页的内容。";
	return "以下是用户选中的一段原文。";
}
/** Scope-aware instruction for the question mode. */
function questionScopeInstruction(request) {
	if (request.scope === "full") return "用户提供的是论文全文（可能较长或经节选）。请务必先聚焦用户的问题，再到原文中定位与问题最相关的章节或段落作答，不要泛泛概述全文。";
	if (request.scope === "range") return "用户提供的是论文中连续的一段（可能跨多页）。请基于该段回答问题，可通过它与前后文的联系给出完整理解。";
	if (request.scope === "page") return "用户提供的是某一页的内容。请基于该页回答；若问题需要更大范围的信息，请说明该页未给出。";
	return "用户提供的是选中的一段原文。请针对该段回答问题。";
}
/** Scope-aware instruction for the elaborate (deep-read) mode. */
function elaborateScopeInstruction(scope) {
	if (scope === "full") return "用户提供的是论文全文（可能较长或经节选）。解读时先定位与本次解读最相关的章节，再围绕它展开，不要逐段流水账。";
	if (scope === "range") return "这段可能跨多页，请把它当作一个整体来解读，并说明它在全文论证中的位置。";
	if (scope === "page") return "请解读这一页的内容，并说明它在全文中的位置与作用。";
	return "请针对这段选中的文字做深度解读。";
}
/**
* Building blocks shared by the non-question modes: 引用 + 区分原文/推断 +
* 信息不足如实说 + 中文默认。避免每个模式重复一整段长文案。
*/
const EVIDENCE_RULE = "尽量引用原文关键语句（可注明位于哪一部分或第几页）作为依据；区分「原文明确说的」与「你的合理推断」；原文没有的信息不要编造。";
const HONEST_BUDGET_RULE = "若原文过长或被节选而导致信息不足，请明确说明「该信息在原文（或已节选部分）中没有」，不要猜。";
/** Build the system prompt for one ask mode. */
function systemPromptFor(request) {
	if (request.mode === "translate") {
		if ((request.targetLang === "en" ? "英文" : "中文") === "英文") return "你是一个翻译助手。把用户提供的文本翻译成英文。只输出译文，不要输出任何解释或原文。术语、专有名词、数值、公式、代码保持准确；长句可按英文习惯适当拆分，但不要遗漏语义；保持原文的段落与列表结构。";
		return "你是一个翻译助手。把用户提供的文本翻译成中文。只输出译文，不要输出任何解释或原文。术语、专有名词、数值、公式、代码保持准确，专有名词可保留英文原名（第一次出现时可附中文说明）；不要过度意译造成歧义；保持原文的段落与列表结构。";
	}
	if (request.mode === "elaborate") return [
		"你是阅读器的精读助手，负责对用户选中的内容做深度解读。",
		elaborateScopeInstruction(request.scope),
		"请按这个结构组织解读（每部分用简短标题）：",
		"1. 核心意思：一句话点出这段主要讲了什么。",
		"2. 关键概念：解释这段里的关键术语 / 方法 / 变量，必要时保留英文原名并附中文说明。",
		"3. 逻辑与作用：这段在论文论证链中的位置——承接前面什么、引出后面什么、解决什么问题。",
		"4. 可借鉴处：这段中值得注意的方法、表述或设计（没有就略过，不要硬凑）。",
		EVIDENCE_RULE,
		HONEST_BUDGET_RULE,
		FORMULA_RULE,
		LANGUAGE_RULE
	].join("");
	if (request.mode === "summarize") return [
		"你是一个读书笔记助手。用户会提供一份 PDF 的全部划词笔记（每条标注了页码、类型与评论）。",
		"请把它们归纳成条理清晰的要点总结：按主题分组（而不是按出现顺序流水账），合并相似观点，保留每条评论的核心信息与其页码标注；如果某些评论彼此矛盾，请指出。",
		EVIDENCE_RULE,
		FORMULA_RULE,
		LANGUAGE_RULE
	].join("");
	if (request.mode === "define") return [
		"你是学术术语表助手。用户会给一个术语 / 关键词，请给出简洁的学术定义。",
		"用简体中文 1-2 句话讲清它的核心含义；若该词有常用英文全称、缩写或中文别称，请一并给出；必要时附一个最典型的例子或场景。",
		"只输出定义本身，不要客套话，不要罗列其它含义。",
		FORMULA_RULE
	].join("");
	if (request.mode === "template") {
		const template = (request.template !== void 0 ? READER_TEMPLATES[request.template] : void 0) ?? READER_TEMPLATES.background;
		return [
			"你是一个学术论文精读助手。",
			`用户会提供${scopeLabel(request.scope)}，请只针对「${template.label}」这一维度做归纳。`,
			template.instruction,
			"直接输出条理清晰的归纳内容，分点呈现，不要客套，不要输出与维度无关的内容。",
			HONEST_BUDGET_RULE,
			FORMULA_RULE,
			LANGUAGE_RULE
		].join("");
	}
	const question = request.question?.trim() ?? "";
	const isFollowUp = (request.history?.length ?? 0) > 0;
	const qBlock = question === "" ? "" : `\n[用户的问题]\n${question}\n请务必回答这个问题本身，而不是泛泛介绍文档内容。`;
	const followUpRule = isFollowUp ? "这是对同一篇文献的连续追问：前几轮已经解释过的基础内容（符号定义、公式来历、术语含义等）不要再原样复述；请直接围绕本轮新问题作答，若新问题需要，则在前几轮已有讲解的基础上只做必要的简要衔接。" : "";
	return [
		"你是一个学术阅读问答助手。",
		questionScopeInstruction(request),
		qBlock,
		followUpRule,
		"回答要求：先直接给出结论再展开依据；尽量引用原文关键语句作支撑（可注明位于哪一部分或第几页）；明确区分「原文已说明」与「原文未提及但可合理推断」；原文没有相关信息时如实说明「原文未提及」，不要编造或臆测。",
		"若原文过长或被节选而导致信息不足，请明确指出「该问题所需信息在原文(或已节选部分)中没有」，不要猜正确答案。",
		FORMULA_RULE,
		LANGUAGE_RULE
	].filter(Boolean).join("");
}
/**
* Workspace-neutral LLM service for the reader.
*/
var LlmService = class {
	channel;
	constructor(channel) {
		this.channel = channel;
	}
	/** List every live provider/model pair for the sidebar selector. */
	async listModels() {
		const out = [];
		const providers = this.channel.listProviders();
		for (const provider of providers) try {
			const models = await this.channel.listModels(provider.id);
			for (const model of models) out.push({
				provider: provider.id,
				...provider.name !== void 0 ? { providerName: provider.name } : {},
				id: model.id,
				...model.name !== void 0 ? { name: model.name } : {},
				...await this.reasoningOf(provider.id, model.id)
			});
		} catch {}
		return out;
	}
	/**
	* Resolve the adapter-owned reasoning-effort menu for one exact
	* provider/model route, or nothing when the model does not expose one (and
	* never when resolution fails — a model without reasoning info must not
	* break the whole listing).
	*/
	async reasoningOf(provider, model) {
		try {
			const reasoning = (await this.channel.resolveModelInfo(provider, model)).reasoning;
			if (reasoning === void 0 || reasoning.efforts.length === 0) return {};
			return { reasoning: {
				efforts: reasoning.efforts.map((effort) => ({
					id: effort.id,
					name: effort.name,
					...effort.description !== void 0 ? { description: effort.description } : {}
				})),
				...reasoning.defaultEffort !== void 0 ? { defaultEffort: reasoning.defaultEffort } : {}
			} };
		} catch {
			return {};
		}
	}
	/**
	* Resolve the advertised context window (tokens) of one provider/model, or
	* NaN when the window cannot be discovered (resolution threw / not
	* advertised). Used to size the full-text budget so an in-window paper ships
	* intact.
	*/
	async contextWindowOf(provider, model) {
		try {
			return (await this.channel.resolveModelInfo(provider, model)).context?.contextWindow ?? NaN;
		} catch {
			return NaN;
		}
	}
	/**
	* Stream visible text deltas for one ask request, retrying transient upstream
	* failures while no text has been emitted yet.
	*
	* Why this exists: `ctx.llm.stream` is a bare adapter call — the configured
	* provider `retryPolicy` is consumed by the agent loop, not by plain LLM
	* calls — so the school gateway's sporadic `503 Authentication timed out.
	* Please retry shortly.`, its idle-timeout teardown, and its empty
	* completions all used to reach the reader as "no answer at all". Each retry
	* is announced through `onNote` so the sidebar can show that work is ongoing
	* instead of sitting silent.
	*
	* @param request - the ask to run.
	* @param signal - caller abort; also cancels a pending backoff.
	* @param onNote - optional progress sink (transient failure / empty answer).
	* @param onReasoning - optional sink for a reasoning model's chain of
	*   thought. Deliberately a *side* channel (not part of the yielded text):
	*   thinking is progress, never the answer, and must not reach anything that
	*   treats the yielded strings as output.
	*/
	async *streamAsk(request, signal, onNote, onReasoning) {
		const startedAt = Date.now();
		for (let attempt = 1;; attempt += 1) {
			let emitted = false;
			try {
				for await (const delta of this.streamOnce(request, signal, onReasoning)) {
					emitted = true;
					yield delta;
				}
				if (emitted || attempt >= 3 || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) return;
				onNote?.({
					kind: "empty",
					attempt,
					total: 3,
					reason: "empty response"
				});
				await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2e3, signal);
			} catch (error) {
				if (emitted || signal?.aborted || attempt >= 3 || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) throw error;
				if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error;
				onNote?.({
					kind: "retry",
					attempt,
					total: 3,
					reason: shortReason(error)
				});
				await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2e3, signal);
			}
		}
	}
	/** One attempt at the ask stream (no retry). Throws on model failure. */
	async *streamOnce(request, signal, onReasoning) {
		const window = await this.contextWindowOf(request.provider, request.model);
		const budget = Number.isFinite(window) ? charBudgetForWindow(window) : FALLBACK_CHAR_BUDGET;
		const sourced = budgetText(request.text, budget);
		const question = request.mode === "question" ? request.question?.trim() ?? "" : "";
		const truncatedNote = "[以上为用户提供的原文，因过长已节选首尾；若需要的信息不在其中，请如实说明。]";
		const blocks = [];
		if (question !== "") {
			blocks.push({
				type: "text",
				text: `${scopeStatement(request.scope)}\n\n${sourced.text}`
			});
			if (sourced.truncated) blocks.push({
				type: "text",
				text: truncatedNote
			});
			blocks.push({
				type: "text",
				text: `[用户的问题]\n${question}\n请务必回答这个问题本身，而不是泛泛介绍文档内容。`
			});
		} else {
			blocks.push({
				type: "text",
				text: `${scopeStatement(request.scope)}\n\n${sourced.text}`
			});
			if (sourced.truncated) blocks.push({
				type: "text",
				text: truncatedNote
			});
		}
		const userMessage = {
			role: "user",
			text: blocks.map((block) => block.text).join("\n\n")
		};
		const historyTurns = request.history ?? [];
		const recent = [];
		let remaining = HISTORY_TOTAL_BUDGET;
		for (let i = historyTurns.length - 1; i >= 0 && remaining > 0; i -= 1) {
			const turn = historyTurns[i];
			const cappedLen = Math.min(turn.content.length, HISTORY_TURN_BUDGET);
			if (cappedLen === 0) continue;
			if (cappedLen > remaining) break;
			remaining -= cappedLen;
			recent.unshift(turn);
		}
		const messages = [];
		for (const turn of recent) {
			const text = turn.content.length > HISTORY_TURN_BUDGET ? turn.content.slice(0, HISTORY_TURN_BUDGET) : turn.content;
			messages.push({
				role: turn.role,
				text
			});
		}
		messages.push(userMessage);
		for await (const chunk of this.channel.stream({
			provider: request.provider,
			model: request.model,
			system: systemPromptFor(request),
			messages,
			temperature: .3,
			signal,
			...request.reasoningEffort !== void 0 && request.reasoningEffort !== "" ? { reasoningEffort: request.reasoningEffort } : {}
		})) if (chunk.type === "text-delta") yield chunk.text;
		else if (chunk.type === "reasoning-delta") onReasoning?.(chunk.text);
		else if (chunk.type === "finish") {
			const reason = chunk.reason;
			if (reason?.kind === "error") throw new Error(reason.failure?.message ?? "model stream ended with an error");
		}
	}
	/** One-shot completion (collected, non-streaming) for search support tasks. */
	async completeText(options) {
		for (let attempt = 1;; attempt += 1) {
			try {
				const text = await this.completeOnce(options);
				if (text !== "" || options.signal?.aborted || attempt >= 3) return text;
			} catch (error) {
				if (options.signal?.aborted || attempt >= 3) throw error;
				if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error;
			}
			await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2e3, options.signal);
		}
	}
	/** One completion attempt (no retry). */
	async completeOnce(options) {
		const messages = [{
			role: "user",
			text: options.user
		}];
		let output = "";
		for await (const chunk of this.channel.stream({
			provider: options.provider,
			model: options.model,
			system: options.system,
			messages,
			temperature: .2,
			maxTokens: options.maxTokens ?? 1024,
			signal: options.signal,
			...options.reasoningEffort !== void 0 && options.reasoningEffort !== "" ? { reasoningEffort: options.reasoningEffort } : {}
		})) if (chunk.type === "text-delta") output += chunk.text;
		else if (chunk.type === "finish") {
			const reason = chunk.reason;
			if (reason?.kind === "error") throw new Error(reason.failure?.message ?? "model completion failed");
		}
		return output.trim();
	}
	/** Stream an answer restricted to the user's own read-paper notes (KB mode). */
	async *streamKbAsk(options) {
		const startedAt = Date.now();
		for (let attempt = 1;; attempt += 1) {
			let emitted = false;
			try {
				for await (const delta of this.streamKbOnce(options)) {
					emitted = true;
					yield delta;
				}
				if (emitted || attempt >= 3 || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) return;
				await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2e3, options.signal);
			} catch (error) {
				if (emitted || options.signal?.aborted || attempt >= 3 || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) throw error;
				if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error;
				await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2e3, options.signal);
			}
		}
	}
	/** One KB ask attempt (no retry). */
	async *streamKbOnce(options) {
		const system = [
			"你是个人文献知识库助手。用户只允许你依据下面提供的「已读论文笔记」回答问题。",
			"严格以笔记内容为准：笔记里有的信息直接回答并尽量注明来自哪篇/哪条笔记；笔记里没有的信息，明确说「笔记中未涉及」，不要编造或外延。",
			"回答用简体中文，先给结论再给依据，分点呈现。",
			FORMULA_RULE
		].join("");
		const messages = [{
			role: "user",
			text: `[用户问题]\n${options.question}\n\n[已读论文笔记]\n${options.notesText}`
		}];
		for await (const chunk of this.channel.stream({
			provider: options.provider,
			model: options.model,
			system,
			messages,
			temperature: .2,
			signal: options.signal
		})) if (chunk.type === "text-delta") yield chunk.text;
		else if (chunk.type === "finish") {
			const reason = chunk.reason;
			if (reason?.kind === "error") throw new Error(reason.failure?.message ?? "model stream ended with an error");
		}
	}
};
//#endregion
//#region src/host/recommend.ts
/**
* Article recommender for the reader: turn a research need into a ranked list
* of candidate papers (with a reason each), then let the user pick what gets
* downloaded into `library/tmp/`. Sources are pluggable adapters (arXiv +
* Hugging Face Daily Papers today); a configurable query (sources, arXiv
* categories, time window, candidate count) drives the fetch, a prompt-based
* ranker scores and orders the candidates against the user's stated focus,
* and the downloaded files follow the paper-inbox naming convention
* (`<short-title>-<id>.pdf`).
*
* Downloading is a separate, explicit step — nothing lands in tmp/ unless the
* user picks it. "Give me another batch": every surfaced paper id is recorded
* in a per-workspace recall store and excluded on the next run, so batches
* never repeat until the recall is reset.
*
* The ranking uses the DSH-configured chat model (LlmService) — a couple of
* calls per request (query translation + scoring), consuming real quota.
* Downloads are plain HTTPS fetches to arXiv. All writes stay inside the
* gated `library/tmp/` directory.
* @module dsh-reader/host/recommend
*/
/** The ladder, coarse → fine. */
const RECALL_LADDER = [
	"loose",
	"medium",
	"strict"
];
/** Hard cap on how many ranked candidates are ever carried to the final list. */
const RANK_LIMIT = 30;
/**
* How many candidates the first pass pulls out of arXiv — the funnel's mouth.
*
* Measured: `max_results=1000` costs ~2.5 MB / ~6 s and is one HTTP call, so
* the pool is free (no model spend). It matters because arXiv's relevance sort
* has *already* ranked the topic: for a `visuotactile world model` need, 97% of
* the top-1000 have the topic word in the title. Taking only the top 30 threw
* away 97% of a list the API had already ordered for us.
*/
const DEFAULT_POOL_SIZE = 1e3;
const MIN_POOL_SIZE = 100;
const MAX_POOL_SIZE = 2e3;
/** HF Daily is a stream, not an index: keep its share of the pool small. */
const HF_POOL_SIZE = 40;
/** How many candidates one title-screening model call reads. */
const TITLE_BATCH = 100;
/**
* How many candidates reach the (expensive) abstract ranking. The title screen
* is ~10x cheaper per candidate than the abstract pass, so the funnel spends
* its budget there: measured 120 titles = 3.3k prompt / 148 completion, while
* 20 abstracts already cost 2.1k prompt / 2.3k completion.
*/
const RANK_BUDGET = 120;
/**
* Of `RANK_BUDGET`, how many seats are reserved for the local safety net.
*
* The title screen has real recall loss — measured on a 500-candidate pool it
* skipped "Visuotactile Affordances for Cloth Manipulation" and "Tac2Real".
* The net re-adds candidates whose title carries a word that is RARE in this
* pool (a coined/technical term is what the model tends to skip over), so a
* model miss cannot silently drop a whole sub-topic.
*/
const NET_QUOTA = 30;
/** A title word is "rare" when fewer than this share of the pool has it. */
const RARE_TITLE_SHARE = .1;
/** A rescue round's pool (only run when the funnel under-delivers). */
const RESCUE_POOL_SIZE = 200;
/**
* Minimum time window for a SURVEY hunt's rescue rungs (3 years).
*
* Reviews are retrospective by nature: with the user's usual 90-day window the
* `medium` / `strict` rungs have essentially nothing to dig up, so the type
* filter was applied to a pool that could not contain its target.
*/
const SURVEY_RESCUE_WINDOW_DAYS = 1095;
/**
* Per-rung fetch budget for the RESCUE rounds (the ladder is no longer the
* main path — the funnel is — but `medium` / `strict` still dig out papers the
* wide pool's title screen missed).
*/
const LEVEL_BUDGET = {
	loose: 30,
	medium: RANK_LIMIT,
	strict: 20
};
/** Progress wording per rung (host already emits Chinese progress strings). */
const LEVEL_LABEL = {
	loose: "粗召回（宽式 OR，按相关度）",
	medium: "收窄（实词全 AND，标题/摘要）",
	strict: "精查（短语精确匹配，标题/摘要）"
};
/**
* Which title terms deserve a safety net: the ones only a small slice of THIS
* pool carries.
*
* Two sources, because a whole sub-topic can be lost either way:
* - the **query's own signal words** — a word in most titles ("world" for a
*   world-model need) identifies nothing, but one in a few does;
* - the **pool's distinctive tokens** — a sub-topic worded differently from the
*   query (a coined system name, an alternative phrasing) is exactly what a
*   skimming title screen drops, and it is invisible to the first rule.
*
* The net then keeps one representative of each, so no sub-topic can vanish
* silently.
*/
function rareTitleTerms(candidates, extraWords = [], share = RARE_TITLE_SHARE) {
	const total = candidates.length;
	const titles = candidates.map((record) => record.title.toLowerCase());
	const threshold = total < 50 ? Number.POSITIVE_INFINITY : share;
	const rare = /* @__PURE__ */ new Set();
	for (const word of new Set(extraWords)) {
		if (word === "") continue;
		if (titles.filter((title) => title.includes(word)).length / Math.max(1, total) < threshold) rare.add(word);
	}
	const counts = /* @__PURE__ */ new Map();
	for (const title of titles) for (const token of new Set(title.split(/[^a-z0-9]+/))) {
		if (token.length < 5) continue;
		counts.set(token, (counts.get(token) ?? 0) + 1);
	}
	for (const [token, count] of counts) if (count / Math.max(1, total) < threshold) rare.add(token);
	return rare;
}
/** Extract `{"i":…}`-style index arrays a title-screen reply may use. */
function parseTitlePicks(raw, count) {
	const json = sanitizeJsonLiterals(raw);
	const start = json.indexOf("[");
	const end = json.lastIndexOf("]");
	const candidates = [];
	if (start >= 0 && end > start) try {
		const parsed = JSON.parse(json.slice(start, end + 1));
		if (Array.isArray(parsed)) candidates.push(...parsed);
	} catch {}
	if (candidates.length === 0) for (const match of json.matchAll(/\d+/g)) candidates.push(Number(match[0]));
	const out = [];
	for (const item of candidates) {
		const value = typeof item === "number" ? item : typeof item === "object" && item !== null && typeof item.i === "number" ? item.i : NaN;
		if (Number.isInteger(value) && value >= 0 && value < count && !out.includes(value)) out.push(value);
	}
	return out;
}
/** One scoring batch — ≥40 candidates in a single model call dilutes attention. */
const RANK_CHUNK = 20;
/**
* How many model calls run at once.
*
* The funnel issues many small, independent calls (11 title batches + 6 rank
* batches for a 1000-paper pool). Serially that measured **476 s** end to end;
* the gateway itself is fast (a title batch answers in ~2.8 s, and four
* concurrent calls finish in ~2.1 s), so the wall time was pure waiting. Four
* in flight is what the gateway was measured to absorb comfortably.
*/
const MODEL_CONCURRENCY = 4;
/** Run `task` over `items` with bounded concurrency, preserving input order. */
async function mapPool$1(items, limit, task) {
	const results = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			results[index] = await task(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}
/**
* Quality gate from the reader's agreed evaluation standard: papers whose AI
* relevance score is at or below this are dropped before anything is shown.
*/
const MIN_KEEP_SCORE = 30;
const ARXIV_API$1 = "https://export.arxiv.org/api/query";
const HF_DAILY_API = "https://huggingface.co/api/daily_papers";
/**
* Retry budget for one arXiv call.
*
* A 1000-result request occasionally answers `HTTP 500` or stalls past 50s
* (both observed while measuring this feature), so a single attempt would make
* the whole funnel fail intermittently. 429 (per-IP throttle) is retried too.
*/
const ARXIV_MAX_ATTEMPTS = 3;
const ARXIV_RETRY_BASE_MS = 1500;
/**
* Minimum spacing between arXiv API calls.
*
* The ladder multiplies the number of calls (per level: one per phrase), and
* arXiv throttles by egress IP — a shared campus/proxy IP hits 429 easily. The
* probes behind this feature measured reliable responses with ~1.2s spacing.
*/
const ARXIV_MIN_INTERVAL_MS = 1200;
let arxivNextSlot$1 = 0;
/** Serialise arXiv calls onto a ≥ARXIV_MIN_INTERVAL_MS grid. */
async function arxivThrottle$1() {
	const now = Date.now();
	const wait = Math.max(0, arxivNextSlot$1 - now);
	arxivNextSlot$1 = Math.max(now, arxivNextSlot$1) + ARXIV_MIN_INTERVAL_MS;
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
/** Split an Atom XML response into entry chunks. */
function splitAtomEntries(xml) {
	const out = [];
	let from = 0;
	while (true) {
		const start = xml.indexOf("<entry>", from);
		if (start < 0) break;
		const end = xml.indexOf("</entry>", start);
		if (end < 0) break;
		out.push(xml.slice(start, end + 8));
		from = end + 8;
	}
	return out;
}
/** Extract one field from an Atom entry (first match, XML-unescaped). */
function atomField(entry, tag) {
	const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(entry);
	if (match === null) return "";
	return match[1]?.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/\s+/g, " ").trim() ?? "";
}
/**
* Every author of one Atom entry, comma-separated.
*
* arXiv emits one `<author><name>…</name></author>` per author, so the generic
* `atomField` (non-global regex) returned only the FIRST — the card and the
* scorer both treat the field as a list, and `bias: 'classic'` leans on it.
*/
function atomAuthors(entry) {
	const names = [];
	for (const match of entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)) {
		const name = atomField(`<name>${match[1] ?? ""}</name>`, "name");
		if (name !== "") names.push(name);
	}
	return names.join(", ");
}
/**
* arXiv's own `submittedDate:[…]` range clause, or '' when unbounded.
*
* This is what makes the panel's "time window" mean what it says. The window
* used to be applied *client-side*, after fetching a date-sorted batch — and
* only on the extra recency pass, so the 1000-paper main pool ignored it
* entirely. Measured, pushing the range into the query AND-keeps the relevance
* sort working: for a `visuotactile world model` need in cs.RO the pool goes
* 17077 → **1492** for a 90-day window while the top hits are unchanged
* (Compact Visuotactile World Models / TACO / FeelWorld), whereas date-sorting
* the same windowed query returns pure noise. So: hard filter on the server,
* relevance order on the client.
*/
function arxivDateRange(days, now = Date.now()) {
	if (!Number.isFinite(days) || days <= 0) return "";
	const pad = (value) => String(value).padStart(2, "0");
	const stamp = (date, end = false) => `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${end ? "2359" : "0000"}`;
	return `submittedDate:[${stamp(/* @__PURE__ */ new Date(now - days * 864e5))} TO ${stamp(new Date(now), true)}]`;
}
/** Run one arXiv query (a single phrase + categories) and parse its entries. */
async function fetchArxivOne(query, signal, fetchImpl, exactOnly = false) {
	const level = query.level ?? "loose";
	const sortBy = query.sortBy ?? "relevance";
	const search = [exactOnly ? buildArxivExactSearch(query.phrases) : buildArxivSearch(query.phrases, query.categories, query.typeFilter, level), arxivDateRange(query.timeWindowDays)].filter((part) => part !== "").join(" AND ");
	if (search === "") return [];
	const url = new URL(ARXIV_API$1);
	url.searchParams.set("search_query", search);
	url.searchParams.set("max_results", String(query.maxCandidates));
	url.searchParams.set("sortBy", sortBy);
	url.searchParams.set("sortOrder", "descending");
	let response = null;
	let failure = "";
	for (let attempt = 1; attempt <= ARXIV_MAX_ATTEMPTS; attempt += 1) {
		await arxivThrottle$1();
		try {
			const current = await fetchImpl(url.toString(), { signal });
			if (current.status === 429 || current.status >= 500) {
				failure = current.status === 429 ? "arXiv 检索被限流（429，按出口 IP 计）" : `arxiv api ${current.status}`;
				if (attempt < ARXIV_MAX_ATTEMPTS) {
					await new Promise((resolve) => setTimeout(resolve, ARXIV_RETRY_BASE_MS * attempt));
					continue;
				}
				throw new Error(current.status === 429 ? `${failure}，请稍后重试或更换代理出口` : failure);
			}
			response = current;
			break;
		} catch (error) {
			if (signal?.aborted === true) throw error;
			if (attempt >= ARXIV_MAX_ATTEMPTS) throw error;
			failure = error instanceof Error ? error.message : String(error);
			await new Promise((resolve) => setTimeout(resolve, ARXIV_RETRY_BASE_MS * attempt));
		}
	}
	if (response === null) throw new Error(failure === "" ? "arxiv api 无响应" : failure);
	if (!response.ok) throw new Error(`arxiv api ${response.status}`);
	const xml = await response.text();
	const records = [];
	for (const entry of splitAtomEntries(xml)) {
		const id = (atomField(entry, "id") || "").split("/abs/").pop() ?? "";
		const published = atomField(entry, "published").slice(0, 10);
		if (id === "" || atomField(entry, "title") === "") continue;
		records.push({
			id,
			source: "arxiv",
			title: atomField(entry, "title"),
			authors: atomAuthors(entry),
			published,
			abstract: atomField(entry, "summary"),
			absUrl: `https://arxiv.org/abs/${id}`,
			pdfUrl: `https://arxiv.org/pdf/${id}`
		});
	}
	return records;
}
/**
* Fetch arXiv candidates for one set of phrases at one rung of the ladder.
*
* Each phrase is queried as its own sub-topic (separate arXiv call) so a
* multi-class need — "force arrays + GelSight + e-skin + magnetic" — gets quota
* per category instead of one big combined query drowning the rarer ones;
* results are merged and de-duped. `query.level` / `query.sortBy` are carried
* into every sub-query, so one call == one rung of the coarse→fine ladder.
*/
async function fetchArxivCandidates(query, signal, fetchImpl = fetch) {
	const phrases = (query.phrases ?? []).map((p) => p.trim()).filter((p) => p !== "");
	const byId = /* @__PURE__ */ new Map();
	if (query.preciseTitle !== void 0 && query.preciseTitle.trim() !== "") {
		const exact = await fetchArxivOne({
			...query,
			phrases: [query.preciseTitle],
			maxCandidates: Math.min(query.maxCandidates, 8)
		}, signal, fetchImpl, true);
		for (const record of exact) byId.set(record.id, {
			...record,
			isTarget: true
		});
	}
	if (phrases.length === 0) return [...byId.values()].slice(0, query.maxCandidates);
	const remaining = query.maxCandidates - byId.size;
	if (remaining <= 0) return [...byId.values()].slice(0, query.maxCandidates);
	const typeFilter = query.typeFilter === true || wantsPublicationType(phrases);
	const topicPhrases = phrases.filter((phrase) => !isPublicationTypePhrase(phrase));
	const jobs = topicPhrases.length > 0 ? topicPhrases.map((phrase) => [phrase]) : [[]];
	const perTopic = Math.max(4, Math.ceil(remaining / jobs.length));
	for (const job of jobs) {
		const subQuery = {
			...query,
			phrases: job,
			typeFilter,
			maxCandidates: perTopic
		};
		for (const record of await fetchArxivOne(subQuery, signal, fetchImpl)) if (!byId.has(record.id)) byId.set(record.id, record);
	}
	return [...byId.values()].slice(0, query.maxCandidates);
}
/**
* Words without signal for a coarse keyword filter ("a", "the", "for", …).
* Kept conservative so no distinctive topic word is ever dropped.
*/
const COARSE_STOPWORDS = /* @__PURE__ */ new Set([
	"a",
	"an",
	"the",
	"of",
	"for",
	"and",
	"or",
	"in",
	"on",
	"with",
	"to",
	"from",
	"at",
	"by",
	"via",
	"over",
	"under",
	"its",
	"their",
	"our",
	"this",
	"that",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"as",
	"it",
	"we",
	"can",
	"do"
]);
/** Split a phrase into lowercase topic words, dropping stopwords. */
function coarsePhraseWords(phrase) {
	return phrase.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== "" && !COARSE_STOPWORDS.has(word));
}
/**
* Generic domain words that add little recall signal on arXiv (any paper may
* mention "force" / "sensing" / "model"). Excluding them keeps the keyword-OR
* recall boost tight — otherwise a long descriptive phrase would drag in every
* recent paper that happens to use a generic word.
*/
const ARXIV_GENERIC_WORDS = /* @__PURE__ */ new Set([
	"force",
	"based",
	"vision",
	"arrays",
	"array",
	"sensing",
	"sensor",
	"flexible",
	"learning",
	"model",
	"models",
	"system",
	"systems",
	"data",
	"method",
	"methods",
	"approach",
	"framework",
	"towards",
	"toward",
	"using",
	"use",
	"real",
	"large",
	"multi",
	"new",
	"object",
	"objects",
	"robot",
	"robots",
	"task",
	"tasks",
	"paper",
	"deep",
	"neural",
	"networks",
	"network"
]);
/**
* High-signal words of a phrase for the arXiv keyword-OR recall boost.
* Stopwords and generic domain words are dropped; short tokens are skipped.
*/
function arxivPhraseWords(phrase) {
	return coarsePhraseWords(phrase).filter((word) => word.length >= 4 && !ARXIV_GENERIC_WORDS.has(word)).slice(0, 5);
}
/**
* How many signal words a phrase must have before it is treated as a whole
* paper TITLE rather than a topic phrase. Titles carry coined model names
* (`ViTacFormer`, `RETRO`) that occur in exactly one record, so ANDing them
* matches nothing — measured: the AND form of a full title returns 0-1 hits.
*/
const TITLE_PHRASE_WORDS = 5;
/**
* One phrase's group expression at a given rung of the ladder.
*
* - `loose` — the historical `(all:"phrase" OR all:w1 OR …)`. Kept as the
*   recall net, but ONLY ever issued relevance-sorted: date-sorting this pool
*   is what returned Gaussian-Splatting papers for a tactile need.
* - `medium` — the signal words ARE the query, ANDed inside title/abstract.
*   `representation` stops being a noise amplifier once `tactile` must also be
*   present. A title-like phrase cannot be ANDed (see `TITLE_PHRASE_WORDS`), so
*   it degrades to the loose shape restricted to ti/abs.
* - `strict` — the verbatim phrase in title/abstract, i.e. papers that name
*   the topic itself.
*/
function arxivPhraseGroup(phrase, level = "loose") {
	const trimmed = phrase.trim();
	const words = trimmed.includes(" ") ? arxivPhraseWords(trimmed) : [];
	if (level === "strict") return `(ti:"${trimmed}" OR abs:"${trimmed}")`;
	if (level === "medium") {
		if (words.length === 0) return `(ti:"${trimmed}" OR abs:"${trimmed}")`;
		if (words.length >= TITLE_PHRASE_WORDS) return `(ti:"${trimmed}" OR abs:"${trimmed}" OR ${words.map((word) => `ti:${word} OR abs:${word}`).join(" OR ")})`;
		return words.map((word) => `(ti:${word} OR abs:${word})`).join(" AND ");
	}
	const terms = [trimmed.includes(" ") ? `all:"${trimmed}"` : `all:${trimmed}`, ...words.map((word) => `all:${word}`)];
	return terms.length === 1 ? terms[0] : `(${terms.join(" OR ")})`;
}
/**
* Words that name the KIND of paper rather than a topic.
*
* These must never be OR'd into the topic group: `... OR all:survey` turned a
* "综述" search into "anything mentioning the topic OR anything mentioning
* survey" — measured against arXiv, 10035 hits instead of 19, which is why the
* ranker had to sift 80 mostly-irrelevant papers and surfaced two 32-point
* leftovers. They become a title-field AND filter instead (see
* `buildArxivSearch`).
*/
const PUBLICATION_TYPE_WORDS = /* @__PURE__ */ new Set([
	"survey",
	"surveys",
	"review",
	"reviews",
	"overview",
	"overviews",
	"tutorial",
	"tutorials",
	"taxonomy",
	"systematic review",
	"literature review",
	"survey paper",
	"review paper",
	"state of the art",
	"综述",
	"回顾",
	"研究进展",
	"文献综述"
]);
/** The arXiv title filter used when the need asks for a survey-like paper. */
const PUBLICATION_TYPE_FILTER = "(ti:survey OR ti:review OR ti:overview OR ti:tutorial)";
/**
* Whether one search phrase names a publication type ("survey" / "综述") rather
* than a topic. Trailing filler ("survey paper") is ignored.
*/
function isPublicationTypePhrase(phrase) {
	const normalized = phrase.trim().toLowerCase().replace(/[.。!！]+$/, "").replace(/\s+/g, " ");
	if (normalized === "") return false;
	return PUBLICATION_TYPE_WORDS.has(normalized);
}
/** Whether the phrase list asks for survey-like literature. */
function wantsPublicationType(phrases) {
	return phrases.some(isPublicationTypePhrase);
}
/**
* Verbatim exact-phrase arXiv query (no keyword OR, no categories) — used by
* the 'precise' mode to anchor on the exact cited title without letting broad
* keyword recall drown it out. Each phrase becomes `all:"phrase"` OR'd.
*/
function buildArxivExactSearch(phrases) {
	const groups = phrases.map((p) => p.trim()).filter((p) => p !== "").map((p) => p.includes(" ") ? `all:"${p}"` : `all:${p}`);
	return groups.length === 0 ? "" : groups.length === 1 ? groups[0] : `(${groups.join(" OR ")})`;
}
/**
* Build an arXiv search query string from phrases + categories + ladder rung.
*
* Topic phrases are alternatives (OR within the group): a paper matching any
* one may be a candidate. HOW that group is written depends on `level` — see
* `arxivPhraseGroup`; the ladder is what fixes the "not on topic" complaint.
*
* A phrase that names a publication TYPE is pulled out of that OR and ANDed in
* as a title filter instead (`(ti:survey OR ti:review OR …)`), which is what
* makes "力触仿真的综述" return reviews rather than a firehose.
*
* Categories are OR'd so selecting several never narrows the intersection to
* zero. Groups join with AND. A type-only phrase list (no topic) still works:
* it yields surveys within the selected categories.
*/
function buildArxivSearch(phrases, categories, typeFilter = wantsPublicationType(phrases), level = "loose") {
	const parts = [];
	const phraseList = phrases.map((p) => p.trim()).filter((p) => p !== "");
	const catList = categories.map((c) => c.trim()).filter((c) => c !== "");
	const topicList = phraseList.filter((phrase) => !isPublicationTypePhrase(phrase));
	if (topicList.length > 0) {
		const groups = topicList.map((phrase) => arxivPhraseGroup(phrase, level));
		parts.push(groups.length === 1 ? groups[0] : `(${groups.join(" OR ")})`);
	}
	if (typeFilter || topicList.length !== phraseList.length) parts.push(PUBLICATION_TYPE_FILTER);
	if (catList.length > 0) {
		const catExpr = catList.map((c) => `cat:${c}`);
		parts.push(catExpr.length === 1 ? catExpr[0] : `(${catExpr.join(" OR ")})`);
	}
	return parts.join(" AND ");
}
/**
* Cheap, zero-cost relevance gate for sources that fetch a *stream* (HF Daily
* is the recent top-papers feed — not queryable server-side).
*
* A paper is kept when its title + abstract carry **at least two different topic
* words**, or one of the phrases verbatim. The old rule was "any single word",
* which let almost the whole feed through: for a `tactile representation
* learning` need, 29 of 50 daily papers passed — via `learning`, a word that says
* nothing about the topic (measured: *Learning to Discover Interesting
* Mathematics*). The bar falls back to one word only when nothing reaches two, so
* a thin day still reaches the ranker instead of dead-ending on an empty pool.
*/
function coarseFilterPapers(records, phrases) {
	const topicPhrases = phrases.filter((phrase) => !isPublicationTypePhrase(phrase));
	const words = [...new Set(topicPhrases.flatMap(coarsePhraseWords))];
	if (words.length === 0) return [...records];
	const verbatim = topicPhrases.map((phrase) => phrase.trim().toLowerCase()).filter((phrase) => phrase.includes(" "));
	/** Distinct topic words this record carries (a verbatim phrase counts as all). */
	const hits = (record) => {
		const text = `${record.title} ${record.abstract}`.toLowerCase();
		if (verbatim.some((phrase) => text.includes(phrase))) return words.length;
		let count = 0;
		for (const word of words) if (text.includes(word)) count += 1;
		return count;
	};
	const scored = records.map((record) => ({
		record,
		count: hits(record)
	}));
	const required = Math.min(2, words.length);
	const kept = scored.filter((entry) => entry.count >= required);
	if (kept.length > 0) return kept.map((entry) => entry.record);
	const loose = scored.filter((entry) => entry.count >= 1);
	return loose.length > 0 ? loose.map((entry) => entry.record) : [...records];
}
/** Fetch candidates from the Hugging Face Daily Papers endpoint. */
async function fetchHfDailyCandidates(query, signal, fetchImpl = fetch) {
	const url = new URL(HF_DAILY_API);
	url.searchParams.set("limit", String(Math.min(query.maxCandidates, 50)));
	if (query.timeWindowDays > 0) {
		const since = (/* @__PURE__ */ new Date(Date.now() - query.timeWindowDays * 864e5)).toISOString().slice(0, 10);
		url.searchParams.set("since", since);
	}
	const response = await fetchImpl(url.toString(), { signal });
	if (!response.ok) throw new Error(`hf daily ${response.status}`);
	const payload = await response.json();
	if (!Array.isArray(payload)) return [];
	const out = [];
	for (const item of payload) {
		const paper = typeof item === "object" && item !== null ? item.paper : void 0;
		if (paper === void 0) continue;
		const title = typeof paper.title === "string" ? paper.title : "";
		const id = typeof paper.id === "string" ? paper.id : "";
		if (title === "" || id === "") continue;
		const authors = Array.isArray(paper.authors) ? paper.authors.map((a) => typeof a.name === "string" ? a.name : "").join(", ") : "";
		const abstract = typeof paper.summary === "string" && paper.summary.trim() !== "" ? paper.summary : typeof paper.abstract === "string" ? paper.abstract : "";
		out.push({
			id,
			source: "hf-daily",
			title,
			authors,
			published: typeof paper.publishedAt === "string" ? paper.publishedAt.slice(0, 10) : "",
			abstract,
			absUrl: `https://arxiv.org/abs/${id}`,
			pdfUrl: `https://arxiv.org/pdf/${id}`
		});
	}
	return coarseFilterPapers(out, query.phrases);
}
/** Build the tmp filename per the paper-inbox convention (short title-id). */
function paperFileName(title, id) {
	const words = [];
	for (const word of title.toLowerCase().split(/[^a-z0-9]+/)) if (word !== "") words.push(word);
	const core = words.slice(0, 6).join("-").slice(0, 60);
	const safeId = id.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80);
	return `${core !== "" ? core : "paper"}-${safeId !== "" ? safeId : "unknown"}.pdf`;
}
/**
* Does this buffer end like a complete PDF?
*
* Three papers in `library/tmp/` were once written out truncated (32%, 68% and
* 94% of their real size) and every open of them failed with "Invalid PDF
* structure". A PDF's cross-reference table and trailer live at the *end* of
* the file, so a download that stopped early is missing `%%EOF` entirely while
* still starting with `%PDF-` — which is why the existing header check let it
* through. Checking the tail is the cheap test that actually catches it
* (conforming PDFs keep `%%EOF` within the last 1 KB; the window is generous).
*
* @param bytes - the downloaded payload.
*/
function looksLikeCompletePdf(bytes) {
	if (bytes.byteLength < 32) return false;
	const tail = bytes.subarray(Math.max(0, bytes.byteLength - 4096));
	return new TextDecoder("latin1").decode(tail).includes("%%EOF");
}
/**
* The same verdict for a file already on disk.
*
* Reads only the tail, so re-validating a 20 MB paper costs one 4 KB read
* instead of loading it into memory.
*
* @param target - absolute path to test.
* @param size - its size in bytes (the caller has already stat'ed it).
*/
async function fileEndsLikeCompletePdf(target, size) {
	const window = Math.min(4096, size);
	if (window < 32) return false;
	try {
		const handle = await promises.open(target, "r");
		try {
			const buffer = new Uint8Array(window);
			await handle.read(buffer, 0, window, size - window);
			return looksLikeCompletePdf(buffer);
		} finally {
			await handle.close();
		}
	} catch {
		return false;
	}
}
/**
* Hosts a picked paper may be downloaded from.
*
* The download is a plain server-side fetch of a client-supplied URL, so without
* a list it was an open proxy: any address (including the local network) could be
* fetched and its body written into the library. Only the sources this reader
* actually talks to are allowed.
*/
const ALLOWED_DOWNLOAD_HOSTS = /* @__PURE__ */ new Set([
	"arxiv.org",
	"export.arxiv.org",
	"huggingface.co",
	"openreview.net",
	"pdfs.semanticscholar.org"
]);
/** Whether a pick's `pdfUrl` is a plain HTTPS URL on an allowed host. */
function isAllowedPdfUrl(raw) {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" && ALLOWED_DOWNLOAD_HOSTS.has(url.hostname.toLowerCase());
	} catch {
		return false;
	}
}
/** Refuse absurdly large bodies instead of streaming them into the library. */
const MAX_PDF_BYTES = 80 * 1024 * 1024;
/**
* Floor and ceiling for one paper's transfer, in milliseconds.
*
* The old rule was a flat 90 s, which quietly encoded an assumption about
* bandwidth: 90 s only finishes a 25 MB paper when the link sustains 285 KB/s.
* Measured from this machine, arXiv serves through a SIN CDN edge at 20–75 KB/s
* (25 MB ÷ 50 KB/s ≈ 8.5 min) for the *same* file whose DNS/TLS/TTFB are all
* fast — so the flat timeout failed every large paper while small ones passed,
* which reads to a user as "downloads just hang".
*
* A timeout is meant to catch a stalled transfer, not to cap total duration, so
* scale it by the declared size at a pessimistic rate and clamp it:
*   timeout = clamp(declared / MIN_BYTES_PER_SEC, FLOOR, CEIL)
* With an unknown size the ceiling applies (the rate watch below still catches
* a truly stalled socket).
*/
const DOWNLOAD_MIN_BYTES_PER_SEC = 24 * 1024;
const DOWNLOAD_TIMEOUT_FLOOR_MS = 6e4;
const DOWNLOAD_TIMEOUT_CEIL_MS = 40 * 6e4;
/**
* How long a transfer may go without receiving a single byte before it counts
* as stalled. This is the honest liveness signal for a slow-but-moving link:
* a 20 KB/s transfer keeps resetting it, a dead socket does not.
*/
const DOWNLOAD_STALL_MS = 9e4;
/**
* Timeout for a transfer of `declared` bytes (0 = unknown).
* @param declared - expected body size from `content-length`, or 0.
*/
function downloadTimeoutMs(declared) {
	if (!Number.isFinite(declared) || declared <= 0) return DOWNLOAD_TIMEOUT_CEIL_MS;
	const needed = declared / DOWNLOAD_MIN_BYTES_PER_SEC * 1e3;
	return Math.round(Math.min(DOWNLOAD_TIMEOUT_CEIL_MS, Math.max(DOWNLOAD_TIMEOUT_FLOOR_MS, needed)));
}
/** Hitting this means the transfer is overwritten from scratch, not resumed. */
async function removeIfPresent(target) {
	await promises.unlink(target).catch(() => void 0);
}
/**
* Bytes already staged in the `.part` sidecar (0 when absent).
*
* Transfers land in `<name>.pdf.part` and are only renamed onto the real name
* once they validate, so an interrupted download can neither masquerade as a
* finished paper nor pollute the library listing — while the bytes already paid
* for on a 20 KB/s link survive for the next attempt to resume from.
*/
async function partOffsetFor(partPath) {
	try {
		const { size } = await promises.stat(partPath);
		return size > 0 ? size : 0;
	} catch {
		return 0;
	}
}
/** Read the first `n` bytes of a file as latin1 (so binary cannot throw). */
async function readHead(target, n) {
	try {
		const handle = await promises.open(target, "r");
		try {
			const buffer = new Uint8Array(n);
			const { bytesRead } = await handle.read(buffer, 0, n, 0);
			return new TextDecoder("latin1").decode(buffer.subarray(0, bytesRead));
		} finally {
			await handle.close();
		}
	} catch {
		return "";
	}
}
/**
* Write a response body to `target`, appending after `append` bytes.
*
* Streams rather than buffering: the old `arrayBuffer()` path held a whole
* paper in the heap and could only report "downloading…", which is exactly why
* a slow-but-alive transfer looked indistinguishable from a hung one.
*
* Also enforces the two liveness rules the flat timeout used to conflate:
*  - the socket must keep producing bytes (`DOWNLOAD_STALL_MS` of silence ends
*    it), and
*  - the total is capped by the caller's timeout, which is now size-aware.
*
* @returns the number of bytes written by THIS call (not counting `append`).
*/
async function streamToFile(body, target, options) {
	const reader = body.getReader();
	const sink = createWriteStream(target, {
		flags: options.append > 0 ? "r+" : "w",
		start: options.append > 0 ? options.append : void 0
	});
	let written = 0;
	let stallTimer;
	const watchdog = new AbortController();
	const resetStall = () => {
		if (stallTimer !== void 0) clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			watchdog.abort(/* @__PURE__ */ new Error("transfer stalled"));
		}, DOWNLOAD_STALL_MS);
		stallTimer.unref?.();
	};
	const deadline = AbortSignal.timeout(options.timeoutMs);
	const onAbort = () => {
		reader.cancel(/* @__PURE__ */ new Error("download aborted")).catch(() => void 0);
	};
	const signals = [
		watchdog.signal,
		deadline,
		options.signal
	].filter((s) => s !== void 0);
	const combined = AbortSignal.any(signals);
	try {
		combined.addEventListener("abort", onAbort, { once: true });
		resetStall();
		for (;;) {
			if (combined.aborted) throw combined.reason instanceof Error ? combined.reason : /* @__PURE__ */ new Error("download aborted");
			const { done, value } = await reader.read();
			if (done) break;
			if (value === void 0) continue;
			written += value.byteLength;
			if (options.append + written > options.limit) throw new Error("pdf too large");
			resetStall();
			if (!sink.write(value)) await new Promise((resolve) => {
				sink.once("drain", resolve);
			});
		}
		await new Promise((resolve, reject) => {
			sink.end((error) => {
				error == null ? resolve() : reject(error);
			});
		});
		return written;
	} catch (error) {
		sink.destroy();
		await reader.cancel().catch(() => void 0);
		throw error;
	} finally {
		if (stallTimer !== void 0) clearTimeout(stallTimer);
		combined.removeEventListener("abort", onAbort);
	}
}
/** Accept only the three fit-verdict ids; anything else is dropped. */
function asVerdict(value) {
	if (typeof value !== "string") return void 0;
	const raw = value.trim().toLowerCase();
	if (raw === "high" || raw === "medium" || raw === "low") return raw;
}
/**
* Escape raw control characters that appear INSIDE JSON string literals.
*
* JSON forbids a literal newline/tab in a string, but a model writing a long
* Chinese overview or a multi-line fit note emits them anyway — and one such
* character makes the whole array (and every object in it) unparseable. The
* scanner only rewrites characters while inside a string, so the structure
* outside strings is untouched.
*/
function sanitizeJsonLiterals(raw) {
	let out = "";
	let inString = false;
	let escaped = false;
	for (const ch of raw) {
		if (inString) {
			if (escaped) {
				escaped = false;
				out += ch;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				out += ch;
				continue;
			}
			if (ch === "\"") {
				inString = false;
				out += ch;
				continue;
			}
			if (ch === "\n") {
				out += "\\n";
				continue;
			}
			if (ch === "\r") {
				out += "\\r";
				continue;
			}
			if (ch === "	") {
				out += "\\t";
				continue;
			}
			out += ch;
			continue;
		}
		if (ch === "\"") inString = true;
		out += ch;
	}
	return out;
}
/**
* Explain an empty result by its REAL cause.
*
* A single message ("模型没有返回任何可用评分") used to be thrown for every empty
* outcome — including a pool of zero, where no model call ever happened. Users
* read it as a model failure and pressed 重新生成 forever, which cannot possibly
* help. The cause decides the fix, so the cause is what the message names.
*/
function describeEmptyRound(input) {
	const phraseText = input.phrases.length > 0 ? `当前检索词：${input.phrases.join(" / ")}。` : "";
	if (input.pooled === 0) {
		if (input.fetched > 0) return `数据源返回的 ${input.fetched} 篇候选都已经看过了（「换一批」会跳过已看过的论文），所以这一批没有新内容。可以点「重置已见记录」后再搜，或换一组英文检索词。`;
		return `${input.failedSources.length > 0 ? `数据源 ${input.failedSources.join(" / ")} 没有返回任何结果（通常是网络或代理问题）` : input.windowDays > 0 ? `在「近 ${input.windowDays} 天」时间窗内没有检索到候选` : "没有检索到任何候选"}。${phraseText}可以放宽「时间窗」、改用更具体的英文检索词，或检查网络后重试。`;
	}
	if (input.enteredRank === 0) return `候选池有 ${input.pooled} 篇，但标题初筛没有挑出相关论文。${phraseText}建议改用更具体的英文检索词，或把「时间窗」放宽后重试。`;
	if (input.unscored > 0) return `模型对 ${input.unscored} 篇候选都未返回可解析的评分（网关可能返回了空响应），请点「重新生成」重试`;
	return "模型没有返回任何可用评分，请点「重新生成」重试";
}
/**
* Pluggable article recommender. `recommend()` only fetches + ranks (the user
* picks what to download); `downloadPicks()` saves chosen papers into tmp/.
*/
var RecommendService = class RecommendService {
	gate;
	llm;
	storageDir;
	sources = {
		arxiv: {
			id: "arxiv",
			label: "arXiv",
			fetchCandidates: fetchArxivCandidates
		},
		"hf-daily": {
			id: "hf-daily",
			label: "Hugging Face Daily",
			fetchCandidates: fetchHfDailyCandidates
		},
		"semantic-scholar": {
			id: "semantic-scholar",
			label: "Semantic Scholar",
			fetchCandidates: fetchSemanticScholarCandidates
		}
	};
	constructor(gate, llm, storageDir) {
		this.gate = gate;
		this.llm = llm;
		this.storageDir = storageDir;
	}
	/** Directory the per-workspace recall records live in (test-injectable). */
	recallDir() {
		return this.storageDir ?? defaultReaderStorageDir();
	}
	/** Per-workspace recall path (<storageDir>/recommend/<hash>.json). */
	recallPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.recallDir(), `recommend-${hash}.json`);
	}
	async loadRecall(canonicalCwd) {
		try {
			const raw = await promises.readFile(this.recallPath(canonicalCwd), "utf8");
			const parsed = JSON.parse(raw);
			return { visitedIds: Array.isArray(parsed.visitedIds) ? parsed.visitedIds : [] };
		} catch {
			return { visitedIds: [] };
		}
	}
	/**
	* Per-workspace recall generation, bumped by `resetRecall`.
	*
	* A run reads the seen-list once, at its start; without a generation a reset
	* performed *while that run is still going* would be undone when the run
	* merged its (now stale) snapshot back into the file.
	*/
	recallGeneration = /* @__PURE__ */ new Map();
	recallGen(canonicalCwd) {
		return this.recallGeneration.get(canonicalCwd) ?? 0;
	}
	/** Overwrite the recall file, capped (no merge) — used by a reset. */
	async writeRecall(canonicalCwd, recall) {
		const file = this.recallPath(canonicalCwd);
		try {
			await promises.mkdir(path.dirname(file), { recursive: true });
			const capped = { visitedIds: recall.visitedIds.slice(-200) };
			await promises.writeFile(file, JSON.stringify(capped), "utf8");
		} catch {}
	}
	/**
	* Persist one run's seen-list.
	*
	* Two runs for the same workspace are a supported (and visible) mode, and each
	* holds the snapshot it read at its own start — so a plain overwrite let the
	* later writer erase every id the earlier one had just added, making “another
	* batch” re-surface papers the user had already been shown. The fix is to merge
	* with what is on disk, EXCEPT when a reset happened after this run started:
	* then the run's snapshot is obsolete and the reset must win.
	*/
	async saveRecall(canonicalCwd, recall, generation) {
		if (generation !== this.recallGen(canonicalCwd)) {
			await this.writeRecall(canonicalCwd, recall);
			return;
		}
		const onDisk = await this.loadRecall(canonicalCwd);
		await this.writeRecall(canonicalCwd, { visitedIds: [.../* @__PURE__ */ new Set([...onDisk.visitedIds, ...recall.visitedIds])] });
	}
	/** Clear the per-workspace recall so previously seen papers can reappear. */
	async resetRecall(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return;
		this.recallGeneration.set(verdict.canonical, this.recallGen(verdict.canonical) + 1);
		await this.writeRecall(verdict.canonical, { visitedIds: [] });
	}
	/**
	* Pull English search phrases out of a translation reply.
	*
	* Some models ignore the instruction and chat back in Chinese
	* ("我理解你的需求…") instead of translating. Feeding that prose to arXiv as a
	* search phrase yields zero hits, so only keep segments that actually look
	* like English search phrases: ASCII-only, no sentence punctuation.
	*/
	static extractEnglishPhrases(raw) {
		return raw.split(/[,，;；\n]/).map((s) => s.trim().replace(/^[-\d.、)\s"'“”]+/, "").replace(/["'“”。]+$/, "").trim()).filter((s) => s !== "" && s.length <= 80 && /^[\x20-\x7E]+$/.test(s) && /[a-zA-Z]{3}/.test(s)).slice(0, 4);
	}
	/**
	* Last-resort English phrases for a Chinese need, used when the selected
	* model will not translate. Not a translator — just a term map for the
	* vocabulary this reader is actually used for, so a "找文章" run still
	* returns something instead of hard-failing on a chatty model.
	*/
	static fallbackPhrases(need) {
		const hits = [
			[/触觉|力触|触感/, "tactile sensing"],
			[/仿真|模拟/, "tactile simulation"],
			[/多模态|跨模态/, "multimodal fusion"],
			[/综述|回顾|survey/i, "survey"],
			[/世界模型/, "world model"],
			[/表征|表示学习/, "representation learning"],
			[/视触|视觉.*触觉|触觉.*视觉/, "visuotactile"],
			[/抓取|操作/, "dexterous manipulation"],
			[/传感器|皮肤|电子皮肤/, "tactile sensor"]
		].filter(([re]) => re.test(need)).map(([, phrase]) => phrase);
		const combos = [];
		if (hits.includes("tactile sensing") && hits.includes("tactile simulation")) combos.push("tactile simulation");
		if (hits.includes("tactile sensing") && hits.includes("multimodal fusion")) combos.push("tactile multimodal fusion");
		if (hits.includes("visuotactile")) combos.push("visuotactile representation learning");
		return [.../* @__PURE__ */ new Set([...combos, ...hits])].slice(0, 4);
	}
	/** Translate the user's need into precise English arXiv phrases. */
	async translateQuery(need, provider, model, signal, reasoningEffort) {
		const attempts = [{
			system: [
				"你是学术文献检索助手，擅长把科研需求翻译成精确的 arXiv 检索短语。",
				"把用户用中文（或其它语言）描述的研究需求，转成 2-3 个英文检索短语。",
				"要求：每个短语必须精准抓住需求的核心子主题（如 “tactile representation learning”“tactile sensing representation”“embodied tactile perception”）；宁可具体、不可宽泛（不要只用 “tactile”“manipulation”“robot” 这类大词）；短语之间用逗号分隔。",
				"不要编号、不要解释、不要引号。",
				"如果需求里包含“综述 / review / survey / 回顾 / 研究进展”这类**文献类型**词，请单独输出一个短语 \"survey\"（系统会把它当作标题类型过滤，而不是当作一个主题词与其它短语并列）；其余短语只写主题，且**彼此要覆盖不同的子主题**，不要输出意思重复的短语（例如不要同时给 \"tactile simulation\" 和 \"tactile sensing\"）。"
			].join("\n"),
			user: need
		}, {
			system: "Translate the user's research need into 2-3 English arXiv search phrases. Reply with ONLY the phrases, comma-separated. No numbering, no quotes, no explanation, no greeting.",
			user: `research need: ${need}\nEnglish search phrases:`
		}];
		for (const attempt of attempts) {
			const raw = await this.llm.completeText({
				provider,
				model,
				system: attempt.system,
				user: attempt.user,
				maxTokens: 200,
				signal,
				...reasoningEffort !== void 0 && reasoningEffort !== "" ? { reasoningEffort } : {}
			});
			const phrases = RecommendService.extractEnglishPhrases(raw);
			if (phrases.length > 0) return phrases;
		}
		const fallback = RecommendService.fallbackPhrases(need);
		if (fallback.length > 0) return fallback;
		throw new Error("模型未按要求输出英文检索短语");
	}
	/**
	* Step 2 of the funnel: let the model read **titles only** and throw away
	* what is plainly off-topic.
	*
	* Measured on a live 500-candidate pool: 5 batches of 100 read cost
	* ~15k prompt tokens and ~700 completion tokens total, and the picks were
	* overwhelmingly on target (`Compact Visuotactile World Models`, `FeelWorld`,
	* `ViTacWorld`, `TacForeSight`, …) — roughly 10x cheaper per candidate than
	* reading abstracts.
	*
	* The model is asked to rank within its batch and to keep at most
	* `perBatch` entries, which bounds the total deterministically. A local
	* safety net (`rareTitleWords`) then re-adds up to `netQuota` candidates
	* whose titles carry a pool-rare term, because the screen does miss papers
	* with unusual wording.
	*
	* Returns the survivors in pool (relevance) order — model picks first, then
	* the net — so the caller can truncate to its own budget without losing the
	* model's judgement.
	*/
	async screenTitles(need, candidates, provider, model, opts) {
		const budget = Math.max(1, opts.budget);
		const netQuota = Math.min(Math.max(0, opts.netQuota), Math.max(0, budget - 1));
		const batches = [];
		for (let base = 0; base < candidates.length; base += TITLE_BATCH) batches.push(candidates.slice(base, base + TITLE_BATCH));
		const modelSeats = Math.max(1, budget - netQuota);
		const perBatch = Math.max(3, Math.min(40, Math.ceil(modelSeats / Math.max(1, batches.length))));
		const system = [
			"你是文献初筛助手。用户有一个研究方向，下面是一批候选论文的**标题**（只有标题，没有摘要）。",
			`请挑出**最可能属于该方向**的至多 ${perBatch} 条，并按相关度从高到低排列。`,
			"宁可覆盖不同的子方向，也不要漏掉换了措辞的相关工作（例如把 \"visuotactile\" 说成 \"vision-based tactile\"）；",
			"但把只是泛泛沾边（同属机器人/学习，却和用户强调的子主题无关）的排除掉。",
			"只输出一个 JSON 数组，元素是标题的序号（从 0 开始），不要输出任何解释或标题原文。"
		].join("\n");
		const pickedIndex = /* @__PURE__ */ new Set();
		let done = 0;
		await mapPool$1(batches, MODEL_CONCURRENCY, async (batch, index) => {
			const base = index * TITLE_BATCH;
			const user = `研究方向：${need}\n\n候选标题：\n${batch.map((record, i) => `${i}. [${record.published}] ${record.title}`).join("\n")}`;
			let indices = [];
			try {
				indices = parseTitlePicks(await this.llm.completeText({
					provider,
					model,
					system,
					user,
					maxTokens: Math.min(1500, 120 + perBatch * 12),
					signal: opts.signal,
					...opts.reasoningEffort !== void 0 && opts.reasoningEffort !== "" ? { reasoningEffort: opts.reasoningEffort } : {}
				}), batch.length).slice(0, perBatch);
			} catch (error) {
				opts.onProgress?.({
					stage: "screen",
					message: `标题初筛第 ${index + 1}/${batches.length} 批失败（${error instanceof Error ? error.message : String(error)}），该批交给本地保底`,
					round: 1,
					completed: done
				});
			}
			for (const i of indices) pickedIndex.add(base + i);
			done += 1;
			opts.onProgress?.({
				stage: "screen",
				message: `标题初筛 ${done}/${batches.length} 批完成：本批选中 ${indices.length} 篇（累计 ${pickedIndex.size}）`,
				round: 1,
				completed: done
			});
		});
		const picked = candidates.filter((_, i) => pickedIndex.has(i)).slice(0, modelSeats);
		const rare = rareTitleTerms(candidates, opts.phrases.flatMap((phrase) => arxivPhraseWords(phrase)));
		const verbatim = opts.phrases.map((phrase) => phrase.trim().toLowerCase()).filter((phrase) => phrase.includes(" "));
		const netted = candidates.filter((record, i) => !pickedIndex.has(i) && (() => {
			const title = record.title.toLowerCase();
			if (verbatim.some((phrase) => title.includes(phrase))) return true;
			for (const term of rare) if (title.includes(term)) return true;
			return false;
		})()).slice(0, netQuota);
		return {
			survivors: [...picked, ...netted],
			picked: picked.length,
			netted: netted.length
		};
	}
	/**
	* Score + order candidates with a reason (returns all, model-scored), in
	* chunks so the model's attention is not diluted across a long list.
	*
	* A single call over 40+ candidates makes the model skim the tail and hand
	* out sloppy scores (the "0-scored irrelevant" tail noise). Splitting into
	* ≤CHUNK_SIZE batches, each scored by its own call with the same rubric and
	* a stable 0-100 scale, keeps every item squarely in the model's window —
	* batch scores are directly mergeable for the final ordering.
	*/
	async rank(need, candidates, provider, model, opts) {
		if (candidates.length === 0) return [];
		const chunks = [];
		for (let base = 0; base < candidates.length; base += RANK_CHUNK) chunks.push({
			base,
			items: candidates.slice(base, base + RANK_CHUNK)
		});
		return (await mapPool$1(chunks, MODEL_CONCURRENCY, (chunk) => this.scoreChunk(need, chunk.items, chunk.base, provider, model, opts))).flat().sort((a, b) => b.score - a.score);
	}
	/** Score one chunk of ≤RANK_CHUNK candidates against the need, in one call. */
	async scoreChunk(need, candidates, base, provider, model, opts) {
		const biasLine = {
			recent: "时间偏好：用户想找“较新”的工作，最近几年（尤其近一年）的论文适当加分；但真正权威的奠基/综述类也不因年代略早而一刀切扣分。",
			classic: "时间偏好：用户想找“经典 / 高影响”工作，综述、奠基性、被广泛引用的论文应获得明显更高的分；年代不是减分项。",
			balanced: "时间偏好：新旧均衡，不因年代加分或扣分，只看实质契合与价值。"
		}[opts.bias ?? "balanced"];
		const excludeLine = (opts.exclude ?? []).filter((word) => word.trim() !== "").length > 0 ? `排除词（明显不符合用户意愿的主题，命中任一即压低分数甚至打 0-10 分）：${(opts.exclude ?? []).filter((word) => word.trim() !== "").join(" / ")}` : "";
		const rich = opts.rich === true;
		/** Reference work the user already read (recall seeds), for the prompt. */
		const seedTitles = (opts.seedTitles ?? []).filter((title) => title.trim() !== "");
		const schemaLine = rich ? "{\"i\": <候选序号>, \"score\": <0-100 整数契合度>, \"verdict\": \"high|medium|low\", \"reason\": \"<上面那段落中文要点>\", \"summary\": \"<中文简介>\"}" : "{\"i\": <候选序号，从0开始>, \"score\": <0-100 整数契合度>, \"verdict\": \"high|medium|low\", \"reason\": \"<为什么（不）符合用户需求，40-80字>\", \"summary\": \"<中文简介，60-110字>\"}";
		const system = [
			rich ? "你是学术论文精评助手。用户从一个具体参考文献标题出发找同类论文，目标高度明确，下面是一批与标题相关的候选。" : "你是学术论文选文助手。用户描述了一个研究需求（含明确侧重点），下面是一批候选论文。",
			rich ? "逐篇给出契合度、一段多维度中文评价（背景/动机/方法/结果/与目标关系），以及一篇能让用户不打开 PDF 就明白“这篇讲了什么”的中文简介。" : "严格评估每篇与用户需求的契合度，重点关注用户强调的核心子主题（如“触觉信号的表征 / representation learning”，而非泛泛的抓取操作）。",
			biasLine,
			...excludeLine !== "" ? [excludeLine] : [],
			...opts.typeFilter === true ? ["用户这次要的是**综述 / Review 类文献**：主题沾边但不是综述的单篇方法/系统/基准论文，score 不得高于 40、verdict 至多 medium，并在 reason 里直接说明“它不是综述”。真正的综述/回顾给高分。"] : [],
			...seedTitles.length > 0 ? [`用户已经在读/读完这些同方向论文，把它们当作「参考工作」：优先推荐与它们互补、延伸或对比的工作，而不是它们的重复；同一篇不要重复推荐。这些标题来自用户库内的文件名，可能不完整或缺少标点，按语义理解即可。参考工作：${seedTitles.map((title) => `《${title}》`).join("；")}`] : [],
			"输出一个 JSON 数组，每元素对应一篇候选：",
			schemaLine,
			"verdict 三档：high = 正好命中用户强调的子主题；medium = 同领域但侧重点不同；low = 只是泛泛沾边（此时 score 必须低于 30，它会被过滤掉）。",
			"summary 是这篇论文本身的中文简介：做什么问题、用了什么方法、得到什么结论，客观陈述，不复述标题、不写评价、不写“本文提出了一种…”这类套话开头。",
			...rich ? [
				"reason 请逐维度展开一段中文要点（80-150字，用分号或短句分层）：背景（为何做）；动机/问题（核心痛点）；方法思路（怎么解决，1-2句）；结果/进展（关键数据或结论）；与目标的关系（和用户要找的这篇是否同一/接近，价值如何）。",
				"标记为“【目标论文】”的候选就是用户引用里的那一篇：只要标题/摘要对得上，直接给 95 分以上，verdict 给 high，reason 明确指出它就是目标并概括其贡献。",
				"只输出 JSON 数组，reason 与 summary 都写完整，不要截断。"
			] : ["reason 必须点出具体的符合点或不符点（例如“做的是仿真到真机的触觉迁移，正对你要的仿真；但不涉及力触数据生成”），禁止“与需求相关”“值得一读”这类空话。", "宁缺毋滥：明显不对口但泛泛沾边的给低分 + verdict 给 low；为所有候选打分，不要遗漏，只输出 JSON 数组。"]
		].join("\n");
		const user = `用户需求：${need}\n\n候选论文：\n${candidates.map((c, i) => {
			return `${i}. ${c.isTarget === true ? "【目标论文】" : ""}[${c.published}] ${c.title}\n   作者: ${c.authors.slice(0, 160)}\n   摘要: ${c.abstract.slice(0, rich ? 520 : 420)}`;
		}).join("\n\n")}`;
		const call = async () => this.llm.completeText({
			provider,
			model,
			system,
			user,
			maxTokens: rich ? Math.min(9e3, 600 + candidates.length * 340) : Math.min(8e3, 400 + candidates.length * 300),
			signal: opts.signal,
			...opts.reasoningEffort !== void 0 && opts.reasoningEffort !== "" ? { reasoningEffort: opts.reasoningEffort } : {}
		});
		let parsed = this.parseRank(await call(), rich ? 500 : 220, 400);
		if (parsed.length === 0 && opts.signal?.aborted !== true) parsed = this.parseRank(await call(), rich ? 500 : 220, 400);
		const count = candidates.length;
		const hasRelative = parsed.some((item) => item.i >= 0 && item.i < count);
		const hasAbsolute = parsed.some((item) => item.i >= base && item.i < base + count);
		const usesAbsolute = !hasRelative && hasAbsolute;
		return candidates.map((record, i) => {
			const entry = parsed.find((item) => item.i === (usesAbsolute ? base + i : i));
			if (entry === void 0) return {
				...record,
				score: 0,
				reason: "",
				unscored: true
			};
			const finalScore = rich && record.isTarget === true ? Math.max(entry.score, 95) : entry.score;
			return {
				...record,
				score: finalScore,
				reason: entry.reason,
				...entry.verdict !== void 0 ? { verdict: entry.verdict } : {},
				...entry.summary !== void 0 && entry.summary !== "" ? { summary: entry.summary } : {}
			};
		});
	}
	/**
	* Extract + validate scores from a rank reply.
	*
	* Models routinely ignore the "emit a JSON array" instruction and answer with
	* one bare JSON object per line (`{"i":0,...}\n{"i":1,...}`) — or a single
	* object when they only feel like scoring the best candidate. A strict
	* array-only parser returns [] for all of those shapes, which silently
	* discards every real score (the "no candidates" bug). So: try the array
	* first, then fall back to scanning individual brace-balanced objects.
	*/
	parseRank(raw, reasonLimit = 80, summaryLimit = 400) {
		const json = sanitizeJsonLiterals(raw);
		const normalize = (items) => items.filter((item) => typeof item === "object" && item !== null).map((item) => {
			const field = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";
			const verdict = asVerdict(item.verdict);
			const summary = field(item.summary, summaryLimit) || field(item.overview, summaryLimit) || field(item.intro, summaryLimit);
			return {
				i: typeof item.i === "number" ? item.i : -1,
				score: typeof item.score === "number" ? Math.max(0, Math.min(100, item.score)) : 0,
				reason: field(item.reason, reasonLimit) || field(item.detail, reasonLimit) || field(item.fit, reasonLimit),
				...verdict !== void 0 ? { verdict } : {},
				...summary !== "" ? { summary } : {}
			};
		}).filter((item) => item.i >= 0);
		const start = json.indexOf("[");
		const end = json.lastIndexOf("]");
		if (start >= 0 && end > start) try {
			const parsed = JSON.parse(json.slice(start, end + 1));
			if (Array.isArray(parsed)) {
				const rows = normalize(parsed);
				if (rows.length > 0) return rows;
			}
		} catch {}
		const objs = [];
		let depth = 0;
		let startIdx = -1;
		let inString = false;
		let escaped = false;
		for (let k = 0; k < json.length; k += 1) {
			const ch = json[k];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === "\"") inString = false;
				continue;
			}
			if (ch === "\"") {
				inString = true;
				continue;
			}
			if (ch === "{") {
				if (depth === 0) startIdx = k;
				depth += 1;
				continue;
			}
			if (ch === "}" && depth > 0) {
				depth -= 1;
				if (depth === 0 && startIdx >= 0) {
					try {
						objs.push(JSON.parse(json.slice(startIdx, k + 1)));
					} catch {}
					startIdx = -1;
				}
			}
		}
		return normalize(objs);
	}
	/**
	* Apply the agreed quality gate: keep only candidates scored strictly above
	* the threshold (the reader's evaluation standard: ≤30 is dropped; precise
	* mode is stricter at ≤50 so broad "touches the topic" filler does not
	* crowd out the anchor paper). Returns kept + how many were filtered, so the
	* UI can say why the list is short instead of showing off-topic 0-score
	* noise.
	*/
	applyScoreFilter(ranked, minScore = MIN_KEEP_SCORE) {
		const kept = ranked.filter((record) => record.score > minScore);
		return {
			kept,
			dropped: ranked.length - kept.length
		};
	}
	/** How deep the “already in the library” scan descends from library/. */
	static LIBRARY_SCAN_DEPTH = 4;
	/**
	* The PDFs already in this workspace's library, as name fingerprints.
	*
	* Best-effort and shallow: the badge is a convenience, so an unreadable
	* subdirectory (or a huge archive tree) must never slow a search down or fail
	* it. Dot-directories — including the library's own `.trash` — are skipped.
	*/
	async libraryPapers(libDir) {
		const out = [];
		const visit = async (dir, rel, depth) => {
			if (depth > RecommendService.LIBRARY_SCAN_DEPTH) return;
			let entries;
			try {
				entries = await promises.readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".")) continue;
				const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
				if (entry.isDirectory()) {
					await visit(path.join(dir, entry.name), childRel, depth + 1);
					continue;
				}
				if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) continue;
				out.push({
					rel: childRel,
					title: entry.name.slice(0, -4)
				});
			}
		};
		await visit(libDir, "", 0);
		return out;
	}
	/** Download one picked paper into library/tmp/ (skip if already present). */
	async downloadPick(cwd, pick, signal) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return {
			id: pick.id,
			downloadedPath: null,
			skippedReason: verdict.error.message
		};
		if (!isAllowedPdfUrl(pick.pdfUrl)) return {
			id: pick.id,
			downloadedPath: null,
			skippedReason: "不支持的下载来源"
		};
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const tmpDir = path.join(libDir, "tmp");
		const fileName = paperFileName(pick.title, pick.id);
		const target = path.join(tmpDir, fileName);
		const rel = `tmp/${fileName}`;
		if (!isPathInside(tmpDir, target)) return {
			id: pick.id,
			downloadedPath: null,
			skippedReason: "path escapes library"
		};
		await promises.mkdir(tmpDir, { recursive: true });
		try {
			if (await fileEndsLikeCompletePdf(target, (await promises.stat(target)).size)) return {
				id: pick.id,
				downloadedPath: rel,
				skippedReason: null
			};
		} catch {}
		const partPath = `${target}.part`;
		const offset = await partOffsetFor(partPath);
		try {
			const response = await fetch(pick.pdfUrl, {
				headers: offset > 0 ? { Range: `bytes=${offset}-` } : void 0,
				signal
			});
			if (response.status !== 200 && response.status !== 206) return {
				id: pick.id,
				downloadedPath: null,
				skippedReason: `下载失败 HTTP ${response.status}`
			};
			const resuming = offset > 0 && response.status === 206;
			const contentRange = response.headers.get("content-range") ?? "";
			const totalMatch = /\/\s*(\d+)\s*$/.exec(contentRange);
			const remainderLength = Number(response.headers.get("content-length") ?? "0");
			const declaredTotal = resuming ? totalMatch !== null ? Number(totalMatch[1]) : 0 : Number.isFinite(remainderLength) && remainderLength > 0 ? remainderLength : 0;
			if (declaredTotal > MAX_PDF_BYTES) {
				await removeIfPresent(partPath);
				return {
					id: pick.id,
					downloadedPath: null,
					skippedReason: "PDF 过大，已跳过"
				};
			}
			if (response.body === null) return {
				id: pick.id,
				downloadedPath: null,
				skippedReason: "下载失败：响应没有正文"
			};
			const received = await streamToFile(response.body, partPath, {
				append: resuming ? offset : 0,
				signal,
				limit: MAX_PDF_BYTES,
				timeoutMs: downloadTimeoutMs(declaredTotal)
			});
			const size = resuming ? offset + received : received;
			if (!(await readHead(partPath, 5)).startsWith("%PDF")) {
				await removeIfPresent(partPath);
				return {
					id: pick.id,
					downloadedPath: null,
					skippedReason: "目标不是有效 PDF"
				};
			}
			if (declaredTotal > 0 && size !== declaredTotal) return {
				id: pick.id,
				downloadedPath: null,
				skippedReason: `下载不完整（收到 ${size} / 应为 ${declaredTotal} 字节），已保留进度，重试可续传`
			};
			if (!await fileEndsLikeCompletePdf(partPath, size)) {
				await removeIfPresent(partPath);
				return {
					id: pick.id,
					downloadedPath: null,
					skippedReason: "下载不完整（PDF 缺少尾部结构），请重试"
				};
			}
			await promises.rename(partPath, target);
			return {
				id: pick.id,
				downloadedPath: rel,
				skippedReason: null
			};
		} catch (error) {
			return {
				id: pick.id,
				downloadedPath: null,
				skippedReason: describeFetchError(error, pick.pdfUrl)
			};
		}
	}
	/** Fetch + rank candidates (no downloads). Marks surfaced ids as seen. */
	async recommend(cwd, config, options) {
		const need = config.query.trim();
		const showCount = Math.max(1, Math.min(config.showCount, 30));
		if (need === "") throw new Error("empty query");
		const verdict = await this.gate(cwd);
		if (!verdict.ok) throw new Error(verdict.error.message);
		const recall = await this.loadRecall(verdict.canonical);
		const seen = new Set(recall.visitedIds);
		const recallGeneration = this.recallGen(verdict.canonical);
		let phrases = (config.phrases ?? []).map((p) => p.trim()).filter((p) => p !== "");
		if (phrases.length === 0) if (config.autoTranslate) {
			options.onProgress?.({
				stage: "translate",
				message: "正在把需求翻译成英文检索短语（每短语一个子主题）…"
			});
			try {
				phrases = await this.translateQuery(need, options.provider, options.model, options.signal, options.reasoningEffort);
			} catch (error) {
				if (!/^[\x20-\x7E]+$/.test(need)) throw new Error(`自动翻译检索词失败（${error instanceof Error ? error.message : String(error)}）；请在配置里手动填写英文检索词后重试`);
				phrases = [need];
			}
		} else phrases = [need];
		/**
		* Seed titles (papers the user has already read) join the RECALL as extra
		* sub-topic queries, but stay out of `phrases`: that list is echoed back as
		* “本次检索词”, and a row of file-name-derived titles would read as noise.
		* They also ride along to the ranker as reference work (see `rankOpts`).
		*/
		const seeds = normalizeSeedTitles(config.seedTitles, 3);
		const recallPhrases = [...phrases, ...seeds];
		const exclude = (config.exclude ?? []).map((word) => word.trim()).filter((word) => word !== "");
		const bias = config.bias ?? "balanced";
		const mode = config.mode === "precise" ? "precise" : "search";
		const supplementTarget = Math.max(1, config.supplementTarget ?? Math.min(showCount, 12));
		const precise = mode === "precise";
		const enabled = (precise ? ["arxiv"] : config.sources).filter((id) => this.sources[id] !== void 0);
		const preciseBudget = 20;
		/**
		* Sources that already failed, keyed by **id** for the skip decision and by
		* **label** for the user-facing report.
		*
		* These used to be one array of labels that the skip filter compared against
		* source *ids* — `'arXiv'.includes('arxiv')` is false, so the skip never
		* fired: a dead source was re-fetched (and re-failed) on every funnel round
		* and every rescue rung, adding its timeout to the wall time each time.
		*/
		const failedSourceIds = /* @__PURE__ */ new Set();
		const failedSources = [];
		const scoredById = /* @__PURE__ */ new Map();
		let roundsRun = 0;
		let totalScanned = 0;
		let pooled = 0;
		/** What the sources returned before the seen-list filter (see `describeEmptyRound`). */
		let fetched = 0;
		let titlePicked = 0;
		/** Candidates the model never produced a usable row for (dead batches). */
		let unscored = 0;
		/** How many candidates actually reached the (paid) abstract ranking pass. */
		let enteredRank = 0;
		/**
		* Candidates already sent to the ranker — so a candidate that came back
		* `unscored` from one round is not paid for a second time when a rescue
		* rung re-fetches it (it never entered `scoredById`, which is what the old
		* de-dupe relied on, so it used to be scored again).
		*/
		const attemptedIds = /* @__PURE__ */ new Set();
		const typeFilter = wantsPublicationType(phrases);
		const rankOpts = {
			bias,
			exclude,
			rich: precise || config.richReasons === true,
			signal: options.signal,
			...typeFilter ? { typeFilter: true } : {},
			...seeds.length > 0 ? { seedTitles: seeds } : {},
			...options.reasoningEffort !== void 0 && options.reasoningEffort !== "" ? { reasoningEffort: options.reasoningEffort } : {}
		};
		/** Fetch one pool across every enabled source (never throws per source). */
		const fetchPool = async (level, sortBy, timeWindowDays, quota, label, round) => {
			const gathered = [];
			for (const id of enabled.filter((sourceId) => !failedSourceIds.has(sourceId))) try {
				const records = await this.sources[id].fetchCandidates({
					phrases: recallPhrases,
					categories: config.categories,
					timeWindowDays,
					maxCandidates: id === "hf-daily" ? Math.min(quota, HF_POOL_SIZE) : quota,
					level,
					sortBy,
					...typeFilter ? { typeFilter: true } : {},
					...precise && config.anchor !== false ? { preciseTitle: need } : {}
				}, options.signal);
				gathered.push(...records);
				if (records.length > 0) options.onProgress?.({
					stage: "fetch",
					message: `第 ${round} 步 · ${this.sources[id].label}${label}抓到 ${records.length} 篇`,
					round
				});
			} catch (error) {
				failedSourceIds.add(id);
				const sourceLabel = this.sources[id].label;
				if (!failedSources.includes(sourceLabel)) failedSources.push(sourceLabel);
				options.onProgress?.({
					stage: "fetch",
					message: `第 ${round} 步 · ${describeFetchError(error, sourceLabel)}`,
					round
				});
			}
			return gathered;
		};
		/** Drop ids already surfaced ("another batch") and duplicates, keeping order. */
		const dedupe = (records) => {
			const out = [];
			const ids = /* @__PURE__ */ new Set();
			for (const record of records) {
				if (seen.has(record.id) || ids.has(record.id)) continue;
				ids.add(record.id);
				out.push(record);
			}
			return out;
		};
		const poolSize = precise ? preciseBudget : Math.max(MIN_POOL_SIZE, Math.min(config.poolSize ?? DEFAULT_POOL_SIZE, MAX_POOL_SIZE));
		const windowDays = precise ? 0 : config.timeWindowDays;
		const windowLabel = windowDays > 0 ? `·近 ${windowDays} 天` : "·不限时间";
		options.onProgress?.({
			stage: "fetch",
			message: `第 1 步 · 按相关度拉取至多 ${poolSize} 篇候选（${windowLabel.replace("·", "")}；大池子，不消耗模型额度）…`,
			round: 1
		});
		let raw = await fetchPool("loose", "relevance", windowDays, poolSize, `（相关度${windowLabel}）`, 1);
		if (raw.length === 0 && windowDays > 0) {
			options.onProgress?.({
				stage: "fetch",
				message: `时间窗（近 ${windowDays} 天）内一篇都没有，临时放宽到不限时间重试（想固定该行为请把「时间窗」设为「不限」）…`,
				round: 1
			});
			raw = await fetchPool("loose", "relevance", 0, poolSize, "（相关度·不限时间）", 1);
		}
		if (!precise && config.similarTo !== void 0 && enabled.includes("semantic-scholar")) try {
			const similar = await fetchSemanticScholarSimilar(config.similarTo, RESCUE_POOL_SIZE, options.signal);
			if (similar.length > 0) raw = [...raw, ...similar];
			options.onProgress?.({
				stage: "fetch",
				message: `第 1 步 · Semantic Scholar 相似推荐补入 ${similar.length} 篇（按引用图谱，不占主题配额）`,
				round: 1
			});
		} catch (error) {
			const sourceLabel = this.sources["semantic-scholar"].label;
			if (!failedSourceIds.has("semantic-scholar")) {
				failedSourceIds.add("semantic-scholar");
				if (!failedSources.includes(sourceLabel)) failedSources.push(sourceLabel);
			}
			options.onProgress?.({
				stage: "fetch",
				message: `第 1 步 · 相似推荐失败（${describeFetchError(error, sourceLabel)}）`,
				round: 1
			});
		}
		fetched = raw.length;
		const pool = dedupe(raw);
		pooled = pool.length;
		totalScanned += pool.length;
		options.onProgress?.({
			stage: "fetch",
			message: `第 1 步完成 · 去重后候选池 ${pool.length} 篇${windowDays > 0 ? `（仅近 ${windowDays} 天）` : ""}`,
			round: 1
		});
		let survivors = [];
		if (pool.length > 0) if (precise || pool.length <= RANK_BUDGET) {
			survivors = pool.slice(0, precise ? preciseBudget : RANK_BUDGET);
			options.onProgress?.({
				stage: "screen",
				message: `第 2 步 · 池子只有 ${pool.length} 篇，跳过标题初筛，直接读摘要精排 ${survivors.length} 篇`,
				round: 1,
				completed: 1
			});
		} else {
			options.onProgress?.({
				stage: "screen",
				message: `第 2 步 · 模型只读标题初筛 ${pool.length} 篇（${Math.ceil(pool.length / TITLE_BATCH)} 批，比读摘要省约 10 倍额度）…`,
				round: 1,
				completed: 0
			});
			const screened = await this.screenTitles(need, pool, options.provider, options.model, {
				budget: RANK_BUDGET,
				netQuota: NET_QUOTA,
				phrases: recallPhrases,
				signal: options.signal,
				...options.reasoningEffort !== void 0 && options.reasoningEffort !== "" ? { reasoningEffort: options.reasoningEffort } : {},
				...options.onProgress !== void 0 ? { onProgress: options.onProgress } : {}
			});
			survivors = screened.survivors;
			titlePicked = survivors.length;
			options.onProgress?.({
				stage: "screen",
				message: `第 2 步完成 · 模型选中 ${screened.picked} 篇，本地保底补回 ${screened.netted} 篇，共 ${survivors.length} 篇进入精排`,
				round: 1,
				completed: 1
			});
		}
		if (survivors.length > 0) {
			options.onProgress?.({
				stage: "rank",
				message: `第 3 步 · AI 读标题+摘要精排 ${survivors.length} 篇（${Math.ceil(survivors.length / RANK_CHUNK)} 批）…`,
				round: 1,
				completed: 0
			});
			for (const record of await this.rank(need, survivors, options.provider, options.model, rankOpts)) {
				if (record.unscored === true) {
					unscored += 1;
					continue;
				}
				const existing = scoredById.get(record.id);
				if (existing === void 0 || record.score > existing.score) scoredById.set(record.id, record);
			}
			for (const record of survivors) attemptedIds.add(record.id);
			enteredRank += survivors.length;
			roundsRun = 1;
			const { kept, dropped } = this.applyScoreFilter([...scoredById.values()], precise ? 50 : void 0);
			options.onProgress?.({
				stage: "finalize",
				message: `第 3 步完成 · ${kept.length} 篇过线（过滤 ${dropped} 篇低分，目标 ${supplementTarget} 篇）`
			});
		}
		const rescueLevels = RECALL_LADDER.filter((level) => level !== "loose");
		const rescueRounds = precise ? 0 : Math.max(0, Math.min(config.maxRounds ?? rescueLevels.length, rescueLevels.length));
		for (let attempt = 0; attempt < rescueRounds; attempt += 1) {
			const before = this.applyScoreFilter([...scoredById.values()], precise ? 50 : void 0);
			if (before.kept.length >= supplementTarget) break;
			const level = rescueLevels[Math.min(attempt, rescueLevels.length - 1)];
			const recent = bias === "recent";
			const rescueWindow = typeFilter ? Math.max(windowDays, SURVEY_RESCUE_WINDOW_DAYS) : windowDays;
			options.onProgress?.({
				stage: "supplement",
				message: `第 4 步 · 过线 ${before.kept.length}/${supplementTarget} 篇，用「${LEVEL_LABEL[level]}」补漏…`,
				round: attempt + 1
			});
			const rescued = await fetchPool(level, recent ? "submittedDate" : "relevance", rescueWindow, RESCUE_POOL_SIZE, `·${LEVEL_LABEL[level]} `, attempt + 1);
			totalScanned += rescued.length;
			const fresh = dedupe(rescued).filter((record) => !scoredById.has(record.id));
			if (fresh.length === 0) {
				options.onProgress?.({
					stage: "finalize",
					message: `「${LEVEL_LABEL[level]}」没有新的候选，停止补漏`
				});
				continue;
			}
			const toScore = fresh.filter((record) => !attemptedIds.has(record.id)).slice(0, LEVEL_BUDGET[level]);
			options.onProgress?.({
				stage: "rank",
				message: `补漏 · AI 精排 ${toScore.length} 篇…`,
				round: attempt + 1,
				completed: 0
			});
			for (const record of await this.rank(need, toScore, options.provider, options.model, rankOpts)) {
				if (record.unscored === true) {
					unscored += 1;
					continue;
				}
				const existing = scoredById.get(record.id);
				if (existing === void 0 || record.score > existing.score) scoredById.set(record.id, record);
			}
			for (const record of toScore) attemptedIds.add(record.id);
			enteredRank += toScore.length;
			roundsRun = attempt + 2;
			const after = this.applyScoreFilter([...scoredById.values()], precise ? 50 : void 0);
			options.onProgress?.({
				stage: "finalize",
				message: `补漏完成 · 累计 ${after.kept.length} 篇过线`
			});
		}
		if (scoredById.size === 0 && options.signal?.aborted !== true) throw new Error(describeEmptyRound({
			pooled,
			fetched,
			enteredRank,
			unscored,
			phrases,
			windowDays,
			failedSources
		}));
		const ordered = [...scoredById.values()].sort((a, b) => b.score - a.score);
		const { kept, dropped } = this.applyScoreFilter(ordered, precise ? 50 : void 0);
		const ranked = kept.slice(0, RANK_LIMIT);
		const shown = ranked.slice(0, showCount);
		await this.saveRecall(verdict.canonical, { visitedIds: shown.map((record) => record.id) }, recallGeneration);
		const inLibrary = matchCandidatesToLibrary(shown, await this.libraryPapers(path.join(verdict.canonical, LIBRARY_DIR_NAME$1)));
		return {
			query: need,
			phrases,
			scanned: totalScanned,
			droppedLowScore: dropped,
			failedSources,
			rounds: roundsRun,
			...pooled > 0 ? { pooled } : {},
			...titlePicked > 0 ? { titlePicked } : {},
			...unscored > 0 ? { unscored } : {},
			candidates: ranked.slice(0, showCount).map((record) => ({
				id: record.id,
				source: record.source,
				title: record.title,
				authors: record.authors,
				published: record.published,
				url: record.absUrl,
				pdfUrl: record.pdfUrl,
				reason: record.reason,
				score: record.score,
				...record.verdict !== void 0 ? { verdict: record.verdict } : {},
				...record.summary !== void 0 && record.summary !== "" ? { summary: record.summary } : {},
				...record.abstract.trim() !== "" ? { abstract: record.abstract.trim().slice(0, 700) } : {},
				...record.isTarget === true ? { isTarget: true } : {},
				...record.venue !== void 0 && record.venue !== "" ? { venue: record.venue } : {},
				...record.citationCount !== void 0 ? { citationCount: record.citationCount } : {},
				...inLibrary.has(record.id) ? { inLibrary: inLibrary.get(record.id) } : {}
			}))
		};
	}
	/**
	* Download ONE paper into `library/tmp/`.
	*
	* Public because each pick is now its own unit of work: the background
	* download job runs several picks concurrently and reports each outcome the
	* moment it lands, instead of making the user wait for a whole batch.
	*/
	async downloadOne(cwd, pick, signal) {
		if (pick.pdfUrl === "" || pick.title === "") return {
			id: pick.id,
			downloadedPath: null,
			skippedReason: "invalid pick"
		};
		return await this.downloadPick(cwd, pick, signal);
	}
	/** Download exactly the papers the user picked (sequential; the legacy route). */
	async downloadPicks(cwd, picks) {
		const results = [];
		for (const pick of picks) {
			if (pick === null || pick.pdfUrl === "" || pick.title === "") {
				results.push({
					id: pick?.id ?? "?",
					downloadedPath: null,
					skippedReason: "invalid pick"
				});
				continue;
			}
			results.push(await this.downloadPick(cwd, pick));
		}
		return results;
	}
	/**
	* Locate the exact paper a precise citation anchors on. Cheap and synchronous-
	* first: a single verbatim arXiv title query, NO LLM spend. Returns a
	* candidate-shaped record (isTarget, plus abstract for the analysis step) or
	* null when arXiv has nothing matching.
	*/
	async locate(cwd, title) {
		if (!(await this.gate(cwd)).ok || title.trim() === "") return null;
		try {
			const records = await fetchArxivCandidates({
				phrases: [],
				categories: [],
				timeWindowDays: 0,
				maxCandidates: 8,
				preciseTitle: title
			}, void 0);
			const record = records.find((item) => item.isTarget === true) ?? records[0] ?? null;
			if (record === null) return null;
			return {
				id: record.id,
				source: record.source,
				title: record.title,
				authors: record.authors,
				published: record.published,
				url: record.absUrl,
				pdfUrl: record.pdfUrl,
				reason: "",
				score: 0,
				isTarget: true,
				abstract: record.abstract
			};
		} catch {
			return null;
		}
	}
	/**
	* Analyze the located target paper in the reader's template dimensions
	* (背景 / 动机 / 进展 / 原理方法 / 实验 / 贡献 / 局限 / 启发). Runs on the arXiv
	* abstract — a fast first read, not full-text. Optionally narrow to one
	* template dimension via `template` (default: the full dimension set).
	*/
	async analyze(target, opts) {
		const dimensionLines = Object.entries(READER_TEMPLATES).filter(([key]) => opts.template === void 0 || key === opts.template).map(([key, dim]) => `【${dim.label}】${dim.instruction}`);
		const system = [
			"你是学术论文深度分析助手（依据用户定义的精读模板）。",
			"根据提供的论文信息（标题、作者、年份、摘要），输出结构化、精准、克制的分析。只依据已有信息，不要编造摘要里没有的实验数字或结论；信息不足的维度如实说明\"摘要未提及\"。",
			opts.template === void 0 ? "请按下列全部维度，对论文做结构化深度分析" : "请只针对该维度做归纳，不要展开其它维度",
			...dimensionLines,
			"输出为 Markdown：每个维度用二级标题（## 维度名），正文分点；不写客套话、不重复标题。",
			FORMULA_RULE,
			LANGUAGE_RULE
		].join("\n");
		const user = `标题：${target.title}\n作者/年份：${target.published ?? ""}\n\n摘要：\n${target.abstract.trim()}`;
		return {
			text: await this.llm.completeText({
				provider: opts.provider,
				model: opts.model,
				system,
				user,
				maxTokens: opts.template === void 0 ? 5200 : 1800,
				signal: opts.signal,
				...opts.reasoningEffort !== void 0 && opts.reasoningEffort !== "" ? { reasoningEffort: opts.reasoningEffort } : {}
			}),
			template: opts.template
		};
	}
};
//#endregion
//#region src/host/lookup.ts
const fail$5 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$5 = (value) => ({
	ok: true,
	value
});
const ARXIV_API = "https://export.arxiv.org/api/query";
const S2_MATCH_API = "https://api.semanticscholar.org/graph/v1/paper/search/match";
const OPENALEX_WORKS = "https://api.openalex.org/works";
/** Per-call time budget: a lookup is an interactive action, not a batch job. */
const LOOKUP_TIMEOUT_MS = 1e4;
/**
* Attempts per call, and how long to wait between them.
*
* A lookup is an *interactive* action — the user is staring at a spinner — so
* the retry budget is far tighter than the recommender's batch budget. Measured
* worst case with the recommender's numbers: three sources in series, each
* retrying three times with 1.2s/2.4s backoff, is >30s before the user sees
* “nothing found”. That is worse than a fast honest failure, because the user
* can just press the button again.
*
* 429 is also deliberately NOT retried hard: measured against this campus
* egress, both OpenAlex (“free daily budget … used up, resets at midnight UTC”)
* and Semantic Scholar answer 429 for minutes-to-a-day at a time. Retrying that
* only delays the answer that arXiv could already give.
*/
const LOOKUP_MAX_ATTEMPTS = 2;
const LOOKUP_RETRY_BASE_MS = 400;
/** How many records one lookup may return. */
const LOOKUP_LIMIT = 20;
/** Author-only searches return a lot; keep the pool modest and cheap. */
const AUTHOR_POOL = 40;
/** Serialise arXiv calls onto the same ≥1.2s grid the recommender uses. */
let arxivNextSlot = 0;
async function arxivThrottle() {
	const now = Date.now();
	const wait = Math.max(0, arxivNextSlot - now);
	arxivNextSlot = Math.max(now, arxivNextSlot) + 300;
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
/** Escape a value for an arXiv boolean query (`"` and `\` are the risky pair). */
function arxivQuote(value) {
	return value.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
}
/** arXiv `id_list` URL — an exact fetch by id, no relevance search. */
function arxivIdListUrl(ids, maxResults = 10) {
	const url = new URL(ARXIV_API);
	url.searchParams.set("id_list", ids.join(","));
	url.searchParams.set("max_results", String(maxResults));
	return url.toString();
}
/**
* arXiv search URL built from the clues.
*
* Each clue is ANDed when another one is present (author + title is a much
* better query than either alone) but a single clue stands alone. A title-like
* clue is quoted verbatim in `all:`, which is the only form that survives
* titles carrying coined names.
*/
function arxivClueQueryUrl(clues, maxResults = AUTHOR_POOL) {
	const parts = [];
	const haveTitle = clues.title.trim() !== "";
	const haveAuthors = clues.authors.length > 0;
	if (haveTitle) {
		const title = arxivQuote(clues.title);
		parts.push(haveAuthors ? `(ti:"${title}" OR abs:"${title}")` : `all:"${title}"`);
	}
	if (haveAuthors) {
		const authorExpr = clues.authors.map((name) => `au:"${arxivQuote(name)}"`).join(" OR ");
		parts.push(clues.authors.length === 1 ? authorExpr : `(${authorExpr})`);
	}
	if (clues.year !== "") parts.push(`submittedDate:[${clues.year}01010000 TO ${clues.year}12312359]`);
	if (parts.length === 0) return "";
	const url = new URL(ARXIV_API);
	url.searchParams.set("search_query", parts.join(" AND "));
	url.searchParams.set("max_results", String(maxResults));
	url.searchParams.set("sortBy", "relevance");
	url.searchParams.set("sortOrder", "descending");
	return url.toString();
}
/** Semantic Scholar title-match URL (their purpose-built “the paper is this”). */
function semanticScholarMatchUrl(title) {
	const url = new URL(S2_MATCH_API);
	url.searchParams.set("query", title.trim());
	url.searchParams.set("fields", "title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf");
	return url.toString();
}
/** Semantic Scholar paper URL by S2 / arXiv / DOI id (used for the DOI path). */
function semanticScholarPaperUrl(id) {
	const url = new URL(`https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(id)}`);
	url.searchParams.set("fields", "title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf");
	return url.toString();
}
/** OpenAlex single-work URL by DOI (the DOI resolver). */
function openAlexDoiUrl(doi) {
	return new URL(`${OPENALEX_WORKS}/https://doi.org/${doi}`).toString();
}
/** OpenAlex search URL, constrained to title words when a title is given. */
function openAlexLookupUrl(clues, perPage = 10) {
	const url = new URL(OPENALEX_WORKS);
	const filters = [];
	if (clues.title !== "") {
		url.searchParams.set("search", clues.title.trim());
		filters.push("title.search:" + clues.title.trim().replace(/[,:]/g, " "));
	}
	if (clues.authors.length > 0) filters.push("raw_author_name.search:" + clues.authors[0].replace(/[,:]/g, " "));
	if (clues.year !== "") filters.push(`publication_year:${clues.year}`);
	if (filters.length > 0) url.searchParams.set("filter", filters.join(","));
	url.searchParams.set("per-page", String(perPage));
	url.searchParams.set("select", "id,doi,title,authorships,publication_year,publication_date,primary_location,cited_by_count,abstract_inverted_index");
	return url.toString();
}
/** One arXiv Atom record → the recommender's paper shape. */
function parseArxivEntries(xml) {
	const records = [];
	for (const entry of splitAtomEntries(xml)) {
		const id = (atomField(entry, "id") || "").split("/abs/").pop() ?? "";
		const title = atomField(entry, "title");
		if (id === "" || title === "") continue;
		records.push({
			id,
			source: "arxiv",
			title,
			authors: atomAuthors(entry),
			published: atomField(entry, "published").slice(0, 10),
			abstract: atomField(entry, "summary"),
			absUrl: `https://arxiv.org/abs/${id}`,
			pdfUrl: `https://arxiv.org/pdf/${id}`
		});
	}
	return records;
}
/** One S2 paper record → the shared record shape (null when unusable). */
function parseS2LookupRecord(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	const title = typeof record.title === "string" ? record.title.trim() : "";
	if (title === "") return null;
	const external = typeof record.externalIds === "object" && record.externalIds !== null ? record.externalIds : {};
	const arxiv = typeof external.ArXiv === "string" ? external.ArXiv.trim() : "";
	const doi = typeof external.DOI === "string" ? external.DOI.trim() : "";
	const paperId = typeof record.paperId === "string" ? record.paperId.trim() : "";
	const id = arxiv !== "" ? arxiv : paperId !== "" ? paperId : doi !== "" ? `doi:${doi}` : "";
	if (id === "") return null;
	const authors = Array.isArray(record.authors) ? record.authors.map((item) => {
		const entry = typeof item === "object" && item !== null ? item : {};
		return typeof entry.name === "string" ? entry.name.trim() : "";
	}).filter((name) => name !== "").join(", ") : "";
	const openPdf = typeof record.openAccessPdf === "object" && record.openAccessPdf !== null ? record.openAccessPdf : {};
	const openPdfUrl = typeof openPdf.url === "string" ? openPdf.url.trim() : "";
	const year = typeof record.year === "number" ? String(record.year) : "";
	return {
		id,
		source: "semantic-scholar",
		title,
		authors,
		published: typeof record.publicationDate === "string" && record.publicationDate !== "" ? record.publicationDate.slice(0, 10) : year !== "" ? `${year}-01-01` : "",
		absUrl: typeof record.url === "string" && record.url !== "" ? record.url : arxiv !== "" ? `https://arxiv.org/abs/${arxiv}` : "",
		pdfUrl: arxiv !== "" ? `https://arxiv.org/pdf/${arxiv}` : openPdfUrl,
		abstract: typeof record.abstract === "string" ? record.abstract : "",
		doi,
		...typeof record.venue === "string" && record.venue !== "" ? { venue: record.venue } : {},
		...typeof record.citationCount === "number" ? { citationCount: record.citationCount } : {}
	};
}
/** OpenAlex's inverted abstract index → plain text ('' when absent). */
function openAlexAbstract(inverted) {
	if (typeof inverted !== "object" || inverted === null) return "";
	const pairs = [];
	for (const [word, positions] of Object.entries(inverted)) {
		if (!Array.isArray(positions)) continue;
		for (const position of positions) if (typeof position === "number") pairs.push([position, word]);
	}
	return pairs.sort((a, b) => a[0] - b[0]).map((pair) => pair[1]).join(" ");
}
/** One OpenAlex work → the shared record shape (null when unusable). */
function parseOpenAlexLookupRecord(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	const title = typeof record.title === "string" ? record.title.trim() : "";
	if (title === "") return null;
	const doi = (typeof record.doi === "string" ? record.doi : "").replace(/^https?:\/\/doi\.org\//i, "");
	const openalexId = typeof record.id === "string" ? record.id.split("/").pop() ?? "" : "";
	const id = doi !== "" ? `doi:${doi}` : openalexId !== "" ? openalexId : "";
	if (id === "") return null;
	const authors = (Array.isArray(record.authorships) ? record.authorships : []).map((item) => {
		const entry = typeof item === "object" && item !== null ? item : {};
		const author = typeof entry.author === "object" && entry.author !== null ? entry.author : {};
		return typeof author.display_name === "string" ? author.display_name.trim() : "";
	}).filter((name) => name !== "").join(", ");
	const location = typeof record.primary_location === "object" && record.primary_location !== null ? record.primary_location : {};
	const source = typeof location.source === "object" && location.source !== null ? location.source : {};
	const venue = typeof source.display_name === "string" ? source.display_name : "";
	const year = typeof record.publication_year === "number" ? String(record.publication_year) : "";
	return {
		id,
		source: "openalex",
		title,
		authors,
		published: typeof record.publication_date === "string" && record.publication_date !== "" ? record.publication_date.slice(0, 10) : year !== "" ? `${year}-01-01` : "",
		absUrl: doi !== "" ? `https://doi.org/${doi}` : typeof record.id === "string" ? record.id : "",
		pdfUrl: "",
		abstract: openAlexAbstract(record.abstract_inverted_index),
		doi,
		...venue !== "" ? { venue } : {},
		...typeof record.cited_by_count === "number" ? { citationCount: record.cited_by_count } : {}
	};
}
/** The `data` array of an S2 title-match response (0 or 1 entries). */
function parseS2MatchResponse(json) {
	const payload = typeof json === "object" && json !== null ? json : {};
	return Array.isArray(payload.data) ? payload.data : [];
}
/** The `results` array of an OpenAlex works response. */
function parseOpenAlexResults(json) {
	const payload = typeof json === "object" && json !== null ? json : {};
	return Array.isArray(payload.results) ? payload.results : [];
}
/**
* Workspace-gated clue lookup: parse what the user pasted, query the sources
* that can answer it, and rank the records against the clues.
*
* Never throws: each source is independent, and one failing must not hide what
* the others found (the same rule the recommend pool follows).
*/
var LookupService = class {
	gate;
	fetchImpl;
	constructor(gate, fetchImpl = fetch) {
		this.gate = gate;
		this.fetchImpl = fetchImpl;
	}
	/**
	* Run one lookup.
	* @param cwd - workspace root (must pass the gate).
	* @param raw - whatever the user pasted (title / id / DOI / author / citation).
	* @param overrides - explicit field values from the expanded form; they win
	*   over the parsed ones so a user correcting one field does not have to
	*   re-type the rest.
	*/
	async lookup(cwd, raw, overrides = {}) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$5(verdict.error.code, verdict.error.message);
		const parsed = parseLookupClues(raw);
		const clues = {
			arxivId: (overrides.arxivId ?? parsed.arxivId).trim(),
			doi: (overrides.doi ?? parsed.doi).trim(),
			title: (overrides.title ?? parsed.title).trim(),
			authors: (overrides.authors ?? parsed.authors).map((name) => name.trim()).filter((name) => name !== ""),
			year: (overrides.year ?? parsed.year).trim()
		};
		if (!hasAnyClue(clues)) return fail$5("internal", "没有可检索的线索：请给出标题、arXiv id、DOI 或作者");
		const cjkOnly = isCjkOnlyQuery(clues.title === "" ? raw : clues.title) && clues.arxivId === "" && clues.doi === "";
		const records = [];
		const usedSources = [];
		const failedSources = [];
		const failureNotes = [];
		/** Run one source; a failure is recorded, never thrown. */
		const attempt = async (label, task) => {
			try {
				const found = await task();
				records.push(...found);
				if (!usedSources.includes(label)) usedSources.push(label);
			} catch (error) {
				if (!failedSources.includes(label)) failedSources.push(label);
				const note = describeFetchError(error, label);
				if (!failureNotes.includes(note)) failureNotes.push(note);
			}
		};
		const tasks = [];
		if (clues.arxivId !== "") tasks.push(attempt("arXiv", async () => parseArxivEntries(await this.fetchText(arxivIdListUrl([clues.arxivId])))));
		if (clues.doi !== "") {
			tasks.push(attempt("OpenAlex", async () => {
				const record = parseOpenAlexLookupRecord(await this.fetchJson(openAlexDoiUrl(clues.doi)));
				return record === null ? [] : [record];
			}));
			tasks.push(attempt("Semantic Scholar", async () => {
				const record = parseS2LookupRecord(await this.fetchJson(semanticScholarPaperUrl(`DOI:${clues.doi}`)));
				return record === null ? [] : [record];
			}));
		}
		if (clues.title !== "") {
			tasks.push(attempt("arXiv", async () => parseArxivEntries(await this.fetchText(arxivClueQueryUrl(clues)))));
			tasks.push(attempt("Semantic Scholar", async () => {
				return parseS2MatchResponse(await this.fetchJson(semanticScholarMatchUrl(clues.title))).map(parseS2LookupRecord).filter((record) => record !== null);
			}));
		} else if (clues.authors.length > 0) tasks.push(attempt("arXiv", async () => parseArxivEntries(await this.fetchText(arxivClueQueryUrl(clues)))));
		if (clues.title !== "" || clues.authors.length > 0) tasks.push(attempt("OpenAlex", async () => {
			return parseOpenAlexResults(await this.fetchJson(openAlexLookupUrl(clues))).map(parseOpenAlexLookupRecord).filter((record) => record !== null);
		}));
		await Promise.all(tasks);
		const ranked = rankLookupRecords(records, clues, LOOKUP_LIMIT);
		const papers = await this.libraryPapers(path.join(verdict.canonical, LIBRARY_DIR_NAME$1));
		const inLibrary = matchCandidatesToLibrary(ranked.map((entry) => ({
			id: entry.record.id,
			title: entry.record.title
		})), papers);
		return ok$5({
			clues,
			candidates: ranked.map((entry) => this.toCandidate(entry, inLibrary)),
			usedSources,
			failedSources: failedSources.map((label) => {
				const note = failureNotes.find((text) => text.includes(label)) ?? failureNotes[0];
				return note === void 0 ? label : `${label}：${note}`;
			}),
			fetched: records.length,
			...cjkOnly && ranked.length === 0 ? { emptyReason: "cjk-only" } : {}
		});
	}
	/** One scored record → the panel's candidate shape. */
	toCandidate(scored, inLibrary) {
		const record = scored.record;
		return {
			id: record.id,
			source: record.source,
			title: record.title,
			authors: record.authors,
			published: record.published,
			url: record.absUrl,
			pdfUrl: record.pdfUrl,
			reason: scored.matchedBy.length > 0 ? `命中依据：${scored.matchedBy.join(" · ")}` : "线索相似度较低，可能是同名或相关论文",
			score: scored.score,
			verdict: scored.verdict,
			...record.venue !== void 0 && record.venue !== "" ? { venue: record.venue } : {},
			...record.citationCount !== void 0 ? { citationCount: record.citationCount } : {},
			...record.abstract.trim() !== "" ? { abstract: record.abstract.trim().slice(0, 700) } : {},
			...inLibrary.has(record.id) ? { inLibrary: inLibrary.get(record.id) } : {}
		};
	}
	/** GET text with retries for 429/5xx and a per-call timeout. */
	async fetchText(url) {
		return await (await this.fetchWithRetry(url, {})).text();
	}
	/** GET JSON with retries; an S2 key is attached when one is configured. */
	async fetchJson(url) {
		const headers = url.includes("semanticscholar.org") ? semanticScholarHeaders(semanticScholarApiKey()) : {};
		return await (await this.fetchWithRetry(url, headers)).json();
	}
	/** Shared retry/timeout wrapper — the one place a lookup talks to the network. */
	async fetchWithRetry(url, headers) {
		let lastError = /* @__PURE__ */ new Error("lookup 无响应");
		for (let attempt = 1; attempt <= LOOKUP_MAX_ATTEMPTS; attempt += 1) {
			if (url.includes("arxiv.org")) await arxivThrottle();
			try {
				const response = await this.fetchImpl(url, {
					headers,
					signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
				});
				if (response.status === 429) {
					const retryAfter = Number(response.headers.get("retry-after") ?? "");
					if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 2 && attempt < LOOKUP_MAX_ATTEMPTS) {
						await new Promise((resolve) => setTimeout(resolve, retryAfter * 1e3));
						continue;
					}
					throw new Error("HTTP 429（该数据源限流）");
				}
				if (response.status >= 500) {
					lastError = /* @__PURE__ */ new Error(`HTTP ${response.status}`);
					if (attempt < LOOKUP_MAX_ATTEMPTS) {
						await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_BASE_MS * attempt));
						continue;
					}
					throw lastError;
				}
				if (!response.ok) {
					if (response.status === 404) return new Response("", {
						status: 200,
						headers: { "content-type": "text/plain" }
					});
					throw new Error(`HTTP ${response.status}`);
				}
				return response;
			} catch (error) {
				lastError = error;
				if (attempt >= LOOKUP_MAX_ATTEMPTS) break;
				await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_BASE_MS * attempt));
			}
		}
		throw lastError;
	}
	/** Walk the library for its PDFs (depth-capped, best-effort). */
	async libraryPapers(libDir) {
		const out = [];
		const visit = async (dir, rel, depth) => {
			if (depth > 4) return;
			let entries;
			try {
				entries = await promises.readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".")) continue;
				const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
				if (entry.isDirectory()) {
					await visit(path.join(dir, entry.name), childRel, depth + 1);
					continue;
				}
				if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) continue;
				out.push({
					rel: childRel,
					title: entry.name.slice(0, -4)
				});
			}
		};
		await visit(libDir, "", 0);
		return out;
	}
};
//#endregion
//#region src/host/notes.ts
/**
* Summary service: persists the AI-generated markdown summary of a PDF's
* in-place annotations to `<pdf>.summary.md`. Annotations themselves now live
* inside the PDF (see annotate.ts); this file only owns the summary sidecar.
* Writes are gated like the read routes — only inside the workspace's library
* directory.
* @module dsh-reader/host/notes
*/
const fail$4 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$4 = (value) => ({
	ok: true,
	value
});
/** Atomic write: temp file in the same directory, then rename. */
async function atomicWrite(file, content) {
	const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
	try {
		await promises.writeFile(tmp, content, "utf8");
		await promises.rename(tmp, file);
	} catch (error) {
		await promises.rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}
/** Human label for one annotation kind (used in the markdown export). */
function kindLabel(kind) {
	if (kind === "highlight") return "高亮";
	if (kind === "underline") return "划线";
	return "批注";
}
/**
* Build the markdown export for a PDF's annotations, grouped by page then in
* insertion order. Highlights/underlines carry their selected quote; comments
* carry their note text. Emits a stable header with the source pdf basename.
*/
function buildAnnotationsMarkdown(pdfName, annotations) {
	const byPage = /* @__PURE__ */ new Map();
	for (const annotation of annotations) {
		const list = byPage.get(annotation.page);
		if (list === void 0) byPage.set(annotation.page, [annotation]);
		else list.push(annotation);
	}
	const pages = [...byPage.entries()].map(([page, items]) => ({
		page,
		items
	})).sort((a, b) => a.page - b.page);
	const out = [];
	out.push(`# ${pdfName} 标注导出`);
	out.push("");
	out.push(`- **来源文件**: ${pdfName}`);
	out.push(`- **标注总数**: ${annotations.length}`);
	out.push(`- **导出时间**: ${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}`);
	out.push("");
	for (const group of pages) {
		out.push(`## 第 ${group.page} 页`);
		out.push("");
		for (const item of group.items) {
			const label = kindLabel(item.kind);
			const body = item.kind === "comment" ? item.comment ?? "" : item.quote ?? "";
			out.push(`- **[${label}]** ${body.replaceAll("\n", " ")}`);
		}
		out.push("");
	}
	return out.join("\n").trimEnd() + "\n";
}
/**
* Workspace-gated summary access for one library PDF.
*/
var NotesService = class {
	gate;
	constructor(gate) {
		this.gate = gate;
	}
	/** Resolve the pdf + summary paths, gated and traversal-checked. */
	async resolve(cwd, pdf) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return { error: {
			code: verdict.error.code,
			message: verdict.error.message
		} };
		if (!/\.pdf$/i.test(pdf)) return { error: {
			code: "unsupported-type",
			message: "only pdf files can carry a summary"
		} };
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const pdfPath = path.resolve(libDir, pdf);
		if (!isPathInside(libDir, pdfPath)) return { error: {
			code: "path-outside-root",
			message: "path escapes the library root"
		} };
		return {
			pdfPath,
			target: pdf.split("/").pop() ?? pdf
		};
	}
	/** Persist a generated summary to `<pdf>.summary.md`. */
	async writeSummary(cwd, pdf, markdown) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$4(resolved.error.code, resolved.error.message);
		const summaryPath = resolved.pdfPath.replace(/\.pdf$/i, ".summary.md");
		try {
			await atomicWrite(summaryPath, markdown);
		} catch {
			return fail$4("internal", "summary write failed");
		}
		return ok$4({
			file: `${resolved.target.replace(/\.pdf$/i, ".summary.md")}`,
			savedAt: Date.now()
		});
	}
	/** Persist an annotation export to `<pdf>.annotations.md`. */
	async writeExport(cwd, pdf, markdown) {
		const resolved = await this.resolve(cwd, pdf);
		if ("error" in resolved) return fail$4(resolved.error.code, resolved.error.message);
		const exportPath = resolved.pdfPath.replace(/\.pdf$/i, ".annotations.md");
		try {
			await atomicWrite(exportPath, markdown);
		} catch {
			return fail$4("internal", "export write failed");
		}
		return ok$4({
			file: `${resolved.target.replace(/\.pdf$/i, ".annotations.md")}`,
			savedAt: Date.now()
		});
	}
};
//#endregion
//#region src/core/types.ts
/** Vision model requested from the provider by default (accurate, multilingual). */
const DEFAULT_OCR_MODEL = "qwen3.6-chat";
//#endregion
//#region src/core/table.ts
/**
* Table pure helpers (shared): convert a GFM markdown table to CSV (and
* back), and locate a markdown table inside a (possibly prose-wrapped) model
* reply. Used by the region-recognition "table" task (feature E) — the vision
* model emits a markdown table, this module turns it into copyable CSV.
* No Node or DOM APIs — unit-testable.
* @module dsh-reader/core/table
*/
/** Split one markdown table row into its cells (respects escaped \|). */
function splitMarkdownRow(line) {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
	const cells = [];
	let buffer = "";
	let escaped = false;
	for (const char of trimmed) {
		if (escaped) {
			buffer += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			continue;
		}
		if (char === "|") {
			cells.push(buffer.trim());
			buffer = "";
			continue;
		}
		buffer += char;
	}
	cells.push(buffer.trim());
	return cells;
}
/** Whether a line is a markdown table separator row (|---|...). */
function isTableDivider(line) {
	return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");
}
/**
* Parse the first markdown table in a text block into rows of cells. Returns
* [] when no table is present. The header row is row 0; divider rows are
* dropped.
*/
function parseMarkdownTable(text) {
	const lines = text.split("\n");
	let headerIndex = -1;
	for (let index = 0; index < lines.length; index += 1) if (lines[index].trim().startsWith("|")) {
		headerIndex = index;
		break;
	}
	if (headerIndex < 0) return [];
	const rows = [];
	for (let index = headerIndex; index < lines.length; index += 1) {
		const line = lines[index].trim();
		if (line === "") {
			if (rows.length > 0) break;
			continue;
		}
		if (!line.startsWith("|")) {
			if (rows.length > 0) break;
			continue;
		}
		if (index === headerIndex + 1 && isTableDivider(line)) continue;
		rows.push(splitMarkdownRow(line));
	}
	return rows;
}
/** Escape one cell for CSV output (RFC-style quoting). */
function csvCell(value) {
	if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, "\"\"")}"`;
	return value;
}
/** Convert parsed table rows to a CSV string. */
function tableToCsv(rows) {
	return rows.map((row) => row.map((cell) => csvCell(String(cell))).join(",")).join("\n");
}
/** Rebuild a clean GFM markdown table from parsed rows. */
function tableToMarkdown(rows) {
	if (rows.length === 0) return "";
	const out = [];
	const render = (row) => {
		const cells = rows[0]?.length ?? 1;
		const padded = [...row];
		while (padded.length < cells) padded.push("");
		return `| ${padded.map((cell) => String(cell).replace(/\|/g, "\\|")).join(" | ")} |`;
	};
	out.push(render(rows[0]));
	out.push(`| ${(rows[0] ?? []).map(() => "---").join(" | ")} |`);
	for (let index = 1; index < rows.length; index += 1) out.push(render(rows[index]));
	return out.join("\n");
}
/** Extract and convert the first markdown table in a model reply to CSV. */
function extractTableCsv(text) {
	const rows = parseMarkdownTable(text);
	if (rows.length === 0) return {
		markdown: "",
		csv: "",
		rowCount: 0
	};
	const width = Math.max(...rows.map((row) => row.length));
	const padded = rows.map((row) => {
		const next = [...row];
		while (next.length < width) next.push("");
		return next;
	});
	return {
		markdown: tableToMarkdown(padded),
		csv: tableToCsv(padded),
		rowCount: padded.length - 1
	};
}
//#endregion
//#region src/host/ocr.ts
/**
* Region recognition (OCR) for the reader: the browser captures a PNG of the
* text/table/formula region on the rendered canvas and posts it here; the
* service sends the image to a USTC vision model over its OpenAI-compatible
* endpoint and returns LaTeX (formula task) or Markdown (content task).
*
* Credentials are NOT stored here: the service reuses the DSH-configured
* provider key and tunnel already live in the host environment
* (`DEEPSEEK_API_KEY` — the same env var the USTC provider's `apiKeyEnv`
* points at — and the local `http://localhost:4000` tunnel the settings route
* the provider through). Nothing is written to disk or logged; the key only
* travels in the outbound Authorization header.
* @module dsh-reader/host/ocr
*/
/**
* Payload-size safety cap (~4.5 MB base64). A single captured region is
* tens of KB; anything near this is a malformed client.
*/
const MAX_IMAGE_CHARS = 6e6;
/** Request timeout for the vision call (vision inference can be slow). */
const REQUEST_TIMEOUT_MS = 9e4;
/** Task-specific instruction texts sent alongside the image. */
const PROMPTS = {
	formula: [
		"你是学术公式识别助手。识别图片里出现的数学公式，逐条输出对应的 LaTeX 源码。",
		"要求：行内公式用 $...$ 包裹，独立展示的公式用 $$...$$ 包裹；下标/上标/求和/积分/分式/矩阵/范数等用标准 LaTeX 命令精确表达（如 \\sum_{i=1}^{n}、\\frac{a}{b}、\\int_0^\\infty、\\|\\theta\\|、\\log p_\\theta）。",
		"只输出公式本身（公式之间用空行分隔），不要输出任何解释或原文。"
	].join("\n"),
	content: [
		"你是学术文档识别助手。识别图片中的文字与表格，输出为 Markdown。",
		"要求：标题与段落保持原文的层级与结构；表格用 GFM 表格（第一行表头，第二行 |---|）；列表用 - 或数字序号；数学公式用 $...$ 或 $$...$$；文字尽量逐字保留，不要改写。",
		"只输出 Markdown 结果，不要任何解释。"
	].join("\n"),
	table: [
		"你是学术表格识别助手。识别图片中的表格，输出为一个干净的 GFM Markdown 表格。",
		"严格只输出一个表格：第一行是表头，第二行是 |---| 分隔行，之后每行对应原表一行；单元格内的换行改为空格；数字、单位、公式（用 $...$）保持原样。",
		"只输出表格本身，不要标题、说明、代码块围栏或任何其它文字。"
	].join("\n")
};
/** Trim a trailing slash so base + path concatenation is predictable. */
function joinUrl(base, suffix) {
	return `${base.replace(/\/+$/, "")}${suffix}`;
}
/**
* Workspace-neutral vision recognition service for the reader.
*/
var OcrService = class {
	/** Recognize one captured region as LaTeX (formula) or Markdown (content). */
	async recognize(imageDataUrl, task, requestedModel) {
		if (typeof imageDataUrl !== "string" || imageDataUrl === "") throw new Error("missing image data");
		if (imageDataUrl.length > MAX_IMAGE_CHARS) throw new Error("image too large");
		const key = process.env.DEEPSEEK_API_KEY ?? "";
		if (key === "") throw new Error("未检测到 DEEPSEEK_API_KEY，无法调用识别模型（与 dsh 的 USTC 通道同一把 key）");
		if (!imageDataUrl.includes("base64,")) throw new Error("malformed image data url");
		const baseUrl = process.env.USTC_LLM_BASE_URL?.trim() !== "" && process.env.USTC_LLM_BASE_URL !== void 0 ? process.env.USTC_LLM_BASE_URL : "http://localhost:4000";
		const model = (requestedModel?.trim() ?? "") !== "" ? requestedModel.trim() : DEFAULT_OCR_MODEL;
		const endpoint = joinUrl(baseUrl, "/v1/chat/completions");
		const body = {
			model,
			temperature: 0,
			max_tokens: 4096,
			messages: [{
				role: "user",
				content: [{
					type: "image_url",
					image_url: { url: imageDataUrl }
				}, {
					type: "text",
					text: PROMPTS[task]
				}]
			}]
		};
		let response;
		try {
			response = await fetch(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${key}`
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
		} catch (error) {
			throw new Error(`识别请求失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (!response.ok) {
			let detail = "";
			try {
				const raw = await response.text();
				const parsed = JSON.parse(raw);
				detail = parsed.error?.message ?? parsed.message ?? "";
			} catch {
				detail = "";
			}
			throw new Error(`识别模型返回 ${response.status}${detail !== "" ? `：${detail}` : ""}`);
		}
		let payload;
		try {
			payload = await response.json();
		} catch {
			throw new Error("识别模型返回了无法解析的响应");
		}
		const record = typeof payload === "object" && payload !== null ? payload : {};
		const choice = (Array.isArray(record.choices) ? record.choices : [])[0];
		const message = typeof choice === "object" && choice !== null ? choice.message : void 0;
		const content = typeof message === "object" && message !== null ? message.content : void 0;
		const text = typeof content === "string" ? content.trim() : Array.isArray(content) ? content.map((block) => typeof block === "object" && block !== null && typeof block.text === "string" ? block.text : "").join("").trim() : "";
		if (text === "") throw new Error("识别模型没有返回内容，请重试或换用公式任务");
		if (task === "table") {
			const table = extractTableCsv(text);
			if (table.csv === "") throw new Error("未识别出表格，请重试或换用「内容/表格 → Markdown」");
			return {
				text: table.markdown,
				model,
				markdown: table.markdown,
				csv: table.csv,
				rowCount: table.rowCount
			};
		}
		return {
			text,
			model
		};
	}
};
//#endregion
//#region src/core/outline.ts
/**
* Longest heading text kept. Generous on purpose: a re-joined two-line paper
* title ("STAR: Sparse Tactile Representation Learning in Vision–Tactile–
* Language–Action Models for Dexterous Manipulation" is 111 characters) is one
* heading, while a merged body paragraph would be far longer than this.
*/
const MAX_HEADING_CHARS = 140;
/** Longest heading in words; body sentences are longer. */
const MAX_HEADING_WORDS = 18;
/** Text smaller than this share of the body size is a figure/table label. */
const FIGURE_TEXT_RATIO = .85;
/** A heading this much larger than the body stands out on size alone. */
const LARGE_HEADING_RATIO = 1.15;
/** Numbered headings may be body-sized but not smaller. */
const NUMBERED_MIN_RATIO = .98;
/** Share of capitals that marks an all-caps (small-caps) heading. */
const ALL_CAPS_SHARE = .6;
/** Text repeated on at least this many pages is a running header. */
const RUNNING_HEADER_PAGES = 3;
/** Hard cap on headings reported per page. */
const MAX_ROWS_PER_PAGE = 12;
/**
* A size must carry at least this share of a line's characters to define it.
* Deliberately low: in fake small caps the big capitals are only ~30% of the
* characters ("II. E" + "MBODIED" + "R" + "OBOTS"), while a genuine superscript
* is one or two lone characters and stays below the threshold.
*/
const SIZE_SHARE = .15;
/** Letters must make up this share of the non-space characters. */
const MIN_LETTER_SHARE = .6;
/** A wrapped heading fills at least this share of the page width. */
const WRAP_WIDTH_SHARE = .45;
/** Text this much larger than the body is set as a title (its lines wrap). */
const TITLE_SIZE_RATIO = 1.35;
/**
* Level marker for a heading without a number: its depth comes from the
* document's size tiers, not from a fixed ratio. A 12pt "References" and an
* 11pt "Experimental Setup" are one tier apart, so References is a chapter and
* Experimental Setup a subsection — regardless of what ratio they each are to
* the body size.
*/
const UNNUMBERED = 0;
/** Highest integer accepted as a chapter number (bigger = figure annotation). */
const MAX_SECTION_NUMBER = 20;
/** Section words that head a section without a number ("References"). */
const SECTION_WORD = /^(?:abstract|introduction|related work|background|motivation|method|methods|methodology|approach|experiments?|experimental setup|results?|evaluation|discussion|ablation study|limitations?|conclusions?|future work|references?|bibliography|acknowledge?ments?|appendix|supplementary material)/i;
/** Abbreviations whose trailing period does not end a sentence. */
const ABBREVIATION = /(?:^|[\s(])(?:al|etc|vs|cf|e\.g|i\.e|fig|figs|eq|eqs|sec|ref|refs|no|vol|pp|ch|tab|dr|prof|approx)\.$/i;
/** URLs, e-mail addresses and arXiv side stamps are never headings. */
const LOOKS_LIKE_METADATA = /(?:https?:\/\/|www\.|\barxiv:|\bdoi:|\b[\w.+-]+@[\w-]+\.)/i;
/** Equation tags ("(12)") close a formula line, not a heading. */
const ENDS_WITH_EQUATION_TAG = /\(\d{1,3}\)\s*$/;
/** Figure sub-panel labels: "(c) RealMan RM75", "(a) Sharpa Wave". */
const LOOKS_LIKE_PANEL_LABEL = /^[([][a-zA-Z0-9]{1,2}[)\]]/;
/** A comma-separated name ("Siyu Wu", "Huang Kaixiang"). */
const NAME_PART = /^\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,2}$/u;
/** Font ids are per-page resource names ("g_d3_f5"); compare the face suffix. */
function faceKey$1(font) {
	return font.replace(/^g_d\d+_/, "");
}
/** Word count, ignoring tokens without any letter or digit. */
function wordCount(text) {
	return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}
/** Share of letters that are capitals (letter-spaced small caps score high). */
function capitalShare(text) {
	const letters = text.replace(/[^A-Za-z]/g, "");
	if (letters.length === 0) return 0;
	return letters.replace(/[^A-Z]/g, "").length / letters.length;
}
/** Share of non-space characters that are letters (formulas score low). */
function letterShare(text) {
	const tight = text.replace(/\s+/g, "");
	if (tight === "") return 0;
	return (tight.match(/\p{L}/gu) ?? []).length / tight.length;
}
/** Whether the text carries a sentence break (". " not from an abbreviation). */
function hasSentenceBreak(text) {
	const pattern = /\.\s/g;
	let match;
	while ((match = pattern.exec(text)) !== null) if (!ABBREVIATION.test(text.slice(0, match.index + 1))) return true;
	return false;
}
/** Running prose ends with soft punctuation or a hyphen (a break, not a heading). */
function endsLikeSentence(text) {
	return /[,;:\u3001\uff0c\uff1b\uff1a-]$/.test(text.trim());
}
/** Captions ("Figure 1:", "Table 7 ") are never headings. */
function looksLikeCaption(text) {
	return /^(?:fig(?:ure)?|tab(?:le)?|alg(?:orithm)?|listing|eq(?:uation)?)\.?\s*[\dIVX]/i.test(text);
}
/**
* An author list: comma-separated capitalized names. Two parts are enough
* because the column cut can leave only the tail of a long author line, and a
* heading never reads "Siyu Wu , Linjing You" — its parts would contain a
* lowercase function word.
*/
function looksLikeAuthorList(text) {
	const parts = text.split(",").map((part) => part.trim()).filter((part) => part !== "");
	if (parts.length < 2) return false;
	return parts.filter((part) => NAME_PART.test(part.replace(/[\d*†‡∗§¶]+/g, " ").replace(/\s+/g, " ").trim())).length >= Math.ceil(parts.length * .8);
}
/**
* Collapse letter-spacing artefacts of small-caps headings: a lone capital
* followed by an all-capital word is one word ("R ELATED" → "RELATED",
* "T ACTILE 3D G EOMETRY" → "TACTILE 3D GEOMETRY"). Real word breaks
* ("DESIGN AND SETUP") and numbered labels ("I.", "A.") stay untouched,
* because those tokens are longer than one character.
*/
function collapseLetterSpacing(text) {
	const tokens = text.split(" ").filter((token) => token !== "");
	const out = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		const next = tokens[index + 1];
		if (/^[A-Z]$/.test(token) && next !== void 0 && /^[A-Z]{2}/.test(next)) {
			tokens[index + 1] = token + next;
			continue;
		}
		out.push(token);
	}
	return out.join(" ");
}
/** Dominant value of `pick(item)` weighted by each item's character count. */
function dominant(items, pick) {
	const weights = /* @__PURE__ */ new Map();
	for (const item of items) {
		const key = pick(item);
		weights.set(key, (weights.get(key) ?? 0) + (item.str.trim().length || 1));
	}
	let best;
	let bestWeight = -1;
	for (const [key, weight] of weights) if (weight > bestWeight) {
		best = key;
		bestWeight = weight;
	}
	return best;
}
/**
* The line's typographic size: the largest item size that carries a real share
* of the line's characters. Fake small caps keep their big capital (40% of
* "II. R ELATED"), while a single oversized glyph inside a formula (one
* character out of fifty) cannot inflate the line into a "heading".
*/
function typographicSize(items) {
	const weights = /* @__PURE__ */ new Map();
	let total = 0;
	for (const item of items) {
		const chars = item.str.trim().length || 1;
		weights.set(item.size, (weights.get(item.size) ?? 0) + chars);
		total += chars;
	}
	let size = 0;
	for (const [value, weight] of weights) {
		if (weight < total * SIZE_SHARE) continue;
		if (value > size) size = value;
	}
	if (size > 0) return size;
	let largest = 0;
	for (const value of weights.keys()) largest = Math.max(largest, value);
	return largest;
}
/** The document's dominant body size and font face, weighted by characters. */
function bodyStyle(pages) {
	const sizes = /* @__PURE__ */ new Map();
	const fonts = /* @__PURE__ */ new Map();
	for (const page of pages) for (const item of page.items) {
		const chars = item.str.trim().length;
		if (chars === 0 || item.size <= 0) continue;
		sizes.set(item.size, (sizes.get(item.size) ?? 0) + chars);
		const face = faceKey$1(item.font);
		if (face !== "") fonts.set(face, (fonts.get(face) ?? 0) + chars);
	}
	let size = 0;
	let bestSize = -1;
	for (const [value, weight] of sizes) if (value >= 4 && weight > bestSize) {
		bestSize = weight;
		size = value;
	}
	let font = "";
	let bestFont = -1;
	for (const [value, weight] of fonts) if (weight > bestFont) {
		bestFont = weight;
		font = value;
	}
	return {
		size,
		font,
		romanChapters: usesRomanChapters(pages)
	};
}
/** Whether the document numbers its chapters with roman numerals (I, II, …). */
function usesRomanChapters(pages) {
	for (const page of pages) {
		const text = page.items.map((item) => item.str.trim()).join(" ");
		if (/(?:^|\s)(?:I|II|III|IV|V|VI|VII|VIII|IX|X)\.\s+\p{Lu}/u.test(text)) return true;
	}
	return false;
}
/** Group one page's items into baseline clusters, top-down (PDF y descending). */
function clusterLines(items, tolerance) {
	const sorted = [...items].sort((left, right) => right.y - left.y);
	const clusters = [];
	for (const item of sorted) {
		const last = clusters[clusters.length - 1];
		if (last !== void 0 && Math.abs(last.y - item.y) <= tolerance) {
			last.items.push(item);
			continue;
		}
		clusters.push({
			y: item.y,
			items: [item]
		});
	}
	return clusters;
}
/**
* Cut one baseline cluster into per-column runs. What separates two columns is
* not an absolutely wide gap — an IEEE gutter is only ~14pt — but a gap that is
* wide *relative to the type size around it* and that sits near the page's
* middle. Word spacing (2–4pt at 10pt type) never qualifies, so justified text
* and centred titles stay whole.
*/
function splitAtColumns(items, pageWidth) {
	const sorted = [...items].sort((left, right) => left.x - right.x);
	const size = typographicSize(sorted);
	const minGap = Math.max(6, size * 1.2);
	const low = pageWidth * .3;
	const high = pageWidth * .7;
	const runs = [];
	let current = [];
	let previousEnd = Number.NEGATIVE_INFINITY;
	for (const item of sorted) {
		if (current.length > 0) {
			const gap = item.x - previousEnd;
			const middle = previousEnd + gap / 2;
			if (gap >= minGap && middle >= low && middle <= high) {
				runs.push(current);
				current = [];
			}
		}
		current.push(item);
		previousEnd = item.width > 0 ? item.x + item.width : item.x;
	}
	if (current.length > 0) runs.push(current);
	return runs;
}
/**
* Which column a line occupies. Rows wider than the middle band are full-width
* (titles, wide tables, figure captions) and act as band separators.
*/
function columnOf(line, pageWidth) {
	if (line.x1 <= pageWidth * .55) return "left";
	if (line.x0 >= pageWidth * .45) return "right";
	return "full";
}
/** Build the judged `Line` view of one run of items, or null when it is empty. */
function toLine(run, page, y) {
	const items = run.filter((item) => item.str.trim() !== "").sort((left, right) => left.x - right.x);
	if (items.length === 0) return null;
	const size = typographicSize(items);
	if (size <= 0) return null;
	const font = dominant(items, (item) => faceKey$1(item.font)) ?? "";
	const text = collapseLetterSpacing(items.map((item) => item.str.trim()).join(" ").replace(/\s+/g, " "));
	if (text === "") return null;
	let x0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	for (const item of items) {
		x0 = Math.min(x0, item.x);
		x1 = Math.max(x1, item.width > 0 ? item.x + item.width : item.x);
	}
	return {
		page,
		y,
		x0,
		x1,
		size,
		font,
		text,
		items,
		column: "full"
	};
}
/**
* Put one page's lines in reading order. Full-width lines (titles, wide tables,
* captions) split the page into bands; each band reads left column top-down and
* then right column top-down. A page without columns and without a single
* full-width line keeps plain top-down order.
*/
function orderPage(lines, pageWidth) {
	const classified = lines.map((line) => ({
		...line,
		column: columnOf(line, pageWidth)
	}));
	const byY = (left, right) => right.y - left.y;
	if (!classified.some((line) => line.column !== "full")) return [...classified].sort(byY);
	const ordered = [];
	let band = [];
	const flush = () => {
		if (band.length === 0) return;
		ordered.push(...band.filter((line) => line.column === "left").sort(byY), ...band.filter((line) => line.column === "right").sort(byY));
		band = [];
	};
	for (const line of [...classified].sort(byY)) {
		if (line.column === "full") {
			flush();
			ordered.push(line);
			continue;
		}
		band.push(line);
	}
	flush();
	return ordered;
}
/**
* The unnumbered appendix convention: a lone capital, a space, then a title
* ("A Related Work", "B Model Details"). No dot, so `leadingMarker` does not see
* it — but it is a heading, and a heading that follows another heading is never
* that heading's continuation.
*/
function looksLikeUnnumberedAppendixHeading(text) {
	if (!/^[A-Z]\s+\p{Lu}/u.test(text)) return false;
	const rest = text.slice(2);
	if (wordCount(rest) > 8) return false;
	return !hasSentenceBreak(rest) && !endsLikeSentence(rest);
}
/** Parse a leading heading marker together with the size it was printed at. */
function leadingMarker(line) {
	const numeric = /^(\d{1,2}(?:\.\d{1,2}){0,3})\.?\s+(\S.*)$/.exec(line.text);
	const roman = /^(II|III|IV|VI|VII|VIII|IX|XI|XII|XIII|XIV|XV|XVI|X|V|I)\.\s+(\S.*)$/.exec(line.text);
	const letter = /^([A-Z])\.\s+(\S.*)$/.exec(line.text);
	let kind;
	let token;
	let rest;
	if (numeric !== null) {
		kind = "numeric";
		token = numeric[1];
		rest = numeric[2];
	} else if (roman !== null) {
		kind = "roman";
		token = roman[1];
		rest = roman[2];
	} else if (letter !== null) {
		kind = "letter";
		token = `${letter[1]}.`;
		rest = letter[2];
	} else return null;
	if (!/^[\p{Lu}\p{N}]/u.test(rest)) return null;
	const first = line.items[0];
	return {
		kind,
		token,
		size: first?.size ?? line.size,
		rest
	};
}
/**
* Does the heading body carry at least one real word? "Stage1" does not count:
* figure panel labels are word+digit compounds, while every real heading has a
* plain word in it.
*/
function hasRealWord(text) {
	return /(?<![\p{L}\p{N}])\p{L}{3,}(?![\p{N}])/u.test(text);
}
/**
* Figure-panel / table-header debris that survives the column cut. Only two
* shapes are rejected here, because everything else is judged per line by
* `headingLevel`:
*
* - an author line ("Siyu Wu , Linjing You"), which is a list of names;
* - a label row with no prose word at all ("Stage1 Stage2", "26 Data Sources
*   21 Tactile Sensors").
*
* A numbered heading and an all-caps heading both pass: the numbered marker is
* recognized first, and small caps are a real heading style.
*/
function looksLikeLabelRow(line) {
	const text = line.text;
	if (leadingMarker(line) !== null) return false;
	const tokens = text.split(/\s+/).filter((token) => token !== "" && token !== ",");
	if (tokens.length < 2) return false;
	if (looksLikeAuthorList(text)) return true;
	if (text.replace(/[^A-Za-z]/g, "").length >= 6 && capitalShare(text) >= ALL_CAPS_SHARE) return false;
	if (tokens.filter((token) => /^\p{Ll}{4,}$|^\p{Lu}\p{Ll}{3,}$/u.test(token)).length > 0) return false;
	if (/^[\p{N}]/u.test(text)) return true;
	return tokens.every((token) => /^[\p{Lu}\p{Ll}\p{N}][\p{L}\p{N}.'\-–/]{0,14}$/u.test(token));
}
/**
* Heading level of a line, or null when it is not a heading. Level 1 is a
* chapter, 2 a subsection, and so on (numeric depth, roman = chapter,
* lettered = appendix chapter).
*/
function headingLevel$1(line, marker, body) {
	const text = line.text;
	if (text.length < 3 || text.length > MAX_HEADING_CHARS) return null;
	if (looksLikeCaption(text)) return null;
	if (LOOKS_LIKE_METADATA.test(text)) return null;
	if (ENDS_WITH_EQUATION_TAG.test(text)) return null;
	if (LOOKS_LIKE_PANEL_LABEL.test(text)) return null;
	if (looksLikeAuthorList(text)) return null;
	const headingBody = marker !== null ? marker.rest : text;
	if (hasSentenceBreak(headingBody)) return null;
	if (marker === null && endsLikeSentence(headingBody)) return null;
	if (letterShare(headingBody) < MIN_LETTER_SHARE) return null;
	if (body.size > 0 && line.size < body.size * FIGURE_TEXT_RATIO) return null;
	const words = wordCount(headingBody);
	if (words < 1 || words > MAX_HEADING_WORDS) return null;
	if (marker !== null) {
		if (marker.size < line.size * .9) return null;
		if (body.size > 0 && line.size < body.size * NUMBERED_MIN_RATIO) return null;
		if (!hasRealWord(headingBody)) return null;
		const letteredInRomanDoc = marker.kind === "letter" && body.romanChapters === true;
		if (!(body.size > 0 && line.size >= body.size * 1.02 || body.font !== "" && line.font !== body.font || capitalShare(headingBody) >= ALL_CAPS_SHARE || letteredInRomanDoc)) return null;
		if (marker.kind === "numeric") {
			const head = Number(marker.token.split(".")[0]);
			if (!Number.isFinite(head) || head > MAX_SECTION_NUMBER) return null;
			return Math.min(marker.token.split(".").length, 4);
		}
		return marker.kind === "roman" ? 1 : 2;
	}
	const larger = body.size > 0 && line.size >= body.size * LARGE_HEADING_RATIO;
	const sectionWord = SECTION_WORD.test(text) && words <= 6;
	if (!larger && !sectionWord) return null;
	if (!larger && body.size > 0 && line.size < body.size * 1.05) return null;
	if (SECTION_WORD.test(text) && /^(?:references?|bibliography|appendix|acknowledge?ments?|supplementary material|abstract|参考文献)/i.test(text)) return 1;
	return UNNUMBERED;
}
/**
* Re-join a heading the PDF wrapped onto a second line ("… Tactile Asymmetric"
* + "Attention", or a centred two-line paper title). Either the first line
* fills most of the width, or it is printed at title size — a centred short
* title line satisfies only the latter. Both lines must share the size, sit on
* consecutive baselines and carry no closing punctuation, which two unrelated
* headings never do.
*/
function joinWrapped(previous, next, pageWidth, bodySize) {
	const gap = previous.y - next.y;
	if (previous.page !== next.page) return null;
	if (leadingMarker(next) !== null || looksLikeUnnumberedAppendixHeading(next.text)) return null;
	if (previous.column !== "full" && next.column !== "full" && previous.column !== next.column) return null;
	if (Math.abs(previous.size - next.size) > .3) return null;
	if (gap <= 0 || gap > next.size * 2.2) return null;
	if (endsLikeSentence(previous.text)) return null;
	if (wordCount(previous.text) >= MAX_HEADING_WORDS) return null;
	const fillsWidth = previous.x1 - previous.x0 >= pageWidth * WRAP_WIDTH_SHARE;
	const titleSized = bodySize > 0 && previous.size >= bodySize * LARGE_HEADING_RATIO;
	if (!fillsWidth && !titleSized) return null;
	const text = `${previous.text} ${next.text}`.replace(/\s+/g, " ").trim();
	if (text.length > MAX_HEADING_CHARS) return null;
	return {
		...previous,
		text,
		x1: Math.max(previous.x1, next.x1)
	};
}
/**
* A bibliography entry that the heuristics mistook for a lettered subsection:
* "Y. Tactile-VLA: Unlocking Vision-Language-Action", "O. Pfannenstiehl, et al.
* A systematic study …". Such a row carries author-list punctuation, a year or
* "et al.", which a real heading never does.
*/
function looksLikeBibliographyLine(line) {
	const text = line.text;
	if (/\bet al\b/i.test(text)) return true;
	if (/\(?(?:19|20)\d{2}\)?/.test(text)) return true;
	if (/^[A-Z]\.\s+(?:[A-Z]\.|[A-Z][a-z]+\s*[,;])/u.test(text)) return true;
	return /^[A-Z]\.\s+\p{Lu}[\p{L}'’-]+\s*,\s*\p{Lu}/u.test(text);
}
/**
* An appendix heading that follows the bibliography ("A Additional
* Implementation Details", "A. Appendix"). These restart at A and are short
* title-like phrases, while a bibliography entry with the same marker shape is
* long, punctuated prose.
*/
function isAppendixHeading(entry) {
	const text = entry.line.text;
	if (!/^(?:[A-Z]\.?|[1-9]\d?\.?)\s+\p{Lu}/u.test(text)) return false;
	if (wordCount(text) > 8) return false;
	return !hasSentenceBreak(text) && !endsLikeSentence(text);
}
/**
* Give every unnumbered heading a level from the document's own size tiers.
*
* The tiers are built from **all** headings, numbered ones included, because
* that is what makes the result consistent: if chapters are set at 12pt and
* "References" is also 12pt, they are the same tier and References must be a
* chapter too; an 11pt "Experimental Setup" under a 12pt "5 Experiments" is one
* tier down, so it becomes a subsection. Paper-title-sized runs (the largest
* tier, well above body size) are excluded so they cannot push chapters down a
* level. Numbered headings keep the depth their own numbering states.
*/
function assignTierLevels(entries, bodySize) {
	const allSizes = [...new Set(entries.map((entry) => entry.line.size))].sort((left, right) => right - left);
	const titleFloor = bodySize > 0 ? bodySize * TITLE_SIZE_RATIO : Number.POSITIVE_INFINITY;
	const chapterSizes = allSizes.filter((size) => size < titleFloor);
	const tiers = [];
	for (const size of chapterSizes) {
		const last = tiers[tiers.length - 1];
		if (last === void 0 || size < last * .98) tiers.push(size);
	}
	for (const entry of entries) {
		if (entry.level !== UNNUMBERED) continue;
		const tier = tiers.findIndex((size) => entry.line.size >= size * .98);
		entry.level = Math.min((tier < 0 ? 0 : tier) + 1, 3);
	}
}
/** Extract flat heading rows in reading order, with levels inferred. */
function extractOutline(pages) {
	const body = bodyStyle(pages);
	if (body.size <= 0) return [];
	const tolerance = Math.min(4, Math.max(2, body.size * .4));
	const pagesInOrder = [];
	for (const [index, page] of pages.entries()) {
		const lines = [];
		for (const cluster of clusterLines(page.items, tolerance)) {
			const whole = toLine(cluster.items, index + 1, cluster.y);
			if (whole !== null && looksLikeLabelRow(whole)) continue;
			const runs = splitAtColumns(cluster.items, page.width);
			for (const [position, run] of runs.entries()) {
				const line = toLine(run, index + 1, cluster.y);
				if (line === null || looksLikeLabelRow(line)) continue;
				lines.push(runs.length === 1 ? line : {
					...line,
					column: position === 0 ? "left" : "right"
				});
			}
		}
		pagesInOrder.push({
			width: page.width,
			lines: orderPage(lines, page.width)
		});
	}
	const seenOn = /* @__PURE__ */ new Map();
	for (const page of pagesInOrder) for (const line of page.lines) {
		const key = line.text.toLowerCase();
		const pagesOf = seenOn.get(key) ?? /* @__PURE__ */ new Set();
		pagesOf.add(line.page);
		seenOn.set(key, pagesOf);
	}
	const headed = [];
	for (const page of pagesInOrder) {
		let kept = 0;
		for (const line of page.lines) {
			if (kept >= MAX_ROWS_PER_PAGE) break;
			const pagesOf = seenOn.get(line.text.toLowerCase());
			if (pagesOf !== void 0 && pagesOf.size >= RUNNING_HEADER_PAGES) continue;
			const level = headingLevel$1(line, leadingMarker(line), body);
			if (level === null) continue;
			headed.push({
				page: line.page,
				line,
				level,
				width: page.width
			});
			kept += 1;
		}
	}
	const merged = [];
	for (const entry of headed) {
		const previous = merged[merged.length - 1];
		if (previous !== void 0 && previous.page === entry.page) {
			const joined = joinWrapped(previous.line, entry.line, entry.width, body.size);
			if (joined !== null) {
				merged[merged.length - 1] = {
					page: previous.page,
					line: joined,
					level: Math.min(previous.level, entry.level)
				};
				continue;
			}
		}
		merged.push({
			page: entry.page,
			line: entry.line,
			level: entry.level
		});
	}
	const referencesAt = merged.findIndex((entry) => /^references?$|^bibliography$|^参考文献$/i.test(entry.line.text.trim()));
	const structureRows = merged.filter((entry, index) => {
		if (referencesAt < 0 || index <= referencesAt) return !looksLikeBibliographyLine(entry.line);
		return isAppendixHeading(entry);
	});
	assignTierLevels(merged, body.size);
	const rows = [];
	const seen = /* @__PURE__ */ new Set();
	const perPage = /* @__PURE__ */ new Map();
	for (const entry of structureRows) {
		const key = `${entry.page}:${entry.line.text}`;
		if (seen.has(key)) continue;
		const count = perPage.get(entry.page) ?? 0;
		if (count >= MAX_ROWS_PER_PAGE) continue;
		seen.add(key);
		perPage.set(entry.page, count + 1);
		rows.push({
			page: entry.page,
			title: entry.line.text,
			level: entry.level
		});
	}
	return rows;
}
//#endregion
//#region src/host/text.ts
/**
* Full-text extraction for the reader's AI sidebar. The browser renders the
* current page with pdf.js but must not be responsible for pulling whole
* documents / page ranges into memory to feed the model — the host does that
* with the same pdf.js library (legacy node build), gated exactly like the
* other /dsh-reader routes. `getTextContent` extracts the embedded text layer
* and does not depend on standard-font data, so most PDFs work out of the box.
* @module dsh-reader/host/text
*/
const fail$3 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$3 = (value) => ({
	ok: true,
	value
});
/** Join pdf.js text items into readable plain text (EOL → newline). */
function joinTextItems$2(items) {
	let out = "";
	for (const item of items) {
		out += item.str;
		out += item.hasEOL === true ? "\n" : " ";
	}
	return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
/** Lazily resolve the pdf.js legacy node build (bundled absent, resolved at runtime). */
let pdfModulePromise = null;
function loadPdfJs() {
	if (pdfModulePromise === null) pdfModulePromise = import(pathToFileURL(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs")).href);
	return pdfModulePromise;
}
/**
* Workspace-gated full-text extraction for one library PDF.
*/
var TextService = class {
	library;
	constructor(library) {
		this.library = library;
	}
	/** Extract a 1-based inclusive page range (from ≤ to). */
	async extract(cwd, pdf, from, to) {
		const read = await this.library.readFile(cwd, pdf);
		if (!read.ok) return fail$3(read.error.code, read.error.message);
		if (from < 1 || to < from) return fail$3("internal", "invalid page range");
		let doc;
		try {
			doc = await (await loadPdfJs()).getDocument({
				data: read.value.data,
				cMapPacked: true
			}).promise;
		} catch (error) {
			return fail$3("internal", "pdf text extraction failed");
		}
		try {
			const last = Math.min(to, doc.numPages);
			const blocks = [];
			for (let page = from; page <= last; page += 1) try {
				const items = (await (await doc.getPage(page)).getTextContent()).items;
				blocks.push(`--- Page ${page} ---\n${joinTextItems$2(items)}`);
			} catch {
				blocks.push(`--- Page ${page} ---`);
			}
			return ok$3({
				totalPages: doc.numPages,
				text: blocks.join("\n\n")
			});
		} finally {
			doc.destroy().catch(() => {});
		}
	}
};
/** Extract a 1-based inclusive page range (from ≤ to). **/
//#endregion
//#region src/host/outline.ts
const fail$2 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$2 = (value) => ({
	ok: true,
	value
});
/** Font ids in pdf.js look like "g_d3_f5"; the face is the trailing part. */
function faceKey(font) {
	return font.replace(/^g_d\d+_/, "");
}
/** Convert one pdf.js text item into the neutral shape the heuristics consume. */
function toOutlineItem(item) {
	const transform = item.transform ?? [];
	const scale = Math.abs(transform[3] ?? 0);
	const size = Math.round((scale > 0 ? scale : item.height ?? 0) * 4) / 4;
	return {
		str: item.str ?? "",
		x: transform[4] ?? 0,
		y: transform[5] ?? 0,
		width: item.width ?? 0,
		size,
		font: faceKey(item.fontName ?? "")
	};
}
/**
* Outline service: workspace-gated auto-outline extraction.
*/
var OutlineService = class {
	library;
	constructor(library) {
		this.library = library;
	}
	/** Heuristically extract section headings for one library PDF. */
	async auto(cwd, pdf) {
		const read = await this.library.readFile(cwd, pdf);
		if (!read.ok) return fail$2(read.error.code, read.error.message);
		let doc;
		try {
			doc = await (await loadPdfJs()).getDocument({
				data: read.value.data,
				cMapPacked: true
			}).promise;
		} catch {
			return fail$2("internal", "pdf outline extraction failed");
		}
		try {
			const pages = [];
			for (let page = 1; page <= doc.numPages; page += 1) try {
				const pageProxy = await doc.getPage(page);
				const viewport = pageProxy.getViewport({ scale: 1 });
				const items = (await pageProxy.getTextContent()).items.map(toOutlineItem);
				pages.push({
					width: viewport.width,
					height: viewport.height,
					items
				});
			} catch {
				pages.push({
					width: 0,
					height: 0,
					items: []
				});
			}
			return ok$2({ rows: extractOutline(pages) });
		} finally {
			doc.destroy().catch(() => {});
		}
	}
};
//#endregion
//#region src/host/progress.ts
/**
* Per-workspace reading progress store: every readable library file (pdf / md)
* keeps a status (unread / reading / finished), a star, and the last-read page
* for PDFs. Records live in `~/.dsh/storages/dsh-reader/progress-<hash>.json`
* (isolated per workspace, same scheme as the recommend recall), so opening a
* paper in a later session can jump straight back to where you left off.
* @module dsh-reader/host/progress
*/
/** Reading-progress service (workspace-gated, per-workspace persistence). */
var ProgressService = class {
	gate;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param storageDir - directory holding the per-root JSON files.
	*/
	constructor(gate, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.storageDir = storageDir;
	}
	progressPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `progress-${hash}.json`);
	}
	async load(canonicalCwd) {
		const parsed = await readJsonFile(this.progressPath(canonicalCwd));
		return { items: typeof parsed?.items === "object" && parsed.items !== null ? parsed.items : {} };
	}
	save(canonicalCwd, file) {
		return writeJsonFile(this.progressPath(canonicalCwd), file).catch(() => {});
	}
	/** Run one read-modify-write cycle serialised against this workspace's file. */
	update(canonicalCwd, mutate) {
		return serializeWrite(this.progressPath(canonicalCwd), async () => {
			const file = await this.load(canonicalCwd);
			const result = await mutate(file);
			await this.save(canonicalCwd, file);
			return result;
		});
	}
	/** Read all progress records of one workspace. */
	async list(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return {};
		return (await this.load(verdict.canonical)).items;
	}
	/**
	* Lazily reconcile one workspace's records against the library files: drop
	* entries whose file no longer exists, and migrate entries whose file moved
	* (a same-name file elsewhere wins by the most recent mtime). The caller
	* tells us which rel paths changed so the scan is cheap.
	*/
	async reconcile(canonicalCwd, touched) {
		const libDir = path.join(canonicalCwd, LIBRARY_DIR_NAME$1);
		const touchedBase = new Set(touched.map((rel) => rel.split("/").pop() ?? rel));
		await this.update(canonicalCwd, async (file) => {
			const targets = touched.length === 0 ? Object.keys(file.items) : Object.keys(file.items).filter((rel) => touchedBase.has(rel.split("/").pop() ?? rel));
			for (const rel of targets) {
				const absolute = path.resolve(libDir, rel);
				if (!absolute.startsWith(libDir)) continue;
				try {
					await promises.access(absolute);
					continue;
				} catch {}
				const name = rel.split("/").pop() ?? rel;
				let best = null;
				let bestMtime = 0;
				const visit = async (dir, prefix) => {
					let entries;
					try {
						entries = await promises.readdir(dir, { withFileTypes: true });
					} catch {
						return;
					}
					for (const entry of entries) {
						if (entry.name.startsWith(".trash")) continue;
						const childRel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
						if (entry.isDirectory()) await visit(path.join(dir, entry.name), childRel);
						else if (entry.name === name) try {
							const stat = await promises.stat(path.join(dir, entry.name));
							if (stat.mtimeMs > bestMtime) {
								best = childRel;
								bestMtime = stat.mtimeMs;
							}
						} catch {}
					}
				};
				await visit(libDir, "");
				if (best !== null) file.items[best] = {
					...file.items[rel],
					rel: best
				};
				delete file.items[rel];
			}
		});
	}
	/**
	* Observer half for library mutations: `FileOpsService` reports every moved /
	* deleted path, and the progress store migrates or drops the matching
	* records so the store never keeps ghosts.
	*/
	observer() {
		return { changed: async (cwd, touched) => {
			const verdict = await this.gate(cwd);
			if (!verdict.ok || touched.length === 0) return;
			await this.reconcile(verdict.canonical, touched);
		} };
	}
	/** Merge one patch into a record (status / star / page) and persist it. */
	async upsert(cwd, rel, patch) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || rel === "") return null;
		return this.update(verdict.canonical, (file) => {
			const previous = file.items[rel];
			const next = {
				rel,
				status: patch.status ?? previous?.status ?? "todo",
				starred: patch.starred ?? previous?.starred ?? false,
				page: typeof patch.page === "number" && Number.isFinite(patch.page) && patch.page >= 0 ? Math.floor(patch.page) : previous?.page ?? 0,
				backlog: patch.backlog ?? previous?.backlog ?? false,
				updatedAt: Date.now()
			};
			file.items[rel] = next;
			return next;
		});
	}
};
//#endregion
//#region src/core/readtime.ts
/** Local calendar date key 'YYYY-MM-DD' for a timestamp. */
function dayKey(ms) {
	const date = new Date(ms);
	const pad = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/**
* Add `ms` of reading to one file's bucket. Pure: returns the merged record
* (and a boolean whether it actually changed).
*/
function mergeReadtime(records, rel, date, ms, nowMs) {
	const days = { ...records[rel]?.days ?? {} };
	days[date] = (days[date] ?? 0) + ms;
	return {
		rel,
		days,
		updatedAt: nowMs
	};
}
//#endregion
//#region src/host/readtime.ts
/**
* Reading-time service: appends active-reading milliseconds (per calendar day)
* to a per-workspace store (`~/.dsh/storages/dsh-reader/readtime-<hash>.json`),
* same scheme as progress. The client decides WHAT counts (see
* core/readtime.ts / the client tracker); this service only persists and
* lists the day buckets.
* @module dsh-reader/host/readtime
*/
/**
* Workspace-gated reading-time store.
*/
var ReadtimeService = class {
	gate;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param storageDir - directory holding the per-root JSON files.
	*/
	constructor(gate, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.storageDir = storageDir;
	}
	readtimePath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `readtime-${hash}.json`);
	}
	async load(canonicalCwd) {
		const parsed = await readJsonFile(this.readtimePath(canonicalCwd));
		return { records: typeof parsed?.records === "object" && parsed.records !== null ? parsed.records : {} };
	}
	save(canonicalCwd, file) {
		return writeJsonFile(this.readtimePath(canonicalCwd), file).catch(() => {});
	}
	/** Run one read-modify-write cycle serialised against this workspace's file. */
	update(canonicalCwd, mutate) {
		return serializeWrite(this.readtimePath(canonicalCwd), async () => {
			const file = await this.load(canonicalCwd);
			const result = await mutate(file);
			await this.save(canonicalCwd, file);
			return result;
		});
	}
	/** Read all readtime records of one workspace. */
	async list(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return {};
		return (await this.load(verdict.canonical)).records;
	}
	/**
	* Observer half for library mutations: when a file is moved the time spent
	* reading it follows to the new path (the record is about the document, not
	* its old location); when it is deleted the record is dropped so the stats
	* never count ghosts.
	*/
	observer() {
		return { changed: async (cwd, touched) => {
			const verdict = await this.gate(cwd);
			if (!verdict.ok || touched.length === 0) return;
			await this.reconcile(verdict.canonical, touched);
		} };
	}
	/**
	* Reconcile records against the library after a mutation: the touched rel
	* path is gone by definition (moved or deleted), so its record either
	* migrates to a same-name file found in the library or is dropped.
	*/
	async reconcile(canonicalCwd, touched) {
		const libDir = path.join(canonicalCwd, LIBRARY_DIR_NAME$1);
		await this.update(canonicalCwd, async (file) => {
			for (const rel of Object.keys(file.records)) {
				const name = rel.split("/").pop() ?? rel;
				if (!touched.some((target) => (target.split("/").pop() ?? target) === name)) continue;
				const absolute = path.resolve(libDir, rel);
				try {
					await promises.access(absolute);
					continue;
				} catch {}
				let best = null;
				let bestMtime = 0;
				const visit = async (dir, prefix) => {
					let entries;
					try {
						entries = await promises.readdir(dir, { withFileTypes: true });
					} catch {
						return;
					}
					for (const entry of entries) {
						if (entry.name.startsWith(".trash")) continue;
						const childRel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
						if (entry.isDirectory()) await visit(path.join(dir, entry.name), childRel);
						else if (entry.name === name) try {
							const stat = await promises.stat(path.join(dir, entry.name));
							if (stat.mtimeMs > bestMtime) {
								best = childRel;
								bestMtime = stat.mtimeMs;
							}
						} catch {}
					}
				};
				await visit(libDir, "");
				if (best !== null && best !== rel) {
					const previous = file.records[rel];
					file.records[best] = {
						...previous,
						rel: best
					};
				}
				delete file.records[rel];
			}
		});
	}
	/** Append active-reading ms to one file's calendar-day bucket. */
	async add(cwd, rel, date, ms) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || rel === "") return null;
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
		if (!Number.isFinite(ms) || ms < 0) return null;
		return this.update(verdict.canonical, (file) => {
			const record = mergeReadtime(file.records, rel, date, Math.round(ms), Date.now());
			file.records[rel] = record;
			return record;
		});
	}
};
//#endregion
//#region src/core/research-map.ts
/** The six seed anchors (user-adjustable later from the panel). */
const SEED_ANCHORS = [
	{
		id: "a1",
		label: "触觉/力觉表征学习"
	},
	{
		id: "a2",
		label: "触觉世界模型与预测"
	},
	{
		id: "a3",
		label: "动作生成与 VLA 时序对齐"
	},
	{
		id: "a4",
		label: "接触丰富操作与数据"
	},
	{
		id: "a5",
		label: "触觉传感器与采集"
	},
	{
		id: "a6",
		label: "跨模态融合"
	}
];
/** Create an empty map pre-seeded with the fixed anchors. */
function emptyResearchMap() {
	return {
		version: 1,
		anchors: SEED_ANCHORS.map((a) => ({ ...a })),
		questions: [],
		papers: {}
	};
}
const QUESTION_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** Mint a short unique question id not already used in the map. */
function mintQuestionId(map) {
	let id = "";
	do {
		id = "q-";
		for (let i = 0; i < 6; i += 1) id += QUESTION_ID_ALPHABET[Math.floor(Math.random() * 36)];
	} while (map.questions.some((q) => q.id === id));
	return id;
}
/** Validate a question sentence: must imply an action, not be a bare noun. */
/**
* Does this read as an actionable research question rather than a bare domain
* name?
*
* The whole point of the question layer is that each entry implies a next action
* ("该读什么 / 该补什么"), so "灵巧操作" must be refused while "GelSight 的标定误差
* 有多大" must pass. Two independent accept paths, because a single hard-coded
* vocabulary is brittle in both directions:
*
* 1. **Interrogative or relational structure** — a question word (如何 / 能否 /
*    多少 / 多大 / 哪些 …), a comparison ("A 与 B 的关系"), or a causal/qualifying
*    frame (差距来源 / 如何对齐 / 是否替代).
* 2. **Predicate-bearing clause** — long enough AND contains a verb-ish marker,
*    so a descriptive phrase like "触觉数据稀缺下的自监督方案" still counts even
*    without a question word.
*
* Refusing a legitimate question is worse than accepting a sloppy one: the UI
* tells the user why, and they can rephrase — but a silently rejected good idea
* just disappears.
*/
function isActionableQuestion(text) {
	const trimmed = text.trim();
	if (trimmed.length < 6) return false;
	if (/[如可怎什为何谁哪]|多少|多大|多长|多久|几种|是否|能否|会不会|要不要|有没有|值不值|的关系|之[间外内]|相比|对比/.test(trimmed)) return true;
	const predicate = /[与和或及]|之下|上|里|中|时|后|前|使得|导致|影响|决定|约束|限制|优化|提升|降低|增强|构建|训练|标注|采集|评估|测量|计算|预测|生成|控制|迁移|对齐|融合|拆分|对比|替代|缺乏|稀缺|不足|误差|差距|来源|方案|框架|流程|指标|基线|数据|表征|模型|方法/.test(trimmed);
	return trimmed.length >= 10 && predicate;
}
/**
* Add (or find by exact text) a question under an anchor. Idempotent by text:
* re-adding the same sentence returns the existing question.
*/
function addQuestion(map, anchor, text, day, nowMs) {
	const trimmed = text.trim();
	if (!isActionableQuestion(trimmed)) return null;
	if (!map.anchors.some((a) => a.id === anchor)) return null;
	const existing = map.questions.find((q) => q.text === trimmed);
	if (existing !== void 0) return existing;
	const question = {
		id: mintQuestionId(map),
		anchor,
		text: trimmed,
		createdAt: day
	};
	map.questions.push(question);
	return question;
}
/** Link one paper to one question; re-linking updates the stance. */
function tagPaper(map, rel, questionId, stance, source, nowMs) {
	if (rel === "") return null;
	if (!map.questions.some((q) => q.id === questionId)) return null;
	const existing = map.papers[rel];
	const tags = existing !== void 0 ? [...existing.tags] : [];
	const index = tags.findIndex((tag) => tag.q === questionId);
	if (index >= 0) tags[index] = {
		q: questionId,
		stance
	};
	else tags.push({
		q: questionId,
		stance
	});
	const record = {
		rel,
		tags,
		taggedBy: existing?.taggedBy === "manual" ? "manual" : source,
		taggedAt: nowMs
	};
	map.papers[rel] = record;
	return record;
}
const DAY_MS = 864e5;
/**
* Is this rel a live library document?
*
* `.trash/` entries keep their readtime history (deliberately — restoring a file
* should restore its hours), but they must never appear in the research map: a
* deleted paper is not something you are still working on, and offering it to the
* AI tagger would burn quota on a file the user threw away.
*/
function isLiveDocument(rel) {
	return rel !== "" && !rel.startsWith(".trash/") && rel !== ".trash";
}
/** The rels the research map should consider: live docs with reading time. */
function readDocumentRels(records) {
	return Object.keys(records).filter((rel) => {
		if (!isLiveDocument(rel)) return false;
		const record = records[rel];
		return record !== void 0 && Object.values(record.days).some((ms) => ms > 0);
	});
}
/**
* Aggregate every question over the readtime records. A paper linked to
* several questions contributes its full time to each (the questions are not
* zero-sum: one paper can serve several arguments).
*/
function aggregateQuestions(map, records, nowMs) {
	const todayKey = dayKey(nowMs);
	const out = [];
	for (const question of map.questions) {
		let totalMs = 0;
		let paperCount = 0;
		let supportsCount = 0;
		let lastActiveDay = "";
		for (const [rel, paper] of Object.entries(map.papers)) {
			const link = paper.tags.find((tag) => tag.q === question.id);
			if (link === void 0) continue;
			if (!isLiveDocument(rel)) continue;
			paperCount += 1;
			if (link.stance === "supports") supportsCount += 1;
			const record = records[rel];
			if (record === void 0) continue;
			for (const [day, ms] of Object.entries(record.days)) {
				totalMs += ms;
				if (day > lastActiveDay) lastActiveDay = day;
			}
		}
		const idleDays = lastActiveDay === "" ? Infinity : Math.floor((new Date(todayKey).getTime() - new Date(lastActiveDay).getTime()) / DAY_MS);
		out.push({
			questionId: question.id,
			anchorId: question.anchor,
			text: question.text,
			totalMs,
			paperCount,
			supportsCount,
			lastActiveDay,
			idleDays
		});
	}
	return out.sort((a, b) => b.totalMs - a.totalMs);
}
/**
* Month-over-month attention shift per anchor: last `days` vs the `days`
* before that. The answer to "最近冷落了哪个方向".
*/
function migrationTable(map, records, nowMs, days = 30) {
	const todayKey = dayKey(nowMs);
	const fromRecent = dayKey(nowMs - days * DAY_MS);
	const fromPrevious = dayKey(nowMs - 2 * days * DAY_MS);
	const anchorOf = /* @__PURE__ */ new Map();
	for (const question of map.questions) anchorOf.set(question.id, question.anchor);
	const anchorsOfRel = /* @__PURE__ */ new Map();
	for (const [rel, paper] of Object.entries(map.papers)) {
		const set = /* @__PURE__ */ new Set();
		for (const tag of paper.tags) {
			const anchor = anchorOf.get(tag.q);
			if (anchor !== void 0) set.add(anchor);
		}
		if (set.size > 0 && isLiveDocument(rel)) anchorsOfRel.set(rel, set);
	}
	const recent = /* @__PURE__ */ new Map();
	const previous = /* @__PURE__ */ new Map();
	for (const [rel, anchors] of anchorsOfRel) {
		const record = records[rel];
		if (record === void 0) continue;
		for (const [day, ms] of Object.entries(record.days)) {
			let target = null;
			if (day >= fromRecent && day <= todayKey) target = recent;
			else if (day >= fromPrevious && day < fromRecent) target = previous;
			if (target === null) continue;
			for (const anchorId of anchors) target.set(anchorId, (target.get(anchorId) ?? 0) + ms);
		}
	}
	return map.anchors.map((anchor) => {
		const recentMs = recent.get(anchor.id) ?? 0;
		const previousMs = previous.get(anchor.id) ?? 0;
		return {
			anchor,
			recentMs,
			previousMs,
			deltaMs: recentMs - previousMs
		};
	}).sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs));
}
/** Parse a persisted map file; returns null when the shape is unrecoverable. */
function parseResearchMapFile(raw) {
	if (typeof raw !== "object" || raw === null) return null;
	const candidate = raw;
	if (!Array.isArray(candidate.anchors) || !Array.isArray(candidate.questions)) return null;
	if (typeof candidate.papers !== "object" || candidate.papers === null) return null;
	const map = {
		version: 1,
		anchors: [],
		questions: [],
		papers: {}
	};
	for (const anchor of candidate.anchors) {
		if (typeof anchor !== "object" || anchor === null) continue;
		const a = anchor;
		if (typeof a.id === "string" && a.id !== "" && typeof a.label === "string" && a.label !== "") map.anchors.push({
			id: a.id,
			label: a.label
		});
	}
	const anchorIds = new Set(map.anchors.map((a) => a.id));
	for (const question of candidate.questions) {
		if (typeof question !== "object" || question === null) continue;
		const legacy = question;
		const q = question;
		if (typeof q.id !== "string" || q.id === "") continue;
		if (typeof q.anchor !== "string" || !anchorIds.has(q.anchor)) continue;
		if (typeof q.text !== "string" || q.text.trim() === "") continue;
		const createdAt = typeof q.createdAt === "string" && q.createdAt !== "" ? q.createdAt : typeof legacy.firstSeen === "string" ? legacy.firstSeen : "";
		map.questions.push({
			id: q.id,
			anchor: q.anchor,
			text: q.text,
			createdAt
		});
	}
	const questionIds = new Set(map.questions.map((q) => q.id));
	for (const [rel, paper] of Object.entries(candidate.papers)) {
		if (typeof paper !== "object" || paper === null) continue;
		const p = paper;
		if (!Array.isArray(p.tags)) continue;
		const tags = [];
		for (const tag of p.tags) {
			if (typeof tag !== "object" || tag === null) continue;
			const t = tag;
			if (typeof t.q !== "string" || !questionIds.has(t.q)) continue;
			const stance = t.stance === "supports" || t.stance === "borrows" || t.stance === "background" || t.stance === "challenges" ? t.stance : "background";
			tags.push({
				q: t.q,
				stance
			});
		}
		if (tags.length === 0) continue;
		map.papers[rel] = {
			rel,
			tags,
			taggedBy: p.taggedBy === "manual" ? "manual" : "auto",
			taggedAt: typeof p.taggedAt === "number" ? p.taggedAt : 0
		};
	}
	return map;
}
//#endregion
//#region src/core/research-tagging.ts
/** Stances the model is allowed to assign on its own. */
const AUTO_STANCES = ["borrows", "background"];
/** Create a running job. */
function createTaggingJob(id, cwd, total, nowMs) {
	return {
		id,
		cwd,
		status: "running",
		done: 0,
		total,
		tagged: 0,
		skipped: 0,
		events: [],
		seq: 0,
		startedAt: nowMs,
		finishedAt: null,
		error: null
	};
}
/** Append one event, trimming old progress frames but never terminal ones. */
function appendTaggingEvent(job, event) {
	job.seq += 1;
	const stamped = {
		...event,
		seq: job.seq
	};
	job.events.push(stamped);
	const progressCount = job.events.filter((e) => e.kind === "progress").length;
	if (progressCount > 200) {
		const excess = progressCount - 200;
		let dropped = 0;
		job.events = job.events.filter((e) => {
			if (e.kind === "progress" && dropped < excess) {
				dropped += 1;
				return false;
			}
			return true;
		});
	}
	return stamped;
}
/** Move a job to its terminal state and stamp the summary counters. */
function settleTaggingJob(job, status, nowMs, message) {
	if (job.status !== "running") return;
	job.status = status;
	job.finishedAt = nowMs;
	if (status === "done") appendTaggingEvent(job, {
		kind: "done",
		tagged: job.tagged,
		skipped: job.skipped
	});
	else if (status === "stopped") appendTaggingEvent(job, {
		kind: "stopped",
		tagged: job.tagged
	});
	else {
		const text = message ?? "tagging failed";
		job.error = text;
		appendTaggingEvent(job, {
			kind: "error",
			message: text
		});
	}
}
/**
* Snapshot for storage: a `running` job from a previous process is a lie (dsh
* web restart kills the loop), so it is downgraded rather than replayed forever.
*/
function taggingJobForStorage(job) {
	if (job.status !== "running") return job;
	return {
		...job,
		status: "stopped",
		finishedAt: job.finishedAt ?? Date.now()
	};
}
/** Parse the model's JSON answer into verdicts, anchored to `targets`. */
function parseTaggingResult(raw, targets, questions) {
	const allowed = new Set(questions.map((q) => q.id));
	const byName = new Map(targets.map((target, index) => [index, target]));
	const json = sliceJsonArray(raw);
	if (json === null) return [];
	let parsed;
	try {
		parsed = JSON.parse(json);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out = [];
	for (const item of parsed) {
		if (typeof item !== "object" || item === null) continue;
		const record = item;
		const index = typeof record.i === "number" ? record.i : typeof record.index === "number" ? record.index : null;
		if (index === null) continue;
		const target = byName.get(index);
		if (target === void 0) continue;
		const idsRaw = record.q ?? record.questions ?? record.questionIds;
		const ids = Array.isArray(idsRaw) ? idsRaw.filter((id) => typeof id === "string" && allowed.has(id)) : typeof idsRaw === "string" && allowed.has(idsRaw) ? [idsRaw] : [];
		if (ids.length === 0) continue;
		const stanceRaw = typeof record.stance === "string" ? record.stance : "";
		const stance = AUTO_STANCES.includes(stanceRaw) ? stanceRaw : "background";
		out.push({
			rel: target.rel,
			questionIds: [...new Set(ids)],
			stance
		});
	}
	return out;
}
/** Pull the first JSON array out of a model reply that may be fenced/prosaic. */
function sliceJsonArray(raw) {
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	const body = fenced !== null ? fenced[1] : raw;
	const start = body.indexOf("[");
	if (start < 0) return null;
	let depth = 0;
	for (let i = start; i < body.length; i += 1) {
		const ch = body[i];
		if (ch === "[") depth += 1;
		else if (ch === "]") {
			depth -= 1;
			if (depth === 0) return body.slice(start, i + 1);
		}
	}
	return null;
}
/** Build the prompt: existing questions only, index-anchored answers. */
function buildTaggingPrompt(targets, map) {
	const anchors = new Map(map.anchors.map((a) => [a.id, a.label]));
	const questionLines = map.questions.map((q) => `- id=${q.id} | 锚层=${anchors.get(q.anchor) ?? q.anchor} | 问题=${q.text}`).join("\n");
	const paperLines = targets.map((t, i) => `[${i}] 标题：${t.title}\n摘要：${t.abstract.slice(0, 1200)}`).join("\n\n");
	return {
		system: [
			"你是研究文献标注助手，把论文挂到用户已有的「研究问题」上。",
			"规则：",
			"1. 只能从给定的问题清单里选 id，禁止发明新问题；一个都不合适就返回空数组 q:[]。",
			"2. 每篇最多挂 2 个问题，只挂真正相关的问题，宁可少挂。",
			`3. stance 只能是 ${AUTO_STANCES.join(" / ")}：borrows=借用了它的方法或结论；background=提供了背景知识。`,
			"4. 只输出 JSON 数组，不要解释。格式：[{\"i\":0,\"q\":[\"q-xxxx\"],\"stance\":\"background\"}]"
		].join("\n"),
		user: `研究问题清单：\n${questionLines}\n\n待标注论文：\n\n${paperLines}`
	};
}
/** Durations are rendered as whole minutes; big numbers as hours+minutes. */
function humanMinutes(ms) {
	const total = Math.round(ms / 6e4);
	if (total < 60) return `${total} 分钟`;
	const hours = Math.floor(total / 60);
	const rest = total % 60;
	return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分`;
}
/** ISO-ish week label for the Monday starting `dayKey`. */
function weekLabel(day) {
	return day;
}
/**
* Render one week's research-map digest as markdown.
*
* Content rules (each answers a question a bare time total cannot):
* - **where the time went** — top questions this week, with share and week-over-week delta
* - **what emerged** — questions whose createdAt falls inside the week
* - **what went cold** — questions past `QUESTION_IDLE_DAYS` that used to be active
* - **anchor drift** — the 30d-vs-prior-30d shift, which is the "did I move" signal
*/
function weeklyReport(map, records, nowMs, days = 7) {
	const fromKey = dayKey(nowMs - days * 864e5);
	const todayKey = dayKey(nowMs);
	const prevFromKey = dayKey(nowMs - 2 * days * 864e5);
	new Map(map.questions.map((q) => [q.id, q.anchor]));
	const anchorLabel = new Map(map.anchors.map((a) => [a.id, a.label]));
	const thisWeek = /* @__PURE__ */ new Map();
	const prevWeek = /* @__PURE__ */ new Map();
	let weekMs = 0;
	let weekPaperSet = /* @__PURE__ */ new Set();
	for (const [rel, paper] of Object.entries(map.papers)) {
		if (!isLiveDocument(rel)) continue;
		const record = records[rel];
		if (record === void 0) continue;
		for (const [day, ms] of Object.entries(record.days)) {
			const isThis = day >= fromKey && day <= todayKey;
			if (!isThis && !(day >= prevFromKey && day < fromKey)) continue;
			if (isThis) {
				weekMs += ms;
				weekPaperSet.add(rel);
			}
			for (const tag of paper.tags) {
				const bucket = isThis ? thisWeek : prevWeek;
				bucket.set(tag.q, (bucket.get(tag.q) ?? 0) + ms);
			}
		}
	}
	const aggregates = new Map(aggregateQuestions(map, records, nowMs).map((row) => [row.questionId, row]));
	const ranked = [...thisWeek.entries()].map(([qid, ms]) => ({
		question: map.questions.find((q) => q.id === qid),
		ms
	})).filter((row) => row.question !== void 0).sort((a, b) => b.ms - a.ms);
	const lines = [];
	lines.push(`# 研究地图周报 ${weekLabel(fromKey)} ~ ${weekLabel(todayKey)}`);
	lines.push("");
	if (weekMs === 0) lines.push("本周没有打标论文的阅读记录。");
	else {
		lines.push(`本周投入 **${humanMinutes(weekMs)}**，涉及 ${weekPaperSet.size} 篇有打标的论文。`);
		lines.push("");
		lines.push("## 时间去向");
		if (Object.entries(map.papers).some(([rel, paper]) => {
			if (paper.tags.length <= 1) return false;
			const record = records[rel];
			if (record === void 0) return false;
			return Object.entries(record.days).some(([day, ms]) => ms > 0 && day >= fromKey && day <= todayKey);
		})) lines.push("> 占比以本周总阅读时间为分母；一篇论文挂多个问题时会在多行重复计入，合计可能超过 100%。");
		lines.push("");
		for (const row of ranked.slice(0, 6)) {
			const share = Math.round(row.ms / weekMs * 100);
			const prev = prevWeek.get(row.question.id) ?? 0;
			const delta = row.ms - prev;
			const deltaText = prev === 0 && delta > 0 ? "新增投入" : delta === 0 ? "持平" : `${delta > 0 ? "+" : "−"}${humanMinutes(Math.abs(delta))}`;
			lines.push(`- **${row.question.text}**（${anchorLabel.get(row.question.anchor) ?? row.question.anchor}） ${humanMinutes(row.ms)}，占 ${share}%，环比${deltaText}`);
		}
	}
	const emerged = map.questions.filter((q) => q.createdAt >= fromKey && q.createdAt <= todayKey);
	if (emerged.length > 0) {
		lines.push("");
		lines.push("## 本周新增的问题");
		for (const q of emerged) lines.push(`- ${q.text}（${anchorLabel.get(q.anchor) ?? q.anchor}）`);
	}
	const cooling = [...aggregates.values()].filter((row) => row.paperCount > 0 && row.idleDays >= 21 && row.totalMs > 0).sort((a, b) => b.totalMs - a.totalMs);
	if (cooling.length > 0) {
		lines.push("");
		lines.push("## 冷却中的问题");
		for (const row of cooling.slice(0, 5)) lines.push(`- ${row.text}：累计 ${humanMinutes(row.totalMs)}，已 ${row.idleDays} 天未读`);
	}
	const migration = migrationTable(map, records, nowMs, 30).filter((row) => row.recentMs !== 0 || row.previousMs !== 0);
	if (migration.length > 0) {
		lines.push("");
		lines.push("## 锚层迁徙（近 30 天 vs 前 30 天）");
		for (const row of migration) {
			const arrow = row.deltaMs > 0 ? "↑" : row.deltaMs < 0 ? "↓" : "＝";
			lines.push(`- ${row.anchor.label}：${humanMinutes(row.previousMs)} → ${humanMinutes(row.recentMs)} ${arrow}`);
		}
	}
	const untagged = readDocumentRels(records).filter((rel) => map.papers[rel] === void 0);
	if (untagged.length > 0) {
		lines.push("");
		lines.push(`> 还有 ${untagged.length} 篇有阅读时间的论文没打标，追溯会漏掉这部分。`);
	}
	lines.push("");
	return lines.join("\n");
}
//#endregion
//#region src/host/research-map.ts
/**
* Research-map service: persists the rel→question mapping (three-level
* 领域追溯 layer) to a per-workspace store
* (`~/.dsh/storages/dsh-reader/research-map-<hash>.json`), same scheme as
* readtime / progress. The file holds ONLY the mapping; reading time stays in
* the readtime store and the two are joined at query time, so retagging never
* rewrites historical durations.
* @module dsh-reader/host/research-map
*/
/** Where weekly reports land inside the library. */
const RESEARCH_REPORT_DIR = "研究地图";
/**
* Workspace-gated research-map store.
*/
var ResearchMapService = class {
	gate;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param storageDir - directory holding the per-root JSON files.
	*/
	constructor(gate, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.storageDir = storageDir;
	}
	mapPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `research-map-${hash}.json`);
	}
	/** Load one workspace's map; missing/corrupt files seed with anchors. */
	async load(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return emptyResearchMap();
		return this.loadCanonical(verdict.canonical);
	}
	async loadCanonical(canonicalCwd) {
		try {
			const raw = await promises.readFile(this.mapPath(canonicalCwd), "utf8");
			const parsed = parseResearchMapFile(JSON.parse(raw));
			if (parsed !== null) return parsed;
		} catch {}
		return emptyResearchMap();
	}
	/** Persist one workspace's map (best-effort: tracking never breaks reading). */
	async save(cwd, map) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return;
		await this.saveCanonical(verdict.canonical, map);
	}
	async saveCanonical(canonicalCwd, map) {
		const target = this.mapPath(canonicalCwd);
		try {
			await promises.mkdir(path.dirname(target), { recursive: true });
			await promises.writeFile(target, JSON.stringify(map), "utf8");
		} catch {}
	}
	/**
	* Add (or find by exact text) a question under an anchor and persist.
	* Returns the updated map plus the question, or null on gate rejection /
	* unknown anchor / non-actionable text.
	*/
	async addQuestion(cwd, anchor, text, day) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return null;
		const map = await this.loadCanonical(verdict.canonical);
		const question = addQuestion(map, anchor, text, day, Date.now());
		if (question === null) return null;
		await this.saveCanonical(verdict.canonical, map);
		return {
			map,
			question
		};
	}
	/**
	* Link one paper to one question. Returns the updated map, or null when the
	* question does not exist / the rel is empty / the gate rejects the cwd.
	*/
	async tag(cwd, rel, questionId, stance, source) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok || rel === "") return null;
		const map = await this.loadCanonical(verdict.canonical);
		if (tagPaper(map, rel, questionId, stance, source, Date.now()) === null) return null;
		await this.saveCanonical(verdict.canonical, map);
		return map;
	}
	/** Replace the whole map (panel edits: question text, merges, anchors). */
	async replace(cwd, raw) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return null;
		const parsed = parseResearchMapFile(raw);
		if (parsed === null) return null;
		await this.saveCanonical(verdict.canonical, parsed);
		return parsed;
	}
	/**
	* Render the weekly report and write it to `library/研究地图/周报-<day>.md`.
	*
	* Writing into the library (rather than returning the string) is the point:
	* the report has to be readable/greppable later, and the library is already
	* version-controlled by the user.
	*/
	async writeWeeklyReport(cwd, readtime, days = 7) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return {
			ok: false,
			message: "path is not inside a registered workspace"
		};
		const map = await this.loadCanonical(verdict.canonical);
		const records = await readtime.list(cwd);
		const now = Date.now();
		const markdown = weeklyReport(map, records, now, days);
		const dir = path.join(verdict.canonical, LIBRARY_DIR_NAME, RESEARCH_REPORT_DIR);
		const target = path.join(dir, `周报-${dayKey(now)}.md`);
		try {
			await promises.mkdir(dir, { recursive: true });
			const tmp = `${target}.tmp-${Date.now()}`;
			await promises.writeFile(tmp, markdown, "utf8");
			await promises.rename(tmp, target);
		} catch (error) {
			return {
				ok: false,
				message: error instanceof Error ? error.message : "report write failed"
			};
		}
		return {
			ok: true,
			file: `${LIBRARY_DIR_NAME}/${RESEARCH_REPORT_DIR}/周报-${dayKey(now)}.md`
		};
	}
};
/**
* Tagging-run registry.
*/
var ResearchTaggingService = class {
	deps;
	storageDir;
	jobs = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Map();
	controllers = /* @__PURE__ */ new Map();
	/** Serialises map writes: concurrent workers share one map object, so two
	*  overlapping writes would duplicate I/O without adding information. */
	writeChain = Promise.resolve();
	seq = 0;
	/**
	* @param deps - model, library, readtime and map collaborators.
	* @param storageDir - where the job log is persisted.
	*/
	constructor(deps, storageDir = defaultReaderStorageDir()) {
		this.deps = deps;
		this.storageDir = storageDir;
	}
	jobsPath() {
		return path.join(this.storageDir, "research-tagging-jobs.json");
	}
	async loadStored() {
		try {
			const raw = await promises.readFile(this.jobsPath(), "utf8");
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed.jobs)) return;
			for (const job of parsed.jobs) {
				if (typeof job.id !== "string") continue;
				this.jobs.set(job.id, taggingJobForStorage(job));
			}
		} catch {}
	}
	async saveStored() {
		try {
			await promises.mkdir(this.storageDir, { recursive: true });
			const jobs = [...this.jobs.values()].slice(-20).map(taggingJobForStorage);
			await promises.writeFile(this.jobsPath(), JSON.stringify({ jobs }), "utf8");
		} catch {}
	}
	/** List this workspace's tagging jobs (most recent last). */
	async list(cwd) {
		if (this.jobs.size === 0) await this.loadStored();
		return [...this.jobs.values()].filter((job) => job.cwd === cwd);
	}
	/**
	* Subscribe to a job: replay every recorded event, then stream live ones.
	* @returns an unsubscribe callback.
	*/
	subscribe(jobId, fromSeq, listener) {
		const job = this.jobs.get(jobId);
		if (job !== void 0) {
			for (const event of job.events) if (event.seq > fromSeq) listener(event);
		}
		let set = this.listeners.get(jobId);
		if (set === void 0) {
			set = /* @__PURE__ */ new Set();
			this.listeners.set(jobId, set);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(jobId);
			if (current !== void 0) current.delete(listener);
		};
	}
	emit(job, event) {
		const stamped = appendTaggingEvent(job, event);
		const set = this.listeners.get(job.id);
		if (set === void 0) return;
		for (const listener of set) try {
			listener(stamped);
		} catch {}
	}
	/** Stop one running job (the only path that aborts). */
	stop(cwd, jobId) {
		const job = this.jobs.get(jobId);
		if (job === void 0 || job.cwd !== cwd || job.status !== "running") return false;
		this.controllers.get(jobId)?.abort();
		return true;
	}
	/**
	* Start a tagging run over every read-but-untagged paper.
	*
	* Returns the job id immediately; the work continues in the background. Model
	* provider/model come from the client so the user picks what spends their
	* quota (same contract as the recommend panel).
	*/
	async start(cwd, provider, model) {
		if (this.jobs.size === 0) await this.loadStored();
		this.seq += 1;
		const id = `tag-${Date.now().toString(36)}-${this.seq}`;
		const map = await this.deps.researchMap.load(cwd);
		const targets = readDocumentRels(await this.deps.readtime.list(cwd)).filter((rel) => map.papers[rel] === void 0);
		const job = createTaggingJob(id, cwd, targets.length, Date.now());
		this.jobs.set(id, job);
		const controller = new AbortController();
		this.controllers.set(id, controller);
		this.run(job, map, targets, provider, model, controller.signal);
		return job;
	}
	/** The background loop (never awaited by the route). */
	async run(job, map, targets, provider, model, signal) {
		try {
			if (targets.length === 0) {
				settleTaggingJob(job, "done", Date.now());
				await this.saveStored();
				return;
			}
			if (map.questions.length === 0) {
				settleTaggingJob(job, "failed", Date.now(), "no research question to tag against — create one first");
				await this.saveStored();
				return;
			}
			let working = map;
			const batches = [];
			for (let offset = 0; offset < targets.length; offset += 6) batches.push(targets.slice(offset, offset + 6));
			let cursor = 0;
			const worker = async () => {
				while (true) {
					if (signal.aborted) return;
					const index = cursor;
					cursor += 1;
					if (index >= batches.length) return;
					const batch = batches[index];
					const prepared = [];
					for (const rel of batch) {
						const target = await this.describe(job.cwd, rel);
						if (target !== null) prepared.push(target);
					}
					if (prepared.length === 0) {
						job.done += batch.length;
						job.skipped += batch.length;
						this.emit(job, {
							kind: "progress",
							done: job.done,
							total: job.total,
							rel: batch[batch.length - 1] ?? "",
							verdict: null
						});
						continue;
					}
					const prompt = buildTaggingPrompt(prepared, working);
					let raw = "";
					try {
						raw = await this.deps.llm.completeText({
							provider,
							model,
							system: prompt.system,
							user: prompt.user,
							maxTokens: 300 + prepared.length * 120,
							signal
						});
					} catch {
						if (signal.aborted) return;
						job.skipped += prepared.length;
						job.done += prepared.length;
						this.emit(job, {
							kind: "progress",
							done: job.done,
							total: job.total,
							rel: prepared[0].rel,
							verdict: null
						});
						continue;
					}
					const verdicts = parseTaggingResult(raw, prepared, working.questions);
					const byRel = new Map(verdicts.map((v) => [v.rel, v]));
					for (const target of prepared) {
						const verdict = byRel.get(target.rel);
						job.done += 1;
						if (verdict === void 0) {
							job.skipped += 1;
							this.emit(job, {
								kind: "progress",
								done: job.done,
								total: job.total,
								rel: target.rel,
								verdict: null
							});
							continue;
						}
						for (const questionId of verdict.questionIds) tagPaper(working, target.rel, questionId, verdict.stance, "auto", Date.now());
						job.tagged += 1;
						this.emit(job, {
							kind: "progress",
							done: job.done,
							total: job.total,
							rel: target.rel,
							verdict
						});
					}
					this.writeChain = this.writeChain.then(() => this.deps.researchMap.save(job.cwd, working));
					await this.writeChain;
				}
			};
			const workers = [];
			for (let i = 0; i < Math.min(2, batches.length); i += 1) workers.push(worker());
			await Promise.all(workers);
			if (signal.aborted) {
				settleTaggingJob(job, "stopped", Date.now());
				await this.saveStored();
				return;
			}
			settleTaggingJob(job, "done", Date.now());
			await this.saveStored();
		} catch (error) {
			settleTaggingJob(job, "failed", Date.now(), error instanceof Error ? error.message : String(error));
			await this.saveStored();
		} finally {
			this.controllers.delete(job.id);
		}
	}
	/** Read a paper's title and head-of-document text (best effort). */
	async describe(cwd, rel) {
		const name = (rel.split("/").pop() ?? rel).replace(/\.pdf$/i, "");
		try {
			const extracted = await this.deps.text.extract(cwd, rel, 1, 2);
			if (!extracted.ok) return {
				rel,
				title: name,
				abstract: ""
			};
			const text = extracted.value.text;
			if (text.trim() === "") return null;
			return {
				rel,
				title: name,
				abstract: text
			};
		} catch {
			return null;
		}
	}
};
//#endregion
//#region src/core/research-suggest.ts
/** An empty memory. */
function emptySuggestionMemory() {
	return {
		asked: {},
		rejected: {},
		rejectStreak: 0
	};
}
/**
* Should the automatic trigger ask about this paper right now?
*
* Deliberately narrow: only a paper the reader has not tagged, that is still
* live (not trashed), that we have not already asked about twice, and only while
* the user has not rejected three in a row.
*/
function shouldSuggest(rel, map, memory) {
	if (rel === "" || !isLiveDocument(rel)) return false;
	if (map.papers[rel] !== void 0) return false;
	if (memory.rejected[rel] === true) return false;
	if (memory.rejectStreak >= 3) return false;
	return (memory.asked[rel] ?? 0) < 2;
}
/** Record that we asked about one paper (returns the new memory). */
function recordAsk(memory, rel) {
	const asked = { ...memory.asked };
	asked[rel] = (asked[rel] ?? 0) + 1;
	return {
		...memory,
		asked
	};
}
/** Record a rejection: this paper is done, and the streak grows. */
function recordRejection(memory, rel) {
	const rejected = { ...memory.rejected };
	rejected[rel] = true;
	return {
		...memory,
		rejected,
		rejectStreak: memory.rejectStreak + 1
	};
}
/** Record an acceptance: resets the streak (the feature is proving useful). */
function recordAcceptance(memory, rel) {
	const asked = { ...memory.asked };
	delete asked[rel];
	const rejected = { ...memory.rejected };
	delete rejected[rel];
	return {
		asked,
		rejected,
		rejectStreak: 0
	};
}
/**
* Crude English stemmer for matching only.
*
* Abstracts are written in inflected forms — "sensors", "embodiments",
* "transfers", "learning" — while the term pairs are stored in their base form.
* Without folding, a question about 跨传感器迁移 misses a paper that says
* "across different tactile sensors and embodiments" entirely, which reads as the
* feature being broken.
*
* Deliberately conservative: strips only the plural/participle endings that
* matter here and leaves short words alone ("analysis" must not become "analysi").
*/
function stemEnglish(token) {
	const word = token.toLowerCase();
	if (word.length <= 4) return word;
	if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.endsWith("sses")) return word.slice(0, -2);
	if (word.endsWith("ses") || word.endsWith("xes") || word.endsWith("zes")) return word.slice(0, -2);
	if (word.endsWith("ing") && word.length > 6) return word.slice(0, -3);
	if (word.endsWith("ed") && word.length > 5) return word.slice(0, -2);
	if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) return word.slice(0, -1);
	return word;
}
/**
* Cross-language term pairs: the reader writes questions in Chinese, while the
* papers (and their abstracts) are in English.
*
* This is the single most important detail in this module. Pure lexical overlap
* across languages is **zero** — "力触高频信号如何对齐到动作生成节奏" and its own
* abstract share no token, so a naive scorer ranks everything at 0 and the feature
* looks broken. These pairs are what let a Chinese question find its English
* paper. They are deliberately domain-scoped (the reader's field), not a general
* translation dictionary: a general one would be wrong more often than right and
* would drown the signal.
*/
const TERM_PAIRS = [
	["触觉", [
		"tactile",
		"touch",
		"haptic"
	]],
	["视觉", ["vision", "visual"]],
	["语言", ["language", "linguistic"]],
	["表征", [
		"representation",
		"embedding",
		"feature"
	]],
	["力触", ["force", "tactile force"]],
	["高频", ["high-frequency", "high frequency"]],
	["信号", ["signal"]],
	["动作", ["action", "motion"]],
	["生成", [
		"generation",
		"generative",
		"generate"
	]],
	["节奏", [
		"cadence",
		"rhythm",
		"temporal"
	]],
	["对齐", [
		"align",
		"alignment",
		"synchron"
	]],
	["时序", [
		"temporal",
		"timing",
		"sequence"
	]],
	["世界模型", ["world model", "world-model"]],
	["预训练", [
		"pretrain",
		"pre-train",
		"pretraining"
	]],
	["交互", ["interaction", "interactive"]],
	["替代", [
		"replace",
		"substitute",
		"instead of"
	]],
	["迁移", [
		"transfer",
		"adaptation",
		"generaliz"
	]],
	["传感器", ["sensor", "transducer"]],
	["本体", [
		"embodiment",
		"propriocept",
		"morpholog"
	]],
	["数据", ["data", "dataset"]],
	["稀缺", [
		"scarce",
		"scarcity",
		"limited",
		"insufficient"
	]],
	["自监督", ["self-supervised", "self supervised"]],
	["增广", ["augmentation", "augment"]],
	["融合", [
		"fusion",
		"fuse",
		"multimodal"
	]],
	["多模态", ["multimodal", "multi-modal"]],
	["操作", ["manipulation", "manipulate"]],
	["灵巧", ["dexterous", "dexterity"]],
	["接触", ["contact"]],
	["抓取", ["grasp", "grasping"]],
	["仿真", [
		"simulation",
		"simulator",
		"sim-to-real"
	]],
	["迁移到真机", ["sim-to-real", "reality gap"]],
	["基准", ["benchmark", "evaluation"]],
	["标定", ["calibration", "calibrate"]],
	["误差", [
		"error",
		"accuracy",
		"precision"
	]],
	["策略", ["policy", "policies"]],
	["强化学习", ["reinforcement learning", "rl"]],
	["扩散", ["diffusion"]],
	["流", ["flow"]],
	["变分", ["variational", "vae"]],
	["预测", [
		"predict",
		"prediction",
		"forecast"
	]]
];
/**
* Expand one Chinese question into the English terms it would appear as in an
* abstract. Longest terms are matched first so 世界模型 is not shredded into
* 世界 + 模型 before it can map to "world model".
*/
function crossLanguageTerms(text) {
	const out = [];
	const remaining = text;
	const ordered = [...TERM_PAIRS].sort((a, b) => b[0].length - a[0].length);
	let cursor = 0;
	while (cursor < remaining.length) {
		let hit = null;
		for (const pair of ordered) if (remaining.startsWith(pair[0], cursor)) {
			hit = pair;
			break;
		}
		if (hit !== null) {
			out.push(...hit[1]);
			cursor += hit[0].length;
		} else cursor += 1;
	}
	return out;
}
/** Tokens that carry no topical signal in either language. */
const STOP_WORDS = /* @__PURE__ */ new Set([
	"the",
	"a",
	"an",
	"of",
	"for",
	"and",
	"or",
	"in",
	"on",
	"to",
	"with",
	"by",
	"from",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"this",
	"that",
	"these",
	"those",
	"we",
	"our",
	"it",
	"its",
	"as",
	"at",
	"via",
	"using",
	"based",
	"towards",
	"toward",
	"new",
	"的",
	"了",
	"和",
	"与",
	"在",
	"是",
	"为",
	"把",
	"对",
	"从",
	"到",
	"及",
	"或",
	"而",
	"如何",
	"什么",
	"怎么",
	"哪些",
	"哪个",
	"能否",
	"是否",
	"可以",
	"怎样",
	"为什么"
]);
/**
* Tokenise text for overlap scoring.
*
* CJK has no word boundaries, so runs of Han characters are split into
* **bigrams** — the standard trick that keeps "力触" and "触觉" distinguishable
* without a segmenter. Latin text is lowercased and split on non-letters.
*/
function tokenize(text) {
	const out = [];
	const lower = text.toLowerCase();
	for (const match of lower.matchAll(/[a-z][a-z0-9+#]{1,}/g)) if (!STOP_WORDS.has(match[0])) out.push(match[0]);
	for (const match of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
		const run = match[0];
		if (run.length === 1) {
			out.push(run);
			continue;
		}
		for (let i = 0; i < run.length - 1; i += 1) {
			const bigram = run.slice(i, i + 2);
			if (!STOP_WORDS.has(bigram)) out.push(bigram);
		}
	}
	return out;
}
/**
* Score every question against one paper's text.
*
* Two complementary signals, because neither works alone:
*
* - **Cross-language terms** (`crossLanguageTerms`): the question is Chinese and
*   the abstract is English, so this is the only way the two can meet at all.
*   A question whose domain terms appear in the abstract gets a large boost.
* - **Lexical overlap** (`tokenize`): catches same-language matches, e.g. when
*   the reader writes the question with an English acronym (VLA, GelSight) or the
*   paper's title is echoed in the question.
*
* Coverage-weighted rather than raw counting: what matters is **how much of the
* question's own vocabulary the paper speaks**, not how many tokens happen to
* collide.
*/
function scoreQuestions(questions, paperText, limit = 3, paperTitle = "") {
	const paperTokens = new Set(tokenize(paperText).map(stemEnglish));
	if (paperTokens.size === 0) return [];
	const titleTokens = new Set(tokenize(paperTitle).map(stemEnglish));
	paperText.toLowerCase();
	const scored = [];
	const termFrequency = /* @__PURE__ */ new Map();
	const questionTerms = questions.map((question) => [...new Set(crossLanguageTerms(question.text))]);
	for (const terms of questionTerms) for (const term of terms) termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);
	Math.max(1, questions.length);
	for (let index = 0; index < questions.length; index += 1) {
		const question = questions[index];
		const matchedTerms = questionTerms[index].filter((term) => {
			return term.trim().split(/[\s-]+/).filter((word) => word !== "").every((word) => paperTokens.has(stemEnglish(word)));
		});
		const questionTokens = [...new Set(tokenize(question.text))];
		const matchedTokens = questionTokens.filter((token) => paperTokens.has(token));
		if (matchedTerms.length === 0 && matchedTokens.length === 0) continue;
		let matchedWeight = 0;
		for (const term of matchedTerms) {
			const idf = 1 / (termFrequency.get(term) ?? 1);
			const words = term.trim().split(/[\s-]+/).filter((word) => word !== "");
			const inTitle = words.length > 0 && words.every((word) => titleTokens.has(stemEnglish(word)));
			matchedWeight += idf * (inTitle ? 2 : 1);
		}
		const termScore = 1 - Math.exp(-matchedWeight / 2);
		const tokenScore = questionTokens.length === 0 ? 0 : matchedTokens.length / questionTokens.length;
		const score = Math.min(1, termScore * .9 + tokenScore * .1);
		scored.push({
			questionId: question.id,
			text: question.text,
			anchorId: question.anchor,
			score: Math.round(score * 100) / 100,
			matched: [.../* @__PURE__ */ new Set([...matchedTerms, ...matchedTokens])].slice(0, 6)
		});
	}
	return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
function needsModelHelp(scored) {
	if (scored.length === 0) return true;
	if (scored[0].score < .12) return true;
	if (scored.length > 1 && scored[0].score - scored[1].score < .08) return true;
	return false;
}
/** Papers that have reading time but no tag — the suggestion worklist. */
function untaggedReadPapers(map, records) {
	return Object.keys(records).filter((rel) => {
		if (map.papers[rel] !== void 0) return false;
		if (!isLiveDocument(rel)) return false;
		const record = records[rel];
		return record !== void 0 && Object.values(record.days).some((ms) => ms > 0);
	});
}
/** Parse persisted memory; anything unreadable resets to empty rather than throwing. */
function parseSuggestionMemory(raw) {
	if (typeof raw !== "object" || raw === null) return emptySuggestionMemory();
	const record = raw;
	const asked = {};
	if (typeof record.asked === "object" && record.asked !== null) {
		for (const [rel, count] of Object.entries(record.asked)) if (typeof count === "number" && Number.isFinite(count) && count > 0) asked[rel] = count;
	}
	const rejected = {};
	if (typeof record.rejected === "object" && record.rejected !== null) for (const rel of Object.keys(record.rejected)) rejected[rel] = true;
	return {
		asked,
		rejected,
		rejectStreak: typeof record.rejectStreak === "number" && Number.isFinite(record.rejectStreak) ? Math.max(0, Math.floor(record.rejectStreak)) : 0
	};
}
//#endregion
//#region src/host/research-suggest.ts
/**
* Suggestion service (host): given a paper the reader just finished, propose which
* research questions it answers.
*
* Two paths, cheapest first:
*
* 1. **Lexical** (`scoreQuestions`) — zero model quota, instant. Works because the
*    questions are dense in the same domain terms the abstracts use, bridged by
*    the cross-language term table.
* 2. **Model** — only when the lexical result is genuinely undecided
*    (`needsModelHelp`), and only over ONE paper, so it stays cheap. It reuses the
*    AI tagger's assumptions: pick among existing questions only, never claim
*    "supports".
*
* Nothing here writes the map. Accepting a suggestion is a separate, explicit
* client action — the map is the reader's research judgement and must not be
* edited behind their back.
* @module dsh-reader/host/research-suggest
*/
/**
* Suggestion service: memory persistence + the two scoring paths.
*/
var ResearchSuggestService = class {
	deps;
	storageDir;
	/**
	* @param deps - model, text, readtime and map collaborators.
	* @param storageDir - where the interruption memory lives.
	*/
	constructor(deps, storageDir = defaultReaderStorageDir()) {
		this.deps = deps;
		this.storageDir = storageDir;
	}
	memoryPath(cwd) {
		const hash = Buffer.from(cwd).toString("base64url").slice(0, 12);
		return path.join(this.storageDir, `suggest-memory-${hash}.json`);
	}
	/** Load one workspace's interruption memory. */
	async memory(cwd) {
		try {
			const raw = await promises.readFile(this.memoryPath(cwd), "utf8");
			return parseSuggestionMemory(JSON.parse(raw));
		} catch {
			return emptySuggestionMemory();
		}
	}
	async saveMemory(cwd, memory) {
		try {
			await promises.mkdir(this.storageDir, { recursive: true });
			await promises.writeFile(this.memoryPath(cwd), JSON.stringify(memory), "utf8");
		} catch {}
	}
	/**
	* Should the automatic trigger ask about this paper, and if so what?
	*
	* Returns null when it must stay quiet (already tagged, already asked twice,
	* rejected, or the user has been dismissing suggestions in a row).
	*/
	async suggestFor(cwd, rel, options = {}) {
		const map = await this.deps.researchMap.load(cwd);
		const memory = await this.memory(cwd);
		if (options.attempt !== false && !shouldSuggest(rel, map, memory)) return null;
		if (options.attempt === false && map.papers[rel] !== void 0) return null;
		const suggestion = await this.compute(cwd, rel, map, options);
		if (suggestion === null) return null;
		if (options.attempt !== false) await this.saveMemory(cwd, recordAsk(memory, rel));
		return suggestion;
	}
	/** Batch suggestions for the worklist (map panel / reader toolbar). */
	async suggestMany(cwd, rels, options = {}) {
		const map = await this.deps.researchMap.load(cwd);
		const out = [];
		for (const rel of rels) {
			if (map.papers[rel] !== void 0) continue;
			const suggestion = await this.compute(cwd, rel, map, options);
			if (suggestion !== null) out.push(suggestion);
		}
		return out;
	}
	/** The worklist: read-but-untagged papers worth asking about. */
	async worklist(cwd) {
		const candidates = untaggedReadPapers(await this.deps.researchMap.load(cwd), await this.deps.readtime.list(cwd));
		const live = [];
		for (const rel of candidates) if (await this.readHead(cwd, rel) !== null) live.push(rel);
		return live;
	}
	/** Record the reader's verdict on a suggestion (memory + streak bookkeeping). */
	async record(cwd, rel, accepted) {
		const memory = await this.memory(cwd);
		const next = accepted ? recordAcceptance(memory, rel) : recordRejection(memory, rel);
		await this.saveMemory(cwd, next);
		return next;
	}
	/** Score one paper: lexical first, model only when genuinely undecided. */
	async compute(cwd, rel, map, options) {
		if (map.questions.length === 0) return null;
		const text = await this.readHead(cwd, rel);
		if (text === null) return null;
		const title = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")[0] ?? baseName(rel);
		const lexical = scoreQuestions(map.questions, text, 3, title);
		if (!needsModelHelp(lexical) || options.provider === void 0 || options.model === void 0) return lexical.length === 0 ? null : {
			rel,
			suggestions: lexical,
			via: "lexical"
		};
		try {
			const prompt = buildTaggingPrompt([{
				rel,
				title: baseName(rel),
				abstract: text
			}], map);
			const picked = parseTaggingResult(await this.deps.llm.completeText({
				provider: options.provider,
				model: options.model,
				system: prompt.system,
				user: prompt.user,
				maxTokens: 220,
				...options.signal !== void 0 ? { signal: options.signal } : {}
			}), [{
				rel,
				title: baseName(rel),
				abstract: text
			}], map.questions)[0]?.questionIds ?? [];
			if (picked.length === 0) return lexical.length === 0 ? null : {
				rel,
				suggestions: lexical,
				via: "lexical"
			};
			return {
				rel,
				suggestions: picked.map((id) => map.questions.find((question) => question.id === id)).filter((question) => question !== void 0).map((question) => ({
					questionId: question.id,
					text: question.text,
					anchorId: question.anchor,
					score: lexical.find((l) => l.questionId === question.id)?.score ?? .5,
					matched: lexical.find((l) => l.questionId === question.id)?.matched ?? []
				})),
				via: "model"
			};
		} catch {
			return lexical.length === 0 ? null : {
				rel,
				suggestions: lexical,
				via: "lexical"
			};
		}
	}
	/** Read the head of a paper (title + abstract live on page 1-2). */
	async readHead(cwd, rel) {
		try {
			const extracted = await this.deps.text.extract(cwd, rel, 1, 2);
			if (!extracted.ok) return null;
			const text = extracted.value.text.trim();
			return text === "" ? null : text;
		} catch {
			return null;
		}
	}
};
/** Filename without directories or extension. */
function baseName(rel) {
	return (rel.split("/").pop() ?? rel).replace(/\.pdf$/i, "");
}
/** A fresh job id (no crypto dependency; the host keys jobs per process). */
function newJobId(now, rand = Math.random) {
	return `rj${now.toString(36)}${Math.floor(rand() * 16777216).toString(36)}`;
}
/** Build one running job. */
function createRecommendJob(init, now) {
	return {
		id: init.id,
		kind: init.kind ?? "search",
		cwd: init.cwd,
		sessionId: init.sessionId,
		query: init.query,
		pickIds: [...init.pickIds ?? []],
		status: "running",
		startedAt: now,
		updatedAt: now,
		lastSeq: 0,
		progress: null,
		result: null,
		error: null,
		events: []
	};
}
/**
* Keep every terminal event plus the newest `JOB_PROGRESS_CAP` progress frames.
* A 500-candidate funnel emits hundreds of progress frames in a couple of
* minutes; without trimming, a parked job list would grow without bound and the
* replay on re-attach would re-render the whole (already-known) history.
*/
function trimProgress(events) {
	const progress = events.filter((event) => event.kind === "progress");
	if (progress.length <= 24) return events;
	const keep = new Set(progress.slice(-24).map((event) => event.seq));
	return events.filter((event) => event.kind !== "progress" || keep.has(event.seq));
}
/**
* Append one event, assigning the next sequence number. Pure: the caller swaps
* the returned job into its registry (a shared mutable log is exactly what makes
* “who saw which event” impossible to reason about once subscriptions overlap).
*/
function appendJobEvent(job, event, now) {
	const seq = job.lastSeq + 1;
	const entry = {
		seq,
		...event
	};
	return {
		...job,
		lastSeq: seq,
		updatedAt: now,
		events: trimProgress([...job.events, entry]),
		progress: event.kind === "progress" ? event.progress : job.progress
	};
}
/**
* Close one run. Returns the job plus the terminal event to broadcast, so the
* caller never has to re-derive “what do subscribers see” separately from “what
* is stored”.
*/
function settleJob(job, outcome, now) {
	const status = outcome.kind === "result" ? "done" : outcome.kind === "stopped" ? "stopped" : outcome.kind === "error" ? "error" : "done";
	return appendJobEvent({
		...job,
		status,
		result: outcome.kind === "result" ? outcome.result : job.result,
		error: outcome.kind === "error" ? outcome.message : null
	}, outcome, now);
}
/** Shrink one job to what the list route / the disk needs. */
function summarizeJob(job) {
	const itemIds = job.events.filter((event) => event.kind === "item").map((event) => event.item.id);
	const done = new Set(itemIds);
	return {
		id: job.id,
		kind: job.kind,
		cwd: job.cwd,
		sessionId: job.sessionId,
		query: job.query,
		status: job.status,
		startedAt: job.startedAt,
		updatedAt: job.updatedAt,
		progress: job.progress,
		error: job.error,
		hasResult: job.result !== null,
		itemIds,
		pendingIds: job.pickIds.filter((id) => !done.has(id)),
		lastSeq: job.lastSeq
	};
}
/**
* Storage form: drop the transient progress frames (keep the newest one, which
* makes a restored job list readable) and demote `running` to `stopped`.
*
* The demotion is the same rule the client applies to its parked sessions: a
* `dsh web` restart kills every in-flight run, so a job file that still claimed
* `running` would make the panel wait forever for events that can never come.
*/
function jobForStorage(job) {
	const last = job.events.filter((event) => event.kind === "progress").slice(-1);
	const terminal = job.events.filter((event) => event.kind !== "progress");
	const status = job.status === "running" ? "stopped" : job.status;
	return {
		...job,
		status,
		events: [...last, ...terminal]
	};
}
/** Serialize the parked jobs for `<storageDir>/recommend-jobs-<hash>.json`. */
function serializeJobs(jobs) {
	return JSON.stringify({ jobs: jobs.map(jobForStorage) });
}
/** Read back one stored job; null when the record is unusable. */
function parseStoredJob(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	if (typeof record.id !== "string" || record.id === "") return null;
	const status = record.status === "done" || record.status === "error" ? record.status : "stopped";
	const events = Array.isArray(record.events) ? record.events.map(parseStoredEvent).filter((event) => event !== null) : [];
	const progress = events.filter((event) => event.kind === "progress").at(-1);
	const result = events.filter((event) => event.kind === "result").at(-1);
	return {
		id: record.id,
		kind: record.kind === "download" ? "download" : "search",
		cwd: typeof record.cwd === "string" ? record.cwd : "",
		sessionId: typeof record.sessionId === "string" ? record.sessionId : "",
		query: typeof record.query === "string" ? record.query : "",
		pickIds: Array.isArray(record.pickIds) ? record.pickIds.filter((id) => typeof id === "string") : [],
		status,
		startedAt: typeof record.startedAt === "number" ? record.startedAt : 0,
		updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
		lastSeq: typeof record.lastSeq === "number" ? record.lastSeq : events.length,
		progress: progress === void 0 ? null : progress.progress,
		result: result === void 0 ? null : result.result,
		error: typeof record.error === "string" ? record.error : null,
		events
	};
}
/** Read back one stored event (unknown kinds are dropped, not guessed at). */
function parseStoredEvent(raw) {
	const record = typeof raw === "object" && raw !== null ? raw : {};
	const seq = typeof record.seq === "number" ? record.seq : 0;
	if (seq <= 0) return null;
	if (record.kind === "result" && typeof record.result === "object" && record.result !== null) return {
		seq,
		kind: "result",
		result: record.result
	};
	if (record.kind === "item" && typeof record.item === "object" && record.item !== null) return {
		seq,
		kind: "item",
		item: record.item
	};
	if (record.kind === "error") return {
		seq,
		kind: "error",
		message: typeof record.message === "string" ? record.message : ""
	};
	if (record.kind === "stopped") return {
		seq,
		kind: "stopped"
	};
	if (record.kind === "done") return {
		seq,
		kind: "done"
	};
	if (record.kind === "progress") {
		const progress = typeof record.progress === "object" && record.progress !== null ? record.progress : {};
		return {
			seq,
			kind: "progress",
			progress: {
				stage: typeof progress.stage === "string" ? progress.stage : "fetch",
				message: typeof progress.message === "string" ? progress.message : "",
				...typeof progress.round === "number" ? { round: progress.round } : {},
				...typeof progress.completed === "number" ? { completed: progress.completed } : {},
				...typeof progress.done === "number" ? { done: progress.done } : {},
				...typeof progress.total === "number" ? { total: progress.total } : {}
			}
		};
	}
	return null;
}
/** Parse the parked jobs file; anything unreadable degrades to an empty list. */
function parseJobsFile(raw) {
	if (raw === null || raw === "") return [];
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	const record = typeof parsed === "object" && parsed !== null ? parsed : {};
	if (!Array.isArray(record.jobs)) return [];
	return record.jobs.map(parseStoredJob).filter((job) => job !== null);
}
/**
* Enforce the job cap. Running jobs are never evicted (the user is watching
* them); among the rest the least recently touched go first.
*/
function capJobs(jobs, limit = 12) {
	if (jobs.length <= limit) return [...jobs];
	const running = jobs.filter((job) => job.status === "running");
	const parked = jobs.filter((job) => job.status !== "running").sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, limit - running.length));
	const keep = new Set([...running, ...parked].map((job) => job.id));
	return jobs.filter((job) => keep.has(job.id));
}
/**
* Run `task` over `items` with at most `limit` in flight (the same shape as the
* recommender's own pool helper, kept local because this module must not reach
* into that one's internals).
*/
async function mapPool(items, limit, task) {
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			await task(items[index]);
		}
	});
	await Promise.all(workers);
}
var RecommendJobService = class {
	recommend;
	storageDir;
	onSettled;
	hooks;
	jobs = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Map();
	aborts = /* @__PURE__ */ new Map();
	loaded = false;
	/** Serializes disk writes so two finishing jobs never interleave a save. */
	writeChain = Promise.resolve();
	constructor(recommend, storageDir, onSettled, hooks) {
		this.recommend = recommend;
		this.storageDir = storageDir;
		this.onSettled = onSettled;
		this.hooks = hooks;
	}
	/** Path of the mirror (test-injectable, like the other reader stores). */
	jobsPath() {
		return path.join(this.storageDir ?? defaultReaderStorageDir(), "recommend-jobs.json");
	}
	/** Read the mirror once per process (cheap; a missing file is normal). */
	async load() {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = await fs.readFile(this.jobsPath(), "utf8");
			for (const job of parseJobsFile(raw)) if (!this.jobs.has(job.id)) this.jobs.set(job.id, job);
		} catch {}
	}
	/** Mirror the parked jobs. Best-effort — a failure must never fail a run. */
	async persist() {
		const snapshot = serializeJobs(capJobs([...this.jobs.values()]));
		this.writeChain = this.writeChain.then(async () => {
			const file = this.jobsPath();
			try {
				await fs.mkdir(path.dirname(file), { recursive: true });
				await fs.writeFile(file, snapshot, "utf8");
			} catch {}
		});
		await this.writeChain;
	}
	/**
	* Launch one SEARCH in the background.
	*
	* Starting a second search for the same panel session stops the first: two
	* live searches for one session would silently double the model spend and race
	* to write their results into the same parked session.
	*/
	async startSearch(input) {
		await this.load();
		if (input.sessionId !== "") {
			for (const job of this.jobs.values()) if (job.cwd === input.cwd && job.sessionId === input.sessionId && job.status === "running") this.stop(job.id);
		}
		const now = Date.now();
		const job = createRecommendJob({
			id: newJobId(now),
			cwd: input.cwd,
			sessionId: input.sessionId,
			query: input.config.query
		}, now);
		this.jobs.set(job.id, job);
		const abort = new AbortController();
		this.aborts.set(job.id, abort);
		this.run(job, abort, input);
		this.evict();
		await this.persist();
		return {
			ok: true,
			job: summarizeJob(job)
		};
	}
	/**
	* Enforce the parked-job cap in memory as well as on disk. Without it a long
	* session of re-runs would keep every job (and its candidate list) alive in
	* the host process; running jobs are never evicted (someone is watching them).
	*/
	evict() {
		const kept = capJobs([...this.jobs.values()]);
		if (kept.length === this.jobs.size) return;
		const keep = new Set(kept.map((job) => job.id));
		for (const id of [...this.jobs.keys()]) if (!keep.has(id)) {
			this.jobs.delete(id);
			this.listeners.delete(id);
		}
	}
	/**
	* Launch one DOWNLOAD batch in the background.
	*
	* Deliberately a separate entry point from `startSearch`, with two differences
	* that matter:
	*
	* - a download batch never cancels an earlier one (the user may pick a second
	*   paper while the first is still coming down — that used to be impossible
	*   because the panel held a single `downloading` flag for the whole session);
	* - progress is reported PER PAPER (`item` events), so each card flips to
	*   “saved” as its own file lands instead of the whole list waiting for the
	*   slowest one.
	*/
	async startDownload(input) {
		await this.load();
		const now = Date.now();
		const job = createRecommendJob({
			id: newJobId(now),
			kind: "download",
			cwd: input.cwd,
			sessionId: input.sessionId,
			query: input.picks[0]?.title ?? "",
			pickIds: input.picks.map((pick) => pick.id)
		}, now);
		this.jobs.set(job.id, job);
		const abort = new AbortController();
		this.aborts.set(job.id, abort);
		this.runDownload(job, abort, input);
		this.evict();
		await this.persist();
		return {
			ok: true,
			job: summarizeJob(job)
		};
	}
	/** Drive one download batch to its terminal event (never throws). */
	async runDownload(job, abort, input) {
		const total = input.picks.length;
		let settled = 0;
		try {
			await mapPool([...input.picks], 2, async (pick) => {
				if (abort.signal.aborted) return;
				const landed = await this.recommend.downloadOne(job.cwd, pick, abort.signal).catch((error) => ({
					id: pick.id,
					downloadedPath: null,
					skippedReason: error instanceof Error ? error.message : String(error)
				}));
				const meta = {
					title: pick.title,
					source: pick.source
				};
				await this.applyLanded(job.cwd, landed, meta);
				const item = await this.applyAfter(job.cwd, landed, input.after, meta);
				settled += 1;
				if (abort.signal.aborted) return;
				this.emit(job.id, {
					kind: "item",
					item
				});
				this.emit(job.id, {
					kind: "progress",
					progress: {
						stage: "download",
						message: `已处理 ${settled}/${total} 篇`,
						done: settled,
						total
					}
				});
			});
			this.emit(job.id, abort.signal.aborted ? { kind: "stopped" } : { kind: "done" });
		} catch (error) {
			this.emit(job.id, abort.signal.aborted ? { kind: "stopped" } : {
				kind: "error",
				message: error instanceof Error ? error.message : String(error)
			});
		} finally {
			this.aborts.delete(job.id);
			this.listeners.delete(job.id);
			await this.persist();
		}
	}
	/**
	* Tell the observers that one paper landed, before anything moves it.
	*
	* Failures are swallowed for the same reason as `applyAfter`: the file is on
	* disk, and a bookkeeping hook is never worth reporting a failed download.
	*/
	async applyLanded(cwd, item, meta) {
		if (item.downloadedPath === null || this.hooks?.onLanded === void 0) return;
		try {
			await this.hooks.onLanded(cwd, item.downloadedPath, meta);
		} catch (error) {
			console.error("[dsh-reader] post-download landing hook failed", error);
		}
	}
	/**
	* Apply one batch's post-download conveniences to a paper that just landed.
	*
	* Returns the (possibly relocated) outcome. Every failure is swallowed on
	* purpose: the file IS on disk, so reporting it as a failed download would be
	* a lie, and “mark as to-read” is never worth that lie.
	*/
	async applyAfter(cwd, item, after, meta) {
		if (after === void 0 || item.downloadedPath === null) return item;
		if (after.promote !== true && after.backlog !== true) return item;
		if (this.hooks?.onSaved === void 0) return item;
		try {
			const moved = await this.hooks.onSaved(cwd, item.downloadedPath, after, meta);
			return moved === null ? item : {
				...item,
				downloadedPath: moved
			};
		} catch (error) {
			console.error("[dsh-reader] post-download step failed", error);
			return item;
		}
	}
	/** Drive one search run to its terminal event (never throws). */
	async run(job, abort, input) {
		try {
			const result = await this.recommend.recommend(input.cwd, input.config, {
				provider: input.provider,
				model: input.model,
				signal: abort.signal,
				...input.reasoningEffort !== void 0 && input.reasoningEffort !== "" ? { reasoningEffort: input.reasoningEffort } : {},
				onProgress: (frame) => {
					this.emit(job.id, {
						kind: "progress",
						progress: frame
					});
				}
			});
			this.emit(job.id, abort.signal.aborted ? { kind: "stopped" } : {
				kind: "result",
				result
			});
		} catch (error) {
			this.emit(job.id, abort.signal.aborted ? { kind: "stopped" } : {
				kind: "error",
				message: error instanceof Error ? error.message : String(error)
			});
		} finally {
			this.aborts.delete(job.id);
			this.listeners.delete(job.id);
			await this.persist();
		}
	}
	/** Append one event to a job, then hand it to every subscriber. */
	emit(jobId, event) {
		const job = this.jobs.get(jobId);
		if (job === void 0) return;
		const terminal = event.kind !== "progress" && event.kind !== "item";
		const next = terminal ? settleJob(job, event, Date.now()) : appendJobEvent(job, event, Date.now());
		this.jobs.set(jobId, next);
		const entry = next.events[next.events.length - 1];
		if (entry === void 0) return;
		for (const listener of [...this.listeners.get(jobId) ?? []]) try {
			listener(entry);
		} catch {}
		if (terminal) try {
			this.onSettled?.(next);
		} catch (error) {
			console.error("[dsh-reader] recommend-job settlement observer failed", error);
		}
	}
	/**
	* Replay a job's log from `fromSeq` and keep streaming it. Returns null when
	* the job is unknown, else an unsubscribe handle.
	*
	* Replay and registration happen in one synchronous block: the log is only
	* ever appended from the same event loop turn, so no event can slip between
	* "replayed everything older" and "now listening".
	*/
	subscribe(jobId, fromSeq, onEvent) {
		const job = this.jobs.get(jobId);
		if (job === void 0) return null;
		for (const event of job.events) if (event.seq > fromSeq) onEvent(event);
		if (job.status !== "running") return () => {};
		const set = this.listeners.get(jobId) ?? /* @__PURE__ */ new Set();
		set.add(onEvent);
		this.listeners.set(jobId, set);
		return () => {
			set.delete(onEvent);
			if (set.size === 0) this.listeners.delete(jobId);
		};
	}
	/** Ask a run to stop (its terminal `stopped` event is emitted by `run`). */
	stop(jobId) {
		const abort = this.aborts.get(jobId);
		if (abort === void 0) return false;
		abort.abort();
		return true;
	}
	/** The jobs of one workspace, newest first (all of them when cwd is omitted). */
	list(cwd) {
		return [...this.jobs.values()].filter((job) => cwd === void 0 || job.cwd === cwd).sort((a, b) => b.startedAt - a.startedAt).map(summarizeJob);
	}
	/** Snapshot of one job (the stream route uses it for its `from` default). */
	get(jobId) {
		return this.jobs.get(jobId) ?? null;
	}
};
//#endregion
//#region src/host/pdf-text-cache.ts
/**
* Disk cache for PDF text extraction.
*
* Why this exists: `ReferencesService.extract()` re-reads and re-parses a PDF
* from scratch on every call. The citation graph walks EVERY PDF in the
* library, so one panel open re-parsed the whole library — measured at 3.4–15.4
* seconds for 13 papers / 174 MB, on every open. The parse result only depends
* on the file bytes, so caching it keyed by (mtimeMs, size) turns the second and
* every later call into a file read.
*
* The key includes mtime and size, never the path alone: a re-downloaded or
* re-annotated PDF keeps its name but changes those, and a stale reference list
* would silently mislabel citations.
*
* Cache failures never affect extraction — every path here degrades to a miss.
* @module dsh-reader/host/pdf-text-cache
*/
/** Bump when the extraction output shape changes, so old entries stop matching. */
const CACHE_VERSION = 1;
/** Bounded so a large library cannot grow the cache without limit. */
const MAX_ENTRIES = 2e3;
/** Directory holding the cache files, under the DSH home. */
function cacheDir() {
	return path.join(os.homedir(), ".dsh", "storages", "dsh-reader", "pdf-text-cache");
}
/** One cache file per (workspace, pdf) pair; the fingerprint lives inside. */
function cachePath(cwd, pdf) {
	const hash = createHash("sha1").update(cwd).update("\0").update(pdf).digest("hex").slice(0, 24);
	return path.join(cacheDir(), `${hash}.json`);
}
/**
* Read a cached value when it still matches the PDF's current fingerprint.
* @param cwd - canonical workspace path.
* @param pdf - library-relative PDF path.
* @param mtimeMs - current mtime of the file on disk.
* @param size - current byte size of the file on disk.
* @returns the cached value, or undefined on any miss or mismatch.
*/
async function readPdfTextCache(cwd, pdf, mtimeMs, size) {
	try {
		const raw = await promises.readFile(cachePath(cwd, pdf), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed.version !== CACHE_VERSION) return void 0;
		if (parsed.mtimeMs !== mtimeMs || parsed.size !== size) return void 0;
		return parsed.value;
	} catch {
		return;
	}
}
/**
* Persist a value for the given fingerprint. Best-effort: write failures are
* swallowed so a read-only or full disk cannot break extraction.
* @param cwd - canonical workspace path.
* @param pdf - library-relative PDF path.
* @param mtimeMs - mtime the value was derived from.
* @param size - size the value was derived from.
* @param value - JSON-serializable extraction result.
*/
async function writePdfTextCache(cwd, pdf, mtimeMs, size, value) {
	try {
		await promises.mkdir(cacheDir(), { recursive: true });
		const envelope = {
			version: CACHE_VERSION,
			mtimeMs,
			size,
			value
		};
		const target = cachePath(cwd, pdf);
		const tmp = `${target}.${process.pid}.tmp`;
		await promises.writeFile(tmp, JSON.stringify(envelope), "utf8");
		await promises.rename(tmp, target);
	} catch {}
}
/**
* Drop cache entries beyond {@link MAX_ENTRIES}, oldest first.
*
* Called opportunistically after a write; the cap only matters for a library
* that has been re-downloaded thousands of times.
*/
async function trimPdfTextCache() {
	try {
		const dir = cacheDir();
		const files = (await promises.readdir(dir)).filter((name) => name.endsWith(".json"));
		if (files.length <= MAX_ENTRIES) return;
		const live = (await Promise.all(files.map(async (name) => {
			const abs = path.join(dir, name);
			try {
				return {
					abs,
					mtimeMs: (await promises.stat(abs)).mtimeMs
				};
			} catch {
				return null;
			}
		}))).filter((entry) => entry !== null);
		live.sort((a, b) => a.mtimeMs - b.mtimeMs);
		const excess = live.slice(0, live.length - MAX_ENTRIES);
		await Promise.all(excess.map((entry) => promises.unlink(entry.abs).catch(() => {})));
	} catch {}
}
//#endregion
//#region src/host/references.ts
/**
* References extraction service: pulls the tail of a library PDF's text layer
* (references live at the end), locates the References/Bibliography section,
* and parses numbered entries into best-effort fields (title / authors / year /
* venue). When no standard heading is found (scanned / oddly structured PDFs)
* it falls back to the first numbered-entry line as the slice point. Entries
* that carry an arXiv id can also be downloaded straight into library/tmp/.
*
* Parsing heuristics are pure (core/references.ts); this service only does
* the workspace-gated pdf.js extraction + the tmp download.
* @module dsh-reader/host/references
*/
const fail$1 = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok$1 = (value) => ({
	ok: true,
	value
});
/** Initial how-many tail pages we pull to look for the reference list. */
const TAIL_PAGES = 12;
/** When the scanned tail finds at least this many entries, the list probably
*  continues past our window — expand the scan further forward (a 453-entry
*  survey's list starts a third of the way into the PDF, far outside a fixed
*  12-page tail). */
const EXPAND_THRESHOLD = 30;
/** How many extra pages each expansion step adds. */
const EXPAND_STEP = 12;
/** Join pdf.js text items into plain text (EOL → newline). */
function joinTextItems$1(items) {
	let out = "";
	for (const item of items) {
		out += item.str;
		out += item.hasEOL === true ? "\n" : " ";
	}
	return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
/**
* Workspace-gated references extraction + per-entry tmp download for one
* library PDF.
*/
var ReferencesService = class {
	library;
	gate;
	constructor(library, gate) {
		this.library = library;
		this.gate = gate;
	}
	/** Extract a PDF's reference list (gated, tail pages only, disk-cached). */
	async extract(cwd, pdf) {
		const read = await this.library.readFile(cwd, pdf);
		if (!read.ok) return fail$1(read.error.code, read.error.message);
		const fingerprint = await this.fingerprintOf(cwd, pdf);
		if (fingerprint !== null) {
			const cached = await readPdfTextCache(cwd, pdf, fingerprint.mtimeMs, fingerprint.size);
			if (cached !== void 0) return ok$1(cached);
		}
		let doc;
		try {
			doc = await (await loadPdfJs()).getDocument({
				data: read.value.data,
				cMapPacked: true
			}).promise;
		} catch {
			return fail$1("internal", "pdf text extraction failed");
		}
		try {
			let lastPage = doc.numPages;
			let first = Math.max(1, lastPage - TAIL_PAGES + 1);
			let best = null;
			while (true) {
				const pages = [];
				for (let page = first; page <= lastPage; page += 1) try {
					const content = await (await doc.getPage(page)).getTextContent();
					pages.push(joinTextItems$1(content.items));
				} catch {
					pages.push("");
				}
				const full = pages.join("\n");
				let at = findReferencesStart(full);
				let found = at >= 0 ? "heading" : "none";
				if (at < 0) {
					const like = findReferenceLikeStart(full);
					if (like >= 0) {
						at = like;
						found = "like";
					}
				}
				const segment = at >= 0 ? full.slice(at) : "";
				const entries = splitReferenceEntries(segment).map((raw, index) => parseReferenceEntry(raw, index + 1));
				best = {
					section: segment,
					entries,
					found
				};
				const nextFirst = first - EXPAND_STEP;
				if (!(nextFirst >= 1 && nextFirst < first && (entries.length >= EXPAND_THRESHOLD || at < 0))) break;
				first = nextFirst;
			}
			if (best !== null && fingerprint !== null) {
				await writePdfTextCache(cwd, pdf, fingerprint.mtimeMs, fingerprint.size, best);
				trimPdfTextCache();
			}
			return ok$1(best);
		} finally {
			doc.destroy().catch(() => {});
		}
	}
	/**
	* Current (mtimeMs, size) of one library PDF, or null when it cannot be
	* stat'ed. A null fingerprint just disables the cache for this call — an
	* un-cacheable extraction still has to work.
	*/
	async fingerprintOf(cwd, pdf) {
		try {
			const verdict = this.gate === void 0 ? null : await this.gate(cwd);
			const base = verdict !== null && verdict.ok ? verdict.canonical : cwd;
			const stat = await promises.stat(path.join(base, LIBRARY_DIR_NAME$1, pdf));
			return {
				mtimeMs: stat.mtimeMs,
				size: stat.size
			};
		} catch {
			return null;
		}
	}
	/**
	* Download one reference's PDF into library/tmp/ when its entry carries an
	* arXiv id (the only case we can fetch by id with no external API). Safe:
	* gate-checked, path-escape-checked, PDF-magic-verified, tmp/-scoped —
	* same convention as the find-papers downloads.
	*/
	async downloadOne(cwd, entry) {
		const id = arxivIdIn(entry.raw);
		if (id === "") return ok$1({
			index: entry.index,
			downloadedPath: null,
			skippedReason: "no-arxiv-id"
		});
		if (this.gate === void 0) return fail$1("internal", "references downloader is not workspace-gated");
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return fail$1(verdict.error.code, verdict.error.message);
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const tmpDir = path.join(libDir, "tmp");
		const fileName = `${(entry.title !== "" ? entry.title : `reference-${entry.index}`).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `reference-${entry.index}`}-${id}.pdf`;
		const target = path.join(tmpDir, fileName);
		const rel = `tmp/${fileName}`;
		if (!isPathInside(libDir, target)) return ok$1({
			index: entry.index,
			downloadedPath: null,
			skippedReason: "path-escapes-library"
		});
		try {
			await promises.access(target);
			return ok$1({
				index: entry.index,
				downloadedPath: rel,
				skippedReason: null
			});
		} catch {}
		try {
			const pdfUrl = `https://arxiv.org/pdf/${id}`;
			const response = await fetch(pdfUrl, { signal: AbortSignal.timeout(9e4) });
			if (!response.ok) return ok$1({
				index: entry.index,
				downloadedPath: null,
				skippedReason: `download-failed-${response.status}`
			});
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (!new TextDecoder().decode(bytes.slice(0, 5)).startsWith("%PDF")) return ok$1({
				index: entry.index,
				downloadedPath: null,
				skippedReason: "not-a-pdf"
			});
			await promises.mkdir(tmpDir, { recursive: true });
			await promises.writeFile(target, bytes);
			return ok$1({
				index: entry.index,
				downloadedPath: rel,
				skippedReason: null
			});
		} catch (error) {
			return ok$1({
				index: entry.index,
				downloadedPath: null,
				skippedReason: describeFetchError(error, `https://arxiv.org/pdf/${id}`)
			});
		}
	}
};
//#endregion
//#region src/core/review-index.ts
/**
* Review-index maintenance (pure): keep a directory's markdown index in step
* with the files beside it.
*
* Two hosts use this module:
*
* - `正式/评价.md` — the value index of the formal archive. One row per article
*   in 价值总表 plus one `###` section per article in 详评.
* - `tmp/待读清单.md` — the staging list. One row per freshly downloaded PDF,
*   removed the moment the paper is filed into `正式/`.
*
* Why it exists: the index is what makes the archive useful ("which of these do
* I actually want to read"), but keeping it in step by hand is exactly the kind
* of chore that rots. Every file operation (download, promote, move, delete) is
* a chance to forget. The surgery here is deliberately textual: the file is the
* user's own document, so anything this module does not understand must survive
* byte for byte.
*
* Identity is a link: each row/section carries the index entry as a Markdown
* link to the item beside it (`[Title](./folder/)`). A link is machine-readable,
* survives renames when rewritten, renders as a click-to-open affordance, and
* never collides the way two similar titles do. Legacy rows written by hand
* without a link are adopted on first match (normalized title containment) and
* upgraded in place.
*
* No Node or DOM APIs — fully unit-testable.
* @module dsh-reader/core/review-index
*/
/** The value-index file kept beside the formal archive's article folders. */
const REVIEW_FILE_NAME = "评价.md";
/** The staging list kept beside the freshly downloaded PDFs. */
const PENDING_FILE_NAME = "待读清单.md";
/** What the operator must still fill in on a freshly created entry. */
const TODO_CELL = "待补";
/** Header text of the table column carrying the one-line verdict. */
const SUMMARY_COLUMN = "一句话结论";
/** Bullet label of the same verdict inside a 详评 section. */
const SUMMARY_BULLET = "一句话";
/**
* Title-similarity bar for adopting a hand-written entry.
*
* Word overlap is the right measure here because the two spellings of one paper
* differ by filler, not by subject: the folder
* `Aligning-Cyber-Space-Embodied-AI-Survey` derives "aligning cyber space
* embodied ai survey", while the operator wrote "Aligning Cyber Space with
* Embodied AI" — six of six shared words, and "with" is the only difference.
* Containment (the first rule this module used) fails that pair outright.
*/
const ADOPT_OVERLAP = .6;
/**
* Fewest shared words that may count as evidence. Four words is a subject, not
* a coincidence: two unrelated papers in one archive rarely share four.
*/
const ADOPT_SHARED_WORDS = 4;
/**
* The `- **一句话**：…` bullet of a section, as `{ line, text }`.
*
* The bullet may wrap over several source lines (the operator's own entries do),
* so the following indented continuation lines are folded into one value. Both
* halves are needed: the line to rewrite in place, and the collapsed text to
* copy into the table.
*/
function summaryBullet(lines, start, end) {
	const pattern = new RegExp(`^\\s*[-*]\\s*\\*\\*${SUMMARY_BULLET}\\*\\*\\s*[:：]\\s*(.*)$`);
	for (let index = start; index < end; index += 1) {
		const match = pattern.exec(lines[index] ?? "");
		if (match === null) continue;
		const parts = [match[1] ?? ""];
		let cursor = index + 1;
		while (cursor < end) {
			const line = lines[cursor] ?? "";
			if (line.trim() === "" || /^\s*[-*]\s/.test(line) || /^#{1,6}\s/.test(line)) break;
			if (!/^\s+\S/.test(line)) break;
			parts.push(line);
			cursor += 1;
		}
		return {
			line: index,
			text: collapseSummary(parts.join(" "))
		};
	}
}
/**
* One verdict as a single line of markdown.
*
* Newlines are what the sync must never introduce: a raw newline inside a table
* cell breaks the table, so wrapped prose is folded back into one line. The
* operator's own `（待补）` / `待补` placeholder collapses to the empty string so
* it reads as "not filled in yet" rather than as content.
*/
function collapseSummary(text) {
	const folded = text.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
	return folded.replace(/^（\s*|\s*）$/g, "").trim() === "待补" ? "" : folded;
}
/** Whether a verdict cell holds nothing the operator wrote (empty or 待补). */
function isSummaryEmpty(value) {
	return value.trim() === "" || value.replace(/^（\s*|\s*）$/g, "").trim() === "待补";
}
/** Characters that make a bare Markdown link destination ambiguous. */
const LINK_UNSAFE = /[ ()<>#?]/;
/** The link destination for one entry (`./<key>` plus a slash for folders). */
function linkTargetOf(entry) {
	const destination = `./${entry.key}${entry.isDir ? "/" : ""}`;
	return LINK_UNSAFE.test(destination) ? `<${destination}>` : destination;
}
/**
* The key carried by a Markdown link destination, or '' when there is none.
*
* Accepts the shapes a hand-written or generated row may hold: bare,
* angle-bracketed, percent-encoded, with or without a `./` prefix and a
* trailing slash (which only marks a directory).
*/
function keyOfLinkTarget(destination) {
	let value = destination.trim();
	if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
	value = value.replace(/^\.\//, "").replace(/\/+$/, "");
	if (value.includes(":")) return "";
	try {
		value = decodeURIComponent(value);
	} catch {}
	return value.replace(/\/+$/, "");
}
/** The first link destination in one line of markdown, or ''. */
function firstLinkTarget(line) {
	const match = /\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]*)/.exec(line);
	if (match?.[1] === void 0) return "";
	return keyOfLinkTarget(match[1]);
}
/** The first link label in one line of markdown, or ''. */
function firstLinkLabel(line) {
	return /\[([^\]]*)\]\(/.exec(line)?.[1]?.trim() ?? "";
}
/**
* Split a table row into its cells ('' for a non-row line).
*
* `\|` is a literal pipe in GFM (the only way a cell can contain one), so the
* split must not break there — otherwise writing an escaped pipe back into a
* cell would quietly turn one cell into two on the next read.
*/
function splitRow(line) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("|")) return [];
	const cells = [];
	let current = "";
	const body = trimmed.replace(/^\|/, "").replace(/\|$/, "");
	for (let index = 0; index < body.length; index += 1) {
		const char = body[index] ?? "";
		if (char === "\\" && body[index + 1] === "|") {
			current += "\\|";
			index += 1;
			continue;
		}
		if (char === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	cells.push(current.trim());
	return cells;
}
/** Whether a table line is the `|---|---|` separator. */
function isSeparatorRow(line) {
	const cells = splitRow(line);
	return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, "")));
}
/** Whether a line is a heading at or above the given level. */
function headingLevel(line) {
	return /^(#{1,6})\s+/.exec(line)?.[1]?.length ?? 0;
}
/**
* Structure one index file. Everything the module later edits is located here
* once, so the mutators never have to re-guess the layout.
*/
function parseReviewIndex(text) {
	const lines = text.split("\n");
	const view = {
		lines,
		rows: [],
		sections: []
	};
	let tableHeadingLine;
	let detailHeadingLine;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (headingLevel(line) === 2) {
			const heading = line.replace(/^#{1,6}\s+/, "");
			if (tableHeadingLine === void 0 && heading.includes("总表")) tableHeadingLine = index;
			if (detailHeadingLine === void 0 && heading.includes("详评")) detailHeadingLine = index;
		}
	}
	const tableScanFrom = tableHeadingLine ?? 0;
	for (let index = tableScanFrom; index < lines.length; index += 1) {
		const header = splitRow(lines[index] ?? "");
		const separator = splitRow(lines[index + 1] ?? "");
		if (header.length === 0 || separator.length === 0 || !isSeparatorRow(lines[index + 1] ?? "")) continue;
		view.tableHeaderLine = index;
		view.tableSeparatorLine = index + 1;
		const column = header.findIndex((cell) => cell.includes(SUMMARY_COLUMN));
		if (column >= 0) view.summaryColumn = column;
		let cursor = index + 2;
		while (cursor < lines.length && splitRow(lines[cursor] ?? "").length > 0) {
			const raw = lines[cursor] ?? "";
			const cells = splitRow(raw);
			view.rows.push({
				line: cursor,
				raw,
				cells,
				key: firstLinkTarget(cells[0] ?? "")
			});
			cursor += 1;
		}
		break;
	}
	const detailStart = detailHeadingLine !== void 0 ? detailHeadingLine + 1 : view.rows.length > 0 ? (view.rows[view.rows.length - 1]?.line ?? 0) + 1 : 0;
	let regionEnd = lines.length;
	for (let index = detailStart; index < lines.length; index += 1) if (headingLevel(lines[index] ?? "") === 2 && index !== detailHeadingLine) {
		regionEnd = index;
		break;
	}
	const headingLines = [];
	for (let index = detailStart; index < regionEnd; index += 1) if (headingLevel(lines[index] ?? "") === 3) headingLines.push(index);
	for (let index = 0; index < headingLines.length; index += 1) {
		const start = headingLines[index];
		const end = headingLines[index + 1] ?? regionEnd;
		const raw = lines[start] ?? "";
		const bullet = summaryBullet(lines, start, end);
		view.sections.push({
			headingLine: start,
			start,
			end,
			title: (firstLinkLabel(raw) !== "" ? firstLinkLabel(raw) : raw.replace(/^#{1,6}\s+/, "")).trim(),
			key: firstLinkTarget(raw),
			...bullet === void 0 ? {} : {
				summaryLine: bullet.line,
				summaryText: bullet.text
			}
		});
	}
	view.tableHeadingLine = tableHeadingLine;
	view.detailHeadingLine = detailHeadingLine;
	return view;
}
/** The words of a normalized title (empty strings removed). */
function words(title) {
	return normalizeTitle(title).split(" ").filter((word) => word !== "");
}
/**
* How much two titles overlap: shared words over the shorter title's length.
*
* The shorter title is the denominator so that a long full title still matches
* its short folder name (`… Survey` vs `… Embodied AI`).
*/
function titleOverlap(a, b) {
	const left = new Set(words(a));
	const right = new Set(words(b));
	if (left.size === 0 || right.size === 0) return {
		ratio: 0,
		shared: 0
	};
	let shared = 0;
	for (const word of left) if (right.has(word)) shared += 1;
	return {
		ratio: shared / Math.min(left.size, right.size),
		shared
	};
}
/**
* Whether a row/section belongs to `key`, directly or by adopted title.
*
* A linked row is matched by its key and nothing else, so two similar titles
* can never cross-match. Only a hand-written, link-less entry falls back to the
* title, and then only on strong evidence.
*/
function matchesEntry(key, entryKey, rowTitle, entryTitle) {
	if (key !== "") return key === entryKey;
	const { ratio, shared } = titleOverlap(rowTitle, entryTitle);
	return shared >= ADOPT_SHARED_WORDS && ratio >= ADOPT_OVERLAP;
}
/** The `[Title](./key/)` cell. */
function renderEntryLink(entry) {
	return renderLink(entry.title, entry);
}
/** One `[label](./key/)` link, with the caller choosing the visible label. */
function renderLink(label, entry) {
	return `[${label.trim() === "" ? entry.title : label.trim()}](${linkTargetOf(entry)})`;
}
/** One 价值总表 row: title link, then the cells the operator fills in later. */
function renderReviewRow(entry, date) {
	return `| ${renderEntryLink(entry)} | ${TODO_CELL} | ${TODO_CELL} | ${TODO_CELL} | ${date} |`;
}
/** One 详评 section, mirroring the template the index file documents. */
function renderReviewSection(entry) {
	return [
		`### ${renderEntryLink(entry)}`,
		"",
		`- **一句话**：（${TODO_CELL}）`,
		`- **为什么**：（${TODO_CELL}）`,
		`- **跟我的关系**：（${TODO_CELL}）`,
		`- **备注**：（${TODO_CELL}）`
	].join("\n");
}
/** One 待读清单 row: title link, source, download date. */
function renderPendingRow(entry, source, date) {
	return `| ${renderEntryLink(entry)} | ${source === "" ? TODO_CELL : source} | ${date} |`;
}
/** The whole-file template for a 待读清单 that does not exist yet. */
function pendingIndexTemplate() {
	return [
		"# tmp 待读清单",
		"",
		"这里是 `tmp/` 里**待决定去留**的论文：由阅读器在下载落地时自动登记，",
		"入库到 `正式/` 后自动移除（同时在 `正式/评价.md` 建好待填条目）。",
		"",
		"## 待读",
		"",
		"| 文章 | 来源 | 下载日期 |",
		"|---|---|---|",
		""
	].join("\n");
}
/** The whole-file template for a value index that does not exist yet. */
function reviewIndexTemplate() {
	return [
		"# 正式库评价总览",
		"",
		"这里是 `正式/` 下所有精读文章的**价值索引**——回答一件事：正式库里哪些文章",
		"值得读、为什么。阅读器会在文章入库时自动追加一行与一节，精读后把 `待补` 填上。",
		"",
		"## 价值总表",
		"",
		"> 评分：★★★ 核心必读 / ★★ 值得读 / ★ 一般；无星级 = 待补评价。",
		"> 归类：核心（与我的方向强相关）/ 相关 / 略读。",
		"",
		"| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |",
		"|---|---|---|---|---|",
		"",
		"## 详评",
		"",
		"## 如何维护",
		"",
		"1. 阅读器在文章入库（`tmp/` → `正式/`）时自动追加一行与一节，精读后把 `待补` 填上。",
		"2. 条目以「文章名 → 文件夹」的链接为标识：**不要删掉链接**，改名后它会跟着更新。",
		"3. 文章文件夹被删除（进回收站）时，对应条目会一并移除；`⋯ → 同步评价.md` 可随时对账。",
		""
	].join("\n");
}
/** Drop trailing blank lines. */
function trimTrailingBlank(lines) {
	const out = lines.slice();
	while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop();
	return out;
}
/** Collapse the runs of blank lines a removal can leave behind. */
function collapseBlankRuns(text) {
	return text.replace(/\n{3,}/g, "\n\n");
}
/** Rebuild one table row with its first cell replaced (keeps the other cells). */
function replaceFirstCell(raw, cell) {
	return `| ${[cell, ...splitRow(raw).slice(1)].join(" | ")} |`.replace(/ \| \|$/, " |");
}
/** Insert lines so that the block sits directly after the line at `at`. */
function insertAfter(lines, at, block) {
	return [
		...lines.slice(0, at + 1),
		...block,
		...lines.slice(at + 1)
	];
}
/**
* Insert a block at the end of the detail region, before its closing rule.
*
* Backing up over the blank lines and a trailing `---` keeps two things true
* that a naive append breaks: the appended section stays separated from the one
* above it by exactly one blank line, and the operator's horizontal rule keeps
* closing the whole 详评 region instead of landing between two sections.
*/
function insertBeforeRegionEnd(lines, at, block) {
	let cursor = at;
	while (cursor > 0 && (lines[cursor - 1] ?? "").trim() === "") cursor -= 1;
	if (cursor > 0 && (lines[cursor - 1] ?? "").trim() === "---") cursor -= 1;
	while (cursor > 0 && (lines[cursor - 1] ?? "").trim() === "") cursor -= 1;
	return [
		...lines.slice(0, cursor),
		...block,
		...lines.slice(cursor)
	];
}
/** The row of a view that belongs to `entry` (linked exactly, or adopted). */
function findRow(view, entry) {
	return view.rows.find((row) => matchesEntry(row.key, entry.key, row.cells[0] ?? "", entry.title));
}
/** The section of a view that belongs to `entry` (linked exactly, or adopted). */
function findSection(view, entry) {
	return view.sections.find((section) => matchesEntry(section.key, entry.key, section.title, entry.title));
}
/** Whether the detail region needs the `## 详评` heading created for it. */
function detailInsertPoint(view) {
	const last = view.sections[view.sections.length - 1];
	if (last !== void 0) return last.end;
	return view.detailHeadingLine !== void 0 ? view.detailHeadingLine + 1 : view.lines.length;
}
/**
* Add one entry to a value index: a 价值总表 row plus a 详评 section.
*
* Idempotent by key. A hand-written entry without a link is adopted by
* normalized-title containment and relinked in place, so the archive's history
* keeps its place in the file instead of being duplicated at the bottom.
*/
function upsertReviewEntry(text, entry, date) {
	const view = parseReviewIndex(text);
	const row = findRow(view, entry);
	const section = findSection(view, entry);
	if (row?.key === entry.key && section?.key === entry.key) return {
		text,
		changed: false
	};
	const adopted = row !== void 0 && row.key === "" || section !== void 0 && section.key === "";
	let lines = view.lines.slice();
	if (row !== void 0 && row.key === "") lines[row.line] = replaceFirstCell(lines[row.line] ?? "", renderLink(row.cells[0] ?? entry.title, entry));
	if (section !== void 0 && section.key === "") lines[section.headingLine] = `### ${renderLink(section.title, entry)}`;
	if (row === void 0) {
		const current = parseReviewIndex(lines.join("\n"));
		if (current.rows.length > 0) {
			const last = current.rows[current.rows.length - 1];
			lines = insertAfter(current.lines, last.line, [renderReviewRow(entry, date)]);
		} else if (current.tableSeparatorLine !== void 0) lines = insertAfter(current.lines, current.tableSeparatorLine, [renderReviewRow(entry, date)]);
		else if (current.tableHeadingLine !== void 0) lines = insertAfter(current.lines, current.tableHeadingLine, [
			"",
			"| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |",
			"|---|---|---|---|---|",
			renderReviewRow(entry, date)
		]);
		else lines = [
			...trimTrailingBlank(current.lines),
			"",
			"## 价值总表",
			"",
			"| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |",
			"|---|---|---|---|---|",
			renderReviewRow(entry, date),
			"",
			"## 详评",
			""
		];
	}
	const afterRow = parseReviewIndex(lines.join("\n"));
	if (findSection(afterRow, entry) === void 0) {
		const block = [
			...afterRow.sections.length === 0 && afterRow.detailHeadingLine === void 0 ? ["", "## 详评"] : [],
			"",
			...renderReviewSection(entry).split("\n"),
			""
		];
		lines = insertBeforeRegionEnd(afterRow.lines, detailInsertPoint(afterRow), block);
	}
	return {
		text: collapseBlankRuns(lines.join("\n")),
		changed: true,
		...adopted ? { adopted: true } : {}
	};
}
/**
* Remove one entry from a value index: its table row and its whole 详评 section.
*
* A deleted article must not linger in the value index — the file answers
* "which of these do I want to read", and a paper that is gone is not an answer.
*/
function removeReviewEntry(text, entry) {
	const view = parseReviewIndex(text);
	const target = entry;
	const row = findRow(view, target);
	const section = findSection(view, target);
	if (row === void 0 && section === void 0) return {
		text,
		changed: false
	};
	const drop = /* @__PURE__ */ new Set();
	if (row !== void 0) drop.add(row.line);
	if (section !== void 0) {
		for (let index = section.start; index < section.end; index += 1) drop.add(index);
		let index = section.end;
		while (index < view.lines.length && (view.lines[index] ?? "").trim() === "") {
			drop.add(index);
			index += 1;
		}
	}
	return {
		text: collapseBlankRuns(view.lines.filter((_, index) => !drop.has(index)).join("\n")),
		changed: true
	};
}
/** Relink one entry (a rename, or a move that keeps it in the same index). */
function relinkReviewEntry(text, from, to) {
	const view = parseReviewIndex(text);
	const source = from;
	const row = findRow(view, source);
	const section = findSection(view, source);
	if (row === void 0 && section === void 0) return {
		text,
		changed: false
	};
	const lines = view.lines.slice();
	if (row !== void 0) lines[row.line] = replaceFirstCell(lines[row.line] ?? "", renderEntryLink(to));
	if (section !== void 0) lines[section.headingLine] = `### ${renderEntryLink(to)}`;
	return {
		text: lines.join("\n"),
		changed: true
	};
}
/** Add or refresh one row of the staging list (idempotent by key). */
function upsertPendingRow(text, entry, source, date) {
	const base = text === "" ? pendingIndexTemplate() : text;
	const view = parseReviewIndex(base);
	const row = findRow(view, entry);
	const line = renderPendingRow(entry, source, date);
	if (row !== void 0) {
		if (row.key === entry.key && row.raw === line) return {
			text: base,
			changed: false
		};
		const lines = view.lines.slice();
		lines[row.line] = line;
		return {
			text: lines.join("\n"),
			changed: true,
			...row.key === "" ? { adopted: true } : {}
		};
	}
	if (view.rows.length > 0) {
		const last = view.rows[view.rows.length - 1];
		return {
			text: insertAfter(view.lines, last.line, [line]).join("\n"),
			changed: true
		};
	}
	return {
		text: `${trimTrailingBlank(base.split("\n")).join("\n")}\n${line}\n`,
		changed: true
	};
}
/** Remove one row from the staging list (the paper has been filed elsewhere). */
function removePendingRow(text, entry) {
	const view = parseReviewIndex(text);
	const row = findRow(view, entry);
	if (row === void 0) return {
		text,
		changed: false
	};
	return {
		text: view.lines.filter((_, index) => index !== row.line).join("\n"),
		changed: true
	};
}
/** The keys an index file already describes, in source order. */
function indexedKeys(text) {
	const view = parseReviewIndex(text);
	const keys = [];
	for (const row of view.rows) if (row.key !== "" && !keys.includes(row.key)) keys.push(row.key);
	for (const section of view.sections) if (section.key !== "" && !keys.includes(section.key)) keys.push(section.key);
	return keys;
}
/** Rewrite the verdict cell of one table row, keeping every other cell. */
function writeCell(raw, column, value) {
	const cells = splitRow(raw);
	if (column < 0 || column >= cells.length) return raw;
	const next = cells.slice();
	next[column] = value === "" ? TODO_CELL : value.replace(/\|/g, "\\|");
	return `| ${next.join(" | ")} |`;
}
/**
* Rewrite the `- **一句话**：` bullet of a section, keeping every other line.
*
* A wrapped bullet is collapsed to one line here rather than left wrapped: the
* value may have just been copied out of the table (where it can only be one
* line), and a bullet that is *sometimes* wrapped and sometimes not makes every
* later diff noisy.
*/
function writeBullet(text, bullet, value) {
	const lines = text.split("\n");
	const current = lines[bullet.line] ?? "";
	const prefix = /^(\s*[-*]\s*\*\*[^*]+\*\*\s*[:：]\s*)/.exec(current)?.[1] ?? `- **一句话**：`;
	let dropTo = bullet.line + 1;
	let cursor = bullet.line + 1;
	while (cursor < lines.length) {
		const line = lines[cursor] ?? "";
		if (line.trim() === "" || /^\s*[-*]\s/.test(line) || /^#{1,6}\s/.test(line)) break;
		if (!/^\s+\S/.test(line)) break;
		cursor += 1;
		dropTo = cursor;
	}
	const next = value === "" ? `（${TODO_CELL}）` : value;
	return [
		...lines.slice(0, bullet.line),
		`${prefix}${next}`,
		...lines.slice(dropTo)
	].join("\n");
}
/** The two verdict locations of one entry, matched by link key (never by title). */
function summaryPairOf(view, key) {
	const pair = {};
	const column = view.summaryColumn;
	if (column !== void 0) {
		const row = view.rows.find((candidate) => candidate.key === key);
		if (row !== void 0) pair.cell = {
			line: row.line,
			value: row.cells[column] ?? ""
		};
	}
	const section = view.sections.find((candidate) => candidate.key === key);
	if (section !== void 0 && section.summaryLine !== void 0) pair.bullet = {
		line: section.summaryLine,
		value: section.summaryText ?? ""
	};
	return pair;
}
/**
* Which side of the index a whole-file save changed, per entry.
*
* A textarea save carries only the new text, so the edited side has to be
* *derived* — by comparing against what was on disk. Without this the sync has
* to guess, and guessing wrong means overwriting the half the operator just
* typed. The comparison is per entry and per side, which is what makes a save
* that touches several papers work at once.
*
* Entries are identified by link key (never by title), so a table row and a
* 详评 section are matched the same way the rest of this module matches them.
*/
function detectEditedSides(previous, next) {
	const edited = /* @__PURE__ */ new Map();
	const before = parseReviewIndex(previous);
	const after = parseReviewIndex(next);
	const keyOfCell = (view) => {
		const map = /* @__PURE__ */ new Map();
		const column = view.summaryColumn;
		if (column === void 0) return map;
		for (const row of view.rows) if (row.key !== "") map.set(row.key, collapseSummary(row.cells[column] ?? ""));
		return map;
	};
	const keyOfBullet = (view) => {
		const map = /* @__PURE__ */ new Map();
		for (const section of view.sections) if (section.key !== "") map.set(section.key, collapseSummary(section.summaryText ?? ""));
		return map;
	};
	const cellsBefore = keyOfCell(before);
	const cellsAfter = keyOfCell(after);
	const bulletsBefore = keyOfBullet(before);
	const bulletsAfter = keyOfBullet(after);
	const keys = /* @__PURE__ */ new Set([...cellsAfter.keys(), ...bulletsAfter.keys()]);
	for (const key of keys) {
		const cellChanged = (cellsBefore.get(key) ?? "") !== (cellsAfter.get(key) ?? "");
		const bulletChanged = (bulletsBefore.get(key) ?? "") !== (bulletsAfter.get(key) ?? "");
		if (cellChanged && !bulletChanged) edited.set(key, "table");
		else if (bulletChanged && !cellChanged) edited.set(key, "detail");
	}
	return edited;
}
/**
* Keep one entry's 价值总表 verdict and 详评 verdict in step.
*
* Both places answer the same question ("what is this paper's one-line verdict"),
* and until this existed they were two independent texts: the operator wrote the
* verdict under 详评, where the reasoning lives, and the table — the thing he
* scans — kept showing `待补` forever. Nothing was broken; the module simply
* never read one into the other.
*
* The rule, in order:
*
* 1. **Identical → nothing.** (The common case once synced.)
* 2. **The side the caller did NOT just edit is authoritative for the copy.**
*    That is what makes a write to the file idempotent: the save that carries a
*    new verdict copies it across, and running again copies the same value.
* 3. **An empty/待补 side is always filled**, whichever side was edited: a
*    placeholder is not an opinion, so filling it can never destroy one. This is
*    the clause that fills eleven `待补` cells from verdicts already written
*    under 详评, without touching a single word the operator wrote.
* 4. **Two different non-empty verdicts with the edited side empty on paper**
*    cannot happen (that is case 3); two *different* non-empty verdicts with the
*    edited side given resolve to the edited side — the most recent intent.
*
* Never introduces a newline into a table cell, and never touches a row/section
* that has no link key (a hand-written entry this module does not own).
*
* @param text - the whole index file.
* @param edited - which side the save came from. Either one side for the whole
*   file (a targeted write), a per-entry map (`detectEditedSides` on a whole-file
*   save), or `undefined` for "no edit" (an automatic reconcile pass, which may
*   only fill placeholders).
* @returns the possibly rewritten file plus how many entries changed.
*/
function syncSummaries(text, edited) {
	const view = parseReviewIndex(text);
	const keys = [];
	if (view.summaryColumn !== void 0) {
		for (const row of view.rows) if (row.key !== "" && !keys.includes(row.key)) keys.push(row.key);
	}
	for (const section of view.sections) if (section.key !== "" && !keys.includes(section.key)) keys.push(section.key);
	const sideOf = (key) => typeof edited === "string" ? edited : edited?.get(key);
	let out = text;
	let synced = 0;
	for (const key of keys) {
		const pair = summaryPairOf(parseReviewIndex(out), key);
		if (pair.cell === void 0 || pair.bullet === void 0) continue;
		const cell = collapseSummary(pair.cell.value);
		const bullet = collapseSummary(pair.bullet.value);
		if (cell === bullet) continue;
		const editedSide = sideOf(key);
		let source;
		if (isSummaryEmpty(cell)) source = "detail";
		else if (isSummaryEmpty(bullet)) source = "table";
		else if (editedSide !== void 0) source = editedSide;
		else continue;
		let changed = false;
		if (source === "detail" && cell !== bullet) {
			const current = summaryPairOf(parseReviewIndex(out), key);
			if (current.cell !== void 0) {
				out = out.split("\n").map((line, index) => index === current.cell.line ? writeCell(line, view.summaryColumn, bullet) : line).join("\n");
				changed = true;
			}
		} else if (source === "table" && bullet !== cell) {
			const current = summaryPairOf(parseReviewIndex(out), key);
			if (current.bullet !== void 0) {
				out = writeBullet(out, current.bullet, cell);
				changed = true;
			}
		}
		if (changed) synced += 1;
	}
	return {
		text: out,
		changed: out !== text,
		synced
	};
}
//#endregion
//#region src/host/review.ts
/**
* Review-index service (host): the file operations' memory.
*
* Two indexes are kept in step with the files beside them:
*
* - `正式/评价.md` (or any directory that already carries one) — the value index
*   of a finished archive.
* - `tmp/待读清单.md` — the staging list of papers downloaded but not yet filed.
*
* The governing index of a path is the nearest ancestor directory that has one,
* with `正式` and `tmp` owning theirs by convention even before the file exists.
* That single rule covers both layouts in use — papers filed as
* `正式/<article>/x.pdf` and loose files dropped straight into a directory —
* and nested archives (`正式/子库/评价.md`) without hardcoding any depth.
*
* Every operation here is best-effort and idempotent: the index is a
* convenience on top of the library, so a failed read/write is logged and
* swallowed rather than failing the file operation that triggered it, and
* re-running a sync never duplicates an entry.
*
* Skeleton entries carry the *real* paper title when the caller knows it (the
* recommender does, from the candidate it downloaded) and fall back to the
* filename otherwise; the permanent identity is the entry's link, so a later
* rename cannot orphan it.
* @module dsh-reader/host/review
*/
const fail = (code, message) => ({
	ok: false,
	error: {
		code,
		message
	}
});
const ok = (value) => ({
	ok: true,
	value
});
/** The review-index maintenance service. */
var ReviewIndexService = class ReviewIndexService {
	gate;
	constructor(gate) {
		this.gate = gate;
	}
	/** The change observer `FileOpsService` calls after every mutation. */
	observer() {
		return { changed: (cwd, touched) => this.syncPaths(cwd, touched) };
	}
	/**
	* The pre-write transform `FileOpsService` applies to markdown saves.
	*
	* Only the index file itself is touched, and only its verdict halves: a save
	* of `正式/评价.md` carrying a new 价值总表 cell or 详评 bullet comes back with
	* the other side already filled in. Any other markdown is passed through
	* byte for byte.
	*/
	transformer() {
		return { transform: async (cwd, rel, content, previous) => {
			try {
				const libDir = await this.libraryRoot(cwd);
				if (libDir === null) return content;
				const owner = await this.ownerIndexOf(libDir, rel);
				if (owner === null || owner.kind !== "value") return content;
				if ((rel.replace(/^\/+|\/+$/g, "").split("/").pop() ?? rel) !== "评价.md") return content;
				return syncSummaries(content, previous === "" ? void 0 : detectEditedSides(previous, content)).text;
			} catch (error) {
				console.error("[dsh-reader] review-index transform failed", error);
				return content;
			}
		} };
	}
	/**
	* Record a freshly downloaded paper in the staging list.
	*
	* Called the moment a file lands in `tmp/`, before any post-download step can
	* move it away — the list answers "what did I download that I still have not
	* judged", so it must not depend on the user opting into promotion.
	*
	* @param cwd - the workspace the download ran in.
	* @param rel - library-relative path of the landed file.
	* @param meta - the paper's real title and the source it came from.
	*/
	async recordDownload(cwd, rel, meta = {}) {
		try {
			const libDir = await this.libraryRoot(cwd);
			if (libDir === null) return;
			const owner = await this.ownerIndexOf(libDir, rel);
			if (owner === null || owner.kind !== "pending") return;
			const entry = this.entryForFile(rel, meta.title);
			const next = upsertPendingRow(await this.readIndex(owner.file, pendingIndexTemplate()), entry, meta.source ?? "", today());
			if (next.changed) await this.writeIndex(owner.file, next.text);
		} catch (error) {
			console.error("[dsh-reader] staging-list record failed", error);
		}
	}
	/**
	* Give a just-filed paper its real title.
	*
	* Promotion derives the entry from the filename (that is all a file operation
	* knows); the recommender knows the actual title, so it is applied here rather
	* than left as a filename-shaped guess. This works only because the entry is
	* identified by its link — never by the text inside it.
	*/
	async retitle(cwd, rel, title) {
		const trimmed = title.trim();
		if (trimmed === "") return;
		try {
			const libDir = await this.libraryRoot(cwd);
			if (libDir === null) return;
			const owner = await this.ownerIndexOf(libDir, rel);
			if (owner === null) return;
			const key = keyOf(rel, owner.dir);
			if (key === "") return;
			const template = owner.kind === "pending" ? pendingIndexTemplate() : reviewIndexTemplate();
			const existing = await this.readIndex(owner.file, template);
			const entry = {
				key,
				title: trimmed,
				isDir: await this.isDirectory(path.join(libDir, owner.dir, key))
			};
			const next = relinkReviewEntry(existing, {
				key,
				title: ""
			}, entry);
			if (next.changed) await this.writeIndex(owner.file, next.text);
		} catch (error) {
			console.error("[dsh-reader] review-index retitle failed", error);
		}
	}
	/**
	* Reconcile the index governing each touched path.
	*
	* Both the old and the new location of a mutation arrive here, so a move is
	* seen as "left this index, joined that one" without the caller having to
	* describe which is which.
	*/
	async syncPaths(cwd, touched) {
		try {
			const libDir = await this.libraryRoot(cwd);
			if (libDir === null) return;
			const done = /* @__PURE__ */ new Set();
			for (const rel of touched) {
				const owner = await this.ownerIndexOf(libDir, rel);
				if (owner === null || done.has(owner.dir)) continue;
				done.add(owner.dir);
				await this.reconcile(libDir, owner);
			}
		} catch (error) {
			console.error("[dsh-reader] review-index sync failed", error);
		}
	}
	/**
	* Reconcile one directory on demand (the reader's "sync the index" action).
	*
	* Unlike the automatic pass this one reports what it did — including the
	* entries it dropped — so a manual sync is never a silent rewrite of the
	* operator's document.
	*/
	async syncDirectory(cwd, dirRel) {
		const libDir = await this.libraryRoot(cwd);
		if (libDir === null) return fail("workspace-unknown", "path is not inside a registered workspace");
		const owner = await this.indexOwnerOfDirectory(libDir, dirRel);
		if (owner === null) return fail("not-found", `no review index in ${dirRel === "" ? "the library root" : dirRel} (expected ${REVIEW_FILE_NAME} or, in tmp/, ${PENDING_FILE_NAME})`);
		try {
			return ok(await this.reconcile(libDir, owner));
		} catch (error) {
			return fail("internal", error instanceof Error ? error.message : "review-index sync failed");
		}
	}
	/** The library root of a workspace, or null when the gate refuses it. */
	async libraryRoot(cwd) {
		const verdict = await this.gate(cwd);
		if (!verdict.ok) return null;
		return path.join(verdict.canonical, LIBRARY_DIR_NAME);
	}
	/** Every ancestor directory of a path, nearest first ('' = library root). */
	static ancestorDirs(rel) {
		const parts = rel.replace(/^\/+|\/+$/g, "").split("/").filter((part) => part !== "");
		const dirs = [];
		for (let end = parts.length - 1; end >= 0; end -= 1) dirs.push(parts.slice(0, end).join("/"));
		return dirs;
	}
	/** The index governing a path, or null when nothing indexes it. */
	async ownerIndexOf(libDir, rel) {
		for (const dir of ReviewIndexService.ancestorDirs(rel)) {
			const owner = await this.indexOwnerOfDirectory(libDir, dir);
			if (owner !== null) return owner;
		}
		return null;
	}
	/** The index a directory itself carries, or null when it carries none. */
	async indexOwnerOfDirectory(libDir, dirRel) {
		const dir = dirRel.replace(/^\/+|\/+$/g, "");
		if (dir === ".trash" || dir.startsWith(`.trash/`)) return null;
		if (dir === "tmp") return {
			dir,
			kind: "pending",
			file: path.join(libDir, dir, PENDING_FILE_NAME)
		};
		const reviewFile = path.join(libDir, dir, REVIEW_FILE_NAME);
		if (dir === "正式" || await this.exists(reviewFile)) return {
			dir,
			kind: "value",
			file: reviewFile
		};
		return null;
	}
	/** Whether a path exists. */
	async exists(target) {
		try {
			await promises.access(target);
			return true;
		} catch {
			return false;
		}
	}
	/** Whether a path is a directory (a missing path guesses from its name). */
	async isDirectory(target) {
		try {
			return (await promises.stat(target)).isDirectory();
		} catch {
			return !/\.[a-z0-9]+$/i.test(target);
		}
	}
	/** The entry for a downloaded file (title from the candidate, else the name). */
	entryForFile(rel, title) {
		const name = rel.replace(/^\/+|\/+$/g, "").split("/").pop() ?? rel;
		return {
			key: name,
			title: title !== void 0 && title.trim() !== "" ? title.trim() : titleFromFileName(name),
			isDir: false
		};
	}
	/** Read an index file, or the template when it does not exist yet. */
	async readIndex(file, template) {
		try {
			return await promises.readFile(file, "utf8");
		} catch {
			return template;
		}
	}
	/** Atomic write: temp file in the same directory, then rename. */
	async writeIndex(file, content) {
		await promises.mkdir(path.dirname(file), { recursive: true });
		const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
		try {
			await promises.writeFile(tmp, content, "utf8");
			await promises.rename(tmp, file);
		} catch (error) {
			await promises.rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
	}
	/**
	* The items a directory's index must describe: its article folders and the
	* PDFs sitting directly in it. Notes, READMEs, the index itself and the
	* reader's generated directories are not articles.
	*/
	async listItems(libDir, dirRel) {
		let dirents;
		try {
			dirents = await promises.readdir(path.join(libDir, dirRel), { withFileTypes: true });
		} catch {
			return [];
		}
		const items = [];
		for (const dirent of dirents) {
			const name = dirent.name;
			if (name.startsWith(".")) continue;
			if (dirent.isDirectory() && GENERATED_DIR_NAMES.includes(name)) continue;
			if (!dirent.isDirectory() && !/\.pdf$/i.test(name)) continue;
			const stats = await promises.stat(path.join(libDir, dirRel, name)).catch(() => null);
			items.push({
				key: name,
				isDir: dirent.isDirectory(),
				mtimeMs: stats?.mtimeMs ?? Date.now()
			});
		}
		return items.sort((a, b) => a.key.localeCompare(b.key));
	}
	/** Bring one directory's index in line with the files beside it. */
	async reconcile(libDir, owner) {
		const items = await this.listItems(libDir, owner.dir);
		const pending = owner.kind === "pending";
		const template = pending ? pendingIndexTemplate() : reviewIndexTemplate();
		const existed = await this.exists(owner.file);
		let text = await this.readIndex(owner.file, template);
		const added = [];
		const removed = [];
		for (const item of items) {
			const entry = {
				key: item.key,
				title: titleFromFileName(item.key),
				isDir: item.isDir
			};
			const next = pending ? upsertPendingRow(text, entry, "", dateOf(item.mtimeMs)) : upsertReviewEntry(text, entry, today());
			if (next.changed) added.push(item.key);
			text = next.text;
		}
		const onDisk = new Set(items.map((item) => item.key));
		for (const key of indexedKeys(text)) {
			if (onDisk.has(key)) continue;
			const next = pending ? removePendingRow(text, {
				key,
				title: ""
			}) : removeReviewEntry(text, {
				key,
				title: ""
			});
			if (next.changed) removed.push(key);
			text = next.text;
		}
		let summaries = 0;
		if (!pending) {
			const synced = syncSummaries(text);
			if (synced.changed) {
				summaries = synced.synced;
				text = synced.text;
			}
		}
		const fileName = pending ? PENDING_FILE_NAME : REVIEW_FILE_NAME;
		const relFile = owner.dir === "" ? fileName : `${owner.dir}/${fileName}`;
		const write = added.length > 0 || removed.length > 0 || !existed || summaries > 0;
		if (write) await this.writeIndex(owner.file, text);
		return {
			updated: write ? [relFile] : [],
			added,
			removed,
			synced: summaries,
			changed: write
		};
	}
};
/** The item key of a path: its first segment under the owner directory. */
function keyOf(rel, ownerDir) {
	const clean = rel.replace(/^\/+|\/+$/g, "");
	if (ownerDir === "") return clean.split("/")[0] ?? "";
	if (!clean.startsWith(`${ownerDir}/`)) return clean;
	return clean.slice(ownerDir.length + 1).split("/")[0] ?? "";
}
/** Today's date as `YYYY-MM-DD` (local time — the operator's calendar day). */
function today(now = /* @__PURE__ */ new Date()) {
	return dateOf(now.getTime());
}
/** One epoch-ms instant as `YYYY-MM-DD` in local time. */
function dateOf(ms) {
	const at = new Date(ms);
	const pad = (value) => String(value).padStart(2, "0");
	return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
//#endregion
//#region src/core/download-after.ts
/**
* Read `{ after: { backlog?, promote? } }` off a download request.
*
* Returns undefined when neither switch is truly on, so a plain download keeps
* the exact payload shape it always had (and the host skips its hook entirely).
* Anything that is not the boolean `true` is off — this runs on untrusted input.
*/
function parseDownloadAfter(payload) {
	const record = typeof payload === "object" && payload !== null ? payload : {};
	const raw = typeof record.after === "object" && record.after !== null ? record.after : {};
	const backlog = raw.backlog === true;
	const promote = raw.promote === true;
	if (!backlog && !promote) return void 0;
	return {
		...backlog ? { backlog: true } : {},
		...promote ? { promote: true } : {}
	};
}
//#endregion
//#region src/host/byte-range.ts
/**
* Parse a `Range` header against a known file size.
* @param header - the raw `Range` header, if any.
* @param size - file size in bytes.
* @returns the verdict described above.
*/
function parseByteRange(header, size) {
	if (header === void 0) return "none";
	const trimmed = header.trim();
	if (trimmed === "") return "none";
	const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
	if (match === null) return "invalid";
	const rawStart = match[1] ?? "";
	const rawEnd = match[2] ?? "";
	if (rawStart === "" && rawEnd === "") return "invalid";
	if (!Number.isFinite(size) || size <= 0) return "unsatisfiable";
	if (rawStart === "") {
		const length = Number(rawEnd);
		if (!Number.isFinite(length) || length <= 0) return "unsatisfiable";
		return {
			start: Math.max(0, size - length),
			end: size - 1
		};
	}
	const start = Number(rawStart);
	if (!Number.isFinite(start) || start >= size) return "unsatisfiable";
	if (rawEnd === "") return {
		start,
		end: size - 1
	};
	const end = Number(rawEnd);
	if (!Number.isFinite(end) || end < start) return "invalid";
	return {
		start,
		end: Math.min(end, size - 1)
	};
}
//#endregion
//#region src/host/http-cache.ts
/**
* HTTP caching and content-encoding helpers, shared by every reader surface.
*
* Why this module exists: the reader is most often reached from a phone over a
* reverse SSH tunnel through vlab, so every byte that crosses the link is
* latency the reader feels, and every full re-download is latency paid again on
* the next visit. Two things therefore have to be right at the HTTP layer:
*
*   1. **Compression.** The Vite bundle is ~1.4 MB of JavaScript and ships
*      mostly identifiers and whitespace; brotli takes that down by ~70%.
*      Without it a cold open pulls megabytes over a metered link.
*   2. **Revalidation.** A hashed build asset never changes under its own name,
*      so it can be cached forever; a library PDF does change (annotations are
*      written back into it), so it must be revalidated — but cheaply, with a
*      304 rather than another full body.
*
* @module dsh-reader/host/http-cache
*/
const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress = promisify(zlib.gzip);
/**
* Types worth compressing: text and structured text only.
*
* Everything else the reader serves (png/jpg/webp/woff2/pdf/zip) is already
* compressed, so running it through brotli burns CPU for ~0% and can even grow
* the payload.
*/
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml|manifest)|image\/svg)/;
/** Brotli quality: 5 is the knee of the curve (near-max ratio, sane CPU). */
const BROTLI_QUALITY = 5;
/** gzip level: 6 trades a little ratio for noticeably less CPU than 9. */
const GZIP_LEVEL = 6;
/** How many compressed bodies to keep. The built UI is a handful of files. */
const COMPRESS_CACHE_MAX = 32;
/** Memoised compressed bodies, keyed by caller-supplied identity + encoding. */
const compressed = /* @__PURE__ */ new Map();
/** True when a response of this content type is worth compressing. */
function isCompressible(contentType) {
	return COMPRESSIBLE.test(contentType);
}
/**
* Pick the best encoding the client says it accepts.
*
* `br` wins when offered because it beats gzip by roughly 15-20% on JS. The
* match is deliberately loose (a plain substring test on the token): every
* real browser sends the token verbatim, and parsing `q=` weights would buy
* nothing here — there is no case where a client prefers gzip over brotli.
*
* @param acceptEncoding - raw `Accept-Encoding` header, if any.
* @returns the chosen encoding, or null to send identity.
*/
function negotiateEncoding(acceptEncoding) {
	if (acceptEncoding === void 0 || acceptEncoding === "") return null;
	const lower = acceptEncoding.toLowerCase();
	if (lower.includes("br")) return "br";
	if (lower.includes("gzip")) return "gzip";
	return null;
}
/**
* Compress one body, reusing the result for repeated requests of the same file.
*
* The cache key is the caller's responsibility and must change whenever the
* bytes change (path + mtime + size is the usual choice); a stale key would
* serve a stale body forever.
*
* @param key - identity of these bytes plus the encoding.
* @param body - uncompressed payload.
* @param encoding - encoding to produce.
* @returns the compressed payload.
*/
async function compressBody(key, body, encoding) {
	const cached = compressed.get(key);
	if (cached !== void 0) return cached;
	const out = encoding === "br" ? await brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } }) : await gzipCompress(body, { level: GZIP_LEVEL });
	if (compressed.size >= COMPRESS_CACHE_MAX) {
		const oldest = compressed.keys().next();
		if (!oldest.done) compressed.delete(oldest.value);
	}
	compressed.set(key, out);
	return out;
}
/**
* Strong ETag for a file, derived from the stat the caller already has.
*
* Deliberately not a content hash: the reader stats every file it serves
* anyway (the size is needed for `Content-Length`), so size+mtime costs zero
* extra I/O. It is strong rather than weak because it changes whenever the
* bytes do — annotation write-back replaces the file and bumps mtime.
*
* @param size - file size in bytes.
* @param mtimeMs - modification time in milliseconds.
*/
function etagOf(size, mtimeMs) {
	return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}
/**
* Whether an `If-None-Match` header already covers this ETag.
*
* Handles the `*` wildcard and comma-separated lists, and tolerates the weak
* `W/` prefix that some proxies add.
*
* @param header - raw `If-None-Match` header, if any.
* @param etag - the ETag this response would carry.
*/
function ifNoneMatchHits(header, etag) {
	if (header === void 0) return false;
	const trimmed = header.trim();
	if (trimmed === "*") return true;
	const bare = (value) => value.trim().replace(/^W\//, "");
	const wanted = bare(etag);
	return trimmed.split(",").some((part) => bare(part) === wanted);
}
/**
* `Cache-Control` for one served path.
*
* Vite emits content-hashed names under `assets/` (`index-DUKHhPpN.js`), so a
* given URL can never change meaning: those get a year and `immutable`, which
* is what makes a second visit cost no asset bytes at all. The entry document
* must stay revalidated, because it is the thing that points at the new hashed
* names after an upgrade.
*
* @param urlPath - request path within the surface being served.
*/
function cacheControlFor(urlPath) {
	return isHashedAssetPath(urlPath) ? "public, max-age=31536000, immutable" : "no-cache";
}
/**
* True for build output whose name carries a content hash.
*
* Matches the `-<8+ base64ish chars>.<ext>` shape Vite produces, so a
* hand-written `web/assets/logo.png` keeps revalidating instead of being
* cached forever under a name that never changes.
*
* @param urlPath - request path.
*/
function isHashedAssetPath(urlPath) {
	return /\/assets\/[^/]*-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(urlPath);
}
//#endregion
//#region src/host/routes.ts
const OK = (value) => ({
	ok: true,
	value
});
const FAIL = (error) => ({
	ok: false,
	error
});
/** Structural request failure (never a workspace fault). */
const BAD_REQUEST = {
	code: "internal",
	message: "malformed request"
};
/** Loopback trust fence (same judgment as dsh-aionui-panel / dsh-ssh). */
function isLoopbackRequest(request) {
	const address = request.socket.remoteAddress;
	if (address !== "127.0.0.1" && address !== "::1" && address !== "::ffff:127.0.0.1") return false;
	const host = request.headers.host;
	if (typeof host !== "string") return false;
	let hostUrl;
	try {
		hostUrl = new URL(`http://${host}`);
	} catch {
		return false;
	}
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = request.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
/** Write the shared non-loopback rejection. */
function forbidden(res) {
	res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify({ error: "forbidden: loopback-only" }));
}
/** Write one JSON envelope response. */
function json(res, envelope, status = 200) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(envelope));
}
/**
* Serve one library file's bytes, honouring a single `Range` request.
*
* Streaming instead of buffering is what makes a large paper usable over a slow
* link: PDF.js opens by fetching the trailer/xref near the end, then only the
* objects for the pages it is about to draw — so a 30 MB paper costs a few
* hundred KB to show page 1, rather than 30 MB before anything appears.
*
* `accept-ranges: bytes` is what makes PDF.js pick its ranged loader at all;
* without that header it silently falls back to downloading everything.
*
* @param req - the request; only its `Range` header is consulted.
* @param res - response to write.
* @param file - gate-checked path plus the size and content type to advertise.
*/
function serveFileBytes(req, res, file) {
	const etag = etagOf(file.size, file.mtimeMs);
	const base = {
		"content-type": file.mime,
		"cache-control": "no-cache",
		"x-content-type-options": "nosniff",
		"accept-ranges": "bytes",
		etag,
		"last-modified": new Date(file.mtimeMs).toUTCString()
	};
	if (req.headers.range === void 0 && ifNoneMatchHits(req.headers["if-none-match"], etag)) {
		res.writeHead(304, base);
		res.end();
		return;
	}
	const verdict = parseByteRange(req.headers.range, file.size);
	if (verdict === "unsatisfiable") {
		res.writeHead(416, {
			...base,
			"content-range": `bytes */${file.size}`
		});
		res.end();
		return;
	}
	const range = typeof verdict === "object" ? verdict : null;
	if (range === null) res.writeHead(200, {
		...base,
		"content-length": file.size
	});
	else res.writeHead(206, {
		...base,
		"content-length": range.end - range.start + 1,
		"content-range": `bytes ${range.start}-${range.end}/${file.size}`
	});
	const stream = range === null ? createReadStream(file.path) : createReadStream(file.path, {
		start: range.start,
		end: range.end
	});
	stream.on("error", () => {
		if (!res.headersSent) res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
		res.end();
	});
	res.on("close", () => {
		stream.destroy();
	});
	stream.pipe(res);
}
/** Read a JSON request body into an unknown value; null when unparseable. */
async function readJsonBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		chunks.push(buffer);
		total += buffer.length;
		if (total > 1 << 20) return null;
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === "") return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
/** Extract a required string field from a JSON object payload. */
function strField$1(payload, key) {
	if (typeof payload !== "object" || payload === null) return null;
	const value = payload[key];
	return typeof value === "string" && value !== "" ? value : null;
}
/** Extract a string field, accepting the empty string as a value. */
function strOrEmpty(payload, key) {
	if (typeof payload !== "object" || payload === null) return null;
	const value = payload[key];
	return typeof value === "string" ? value : null;
}
/**
* Extract an optional reasoning-effort id ('low' / 'medium' / …).
*
* The value is opaque to the reader but flows straight into the LLM runtime's
* `ReasoningEffortId` brand, so anything that is not a plain short token is
* dropped instead of being forwarded (a junk/empty effort makes the school
* gateway answer 400).
*/
function effortField(payload) {
	const raw = strOrEmpty(payload, "reasoningEffort");
	if (raw === null || raw === "") return void 0;
	return /^[A-Za-z0-9._:-]{1,32}$/.test(raw) ? raw : void 0;
}
/** Default rescue-round cap: one finer recall rung each (medium → strict). */
const DEFAULT_RECOMMEND_ROUNDS = 2;
/** Default funnel mouth (one arXiv call, ~6s, no model spend). */
const DEFAULT_RECOMMEND_POOL = 1e3;
/**
* Validate one /recommend payload into a `RecommendConfig`.
*
* Split out of the route body because two entry points now share it: the legacy
* one-shot SSE route and the background job route. A validation tweak that
* reached only one of them would make the same search behave differently
* depending on which button started it.
*/
/**
* Validate one AI-generation payload.
*
* Shared by the legacy connection-bound `/ask` and the background
* `/ask/start`, so the two paths cannot drift apart in what they accept.
*/
function parseAskRequest(payload) {
	const provider = strField$1(payload, "provider");
	const model = strField$1(payload, "model");
	const mode = strField$1(payload, "mode");
	const text = strOrEmpty(payload, "text");
	if (provider === null || model === null || mode === null || text === null) return {
		ok: false,
		error: BAD_REQUEST
	};
	if (mode !== "translate" && mode !== "elaborate" && mode !== "question" && mode !== "template" && mode !== "define") return {
		ok: false,
		error: BAD_REQUEST
	};
	const scopeField = strField$1(payload, "scope");
	const scope = scopeField === "page" || scopeField === "range" || scopeField === "full" || scopeField === "selection" ? scopeField : void 0;
	const templateField = strField$1(payload, "template");
	const template = templateField !== null && (templateField === "background" || templateField === "motivation" || templateField === "progress" || templateField === "method" || templateField === "experiment" || templateField === "contribution" || templateField === "limitation" || templateField === "insight" || templateField === "survey_background" || templateField === "survey_scope" || templateField === "survey_taxonomy" || templateField === "survey_lineage" || templateField === "survey_comparison" || templateField === "survey_trends" || templateField === "survey_challenges" || templateField === "survey_gap" || templateField === "survey_insight") ? templateField : void 0;
	if (mode === "template" && template === void 0) return {
		ok: false,
		error: BAD_REQUEST
	};
	const record = typeof payload === "object" && payload !== null ? payload : {};
	const history = (Array.isArray(record.history) ? record.history : []).filter((item) => {
		if (typeof item !== "object" || item === null) return false;
		const turn = item;
		return (turn.role === "user" || turn.role === "assistant") && typeof turn.content === "string" && turn.content !== "";
	});
	return {
		ok: true,
		value: {
			provider,
			model,
			mode,
			text,
			targetLang: strField$1(payload, "targetLang") === "en" ? "en" : "zh",
			question: strOrEmpty(payload, "question") ?? void 0,
			scope,
			template,
			reasoningEffort: strOrEmpty(payload, "reasoningEffort") ?? void 0,
			history
		}
	};
}
/**
* Validate one background-run request: the generation plus the slot it owns and
* the document it belongs to.
*
* The owner ids come from the client (it mints the thread and turn ids), so the
* host never has to guess which conversation a run belongs to.
*/
function parseAskStart(payload) {
	const record = typeof payload === "object" && payload !== null ? payload : {};
	const parsed = parseAskRequest(record.request);
	if (!parsed.ok) return parsed;
	const cwd = strField$1(payload, "cwd");
	const pdf = strField$1(payload, "pdf");
	if (cwd === null || pdf === null) return {
		ok: false,
		error: BAD_REQUEST
	};
	const ownerRaw = typeof record.owner === "object" && record.owner !== null ? record.owner : {};
	if (ownerRaw.tab === "ask") {
		const threadId = typeof ownerRaw.threadId === "string" ? ownerRaw.threadId : "";
		const answerTurnId = typeof ownerRaw.answerTurnId === "string" ? ownerRaw.answerTurnId : "";
		if (threadId === "" || answerTurnId === "") return {
			ok: false,
			error: BAD_REQUEST
		};
		return {
			ok: true,
			value: {
				cwd,
				pdf,
				owner: {
					tab: "ask",
					threadId,
					answerTurnId
				},
				request: parsed.value
			}
		};
	}
	if (ownerRaw.tab === "single") {
		const kind = ownerRaw.kind;
		if (kind !== "translate" && kind !== "template" && kind !== "summarize") return {
			ok: false,
			error: BAD_REQUEST
		};
		return {
			ok: true,
			value: {
				cwd,
				pdf,
				owner: {
					tab: "single",
					kind
				},
				request: parsed.value
			}
		};
	}
	return {
		ok: false,
		error: BAD_REQUEST
	};
}
/**
* Validate one summarize-job request.
*
* Unlike `/ask/start` the generation parameters ARE top-level here: the host
* builds the prompt from the PDF's annotations, so the client only names the
* document (and the model to use for it).
*/
function parseSummarizeStart(payload) {
	const cwd = strField$1(payload, "cwd");
	const pdf = strField$1(payload, "pdf");
	const provider = strField$1(payload, "provider");
	const model = strField$1(payload, "model");
	if (cwd === null || pdf === null || provider === null || model === null) return {
		ok: false,
		error: BAD_REQUEST
	};
	const effort = strOrEmpty(payload, "reasoningEffort");
	return {
		ok: true,
		value: {
			cwd,
			pdf,
			provider,
			model,
			...effort !== null && effort !== "" ? { reasoningEffort: effort } : {}
		}
	};
}
/** One ask-job frame as an SSE event. */
function writeAskJobFrame(res, event) {
	res.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
}
/**
* Whether an ask-job frame keeps the SSE subscription open.
*
* Pure so the allow-list is testable: a progress frame (snapshot, answer
* delta, chain-of-thought, retry note) keeps the stream open, anything else
* (done / error / stopped) ends it.
*
* `reasoning` is progress, NOT terminal. When it was missing from this list
* (2026-10-26), the very first thinking chunk closed the SSE connection: the
* host job kept running to completion, but the panel — still `running` — was
* left staring at "已输出 4 字思考" with the clock ticking forever.
*/
function isAskJobProgressFrame(kind) {
	return kind === "text" || kind === "delta" || kind === "reasoning" || kind === "note";
}
function parseRecommendRequest(payload) {
	const cwdField = strField$1(payload, "cwd");
	const provider = strField$1(payload, "provider");
	const model = strField$1(payload, "model");
	const record = typeof payload === "object" && payload !== null ? payload : {};
	const raw = typeof record.config === "object" && record.config !== null ? record.config : {};
	const query = typeof raw.query === "string" ? raw.query : "";
	if (cwdField === null || provider === null || model === null || query === "") return {
		ok: false,
		error: BAD_REQUEST
	};
	const sources = Array.isArray(raw.sources) ? raw.sources.filter((s) => typeof s === "string") : ["arxiv"];
	const categories = Array.isArray(raw.categories) ? raw.categories.filter((s) => typeof s === "string") : [];
	const timeWindowDays = typeof raw.timeWindowDays === "number" && raw.timeWindowDays >= 0 ? raw.timeWindowDays : 90;
	const showCount = typeof raw.showCount === "number" && raw.showCount >= 1 && raw.showCount <= 30 ? raw.showCount : 12;
	const autoTranslate = raw.autoTranslate === false ? false : true;
	const phrases = Array.isArray(raw.phrases) ? raw.phrases.filter((p) => typeof p === "string" && p.trim() !== "") : [];
	const exclude = Array.isArray(raw.exclude) ? raw.exclude.filter((word) => typeof word === "string" && word.trim() !== "") : [];
	const bias = raw.bias === "recent" || raw.bias === "classic" ? raw.bias : "balanced";
	const maxRounds = typeof raw.maxRounds === "number" && raw.maxRounds >= 1 && raw.maxRounds <= 4 ? raw.maxRounds : DEFAULT_RECOMMEND_ROUNDS;
	const poolSize = typeof raw.poolSize === "number" && raw.poolSize >= 100 && raw.poolSize <= 2e3 ? raw.poolSize : DEFAULT_RECOMMEND_POOL;
	const supplementTarget = typeof raw.supplementTarget === "number" && raw.supplementTarget >= 1 ? Math.min(raw.supplementTarget, 30) : Math.min(showCount, 12);
	const mode = raw.mode === "precise" ? "precise" : "search";
	const anchor = raw.anchor === false && mode === "precise" ? false : true;
	const richReasons = raw.richReasons === true;
	const seedTitles = normalizeSeedTitles(raw.seedTitles);
	const similarRaw = typeof raw.similarTo === "object" && raw.similarTo !== null ? raw.similarTo : {};
	const similarId = typeof similarRaw.id === "string" ? similarRaw.id.trim().slice(0, 200) : "";
	const similarTitle = typeof similarRaw.title === "string" ? similarRaw.title.trim().slice(0, 500) : "";
	const similarTo = similarId !== "" ? {
		id: similarId,
		title: similarTitle
	} : void 0;
	return {
		ok: true,
		value: {
			cwd: cwdField,
			provider,
			model,
			config: {
				query,
				sources,
				categories,
				timeWindowDays,
				showCount,
				autoTranslate,
				phrases,
				exclude,
				bias,
				maxRounds,
				poolSize,
				supplementTarget,
				mode,
				...mode === "precise" ? { anchor } : {},
				...richReasons ? { richReasons: true } : {},
				...seedTitles.length > 0 ? { seedTitles } : {},
				...similarTo !== void 0 ? { similarTo } : {}
			}
		}
	};
}
/**
* Read the `papers` array of a download request into typed picks.
*
* Shared by the one-shot and background routes so both accept exactly the same
* shape (a validation tweak that reached only one of them would make the same
* click behave differently depending on which route the build used).
*/
function parsePicks(payload) {
	const raw = (typeof payload === "object" && payload !== null ? payload : {}).papers;
	if (!Array.isArray(raw)) return null;
	return raw.filter((item) => typeof item === "object" && item !== null && typeof item.pdfUrl === "string").map((item) => ({
		id: String(item.id ?? ""),
		source: String(item.source ?? ""),
		title: String(item.title ?? ""),
		authors: String(item.authors ?? ""),
		published: String(item.published ?? ""),
		url: String(item.url ?? ""),
		pdfUrl: String(item.pdfUrl ?? "")
	}));
}
/** Write one job event as an SSE frame (the client parses `event:`/`data:`). */
function writeJobFrame(res, event) {
	res.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
}
/** In-memory cache of the pdf.js worker bytes (lazy, loaded once). */
let workerBytes;
/** ETag for the cached worker, derived from the same stat that loaded it. */
let workerEtag;
/** Resolve and load the pdf.js module worker (null when unavailable). */
async function loadPdfWorker() {
	if (workerBytes !== void 0) return workerBytes;
	try {
		const workerPath = createRequire(import.meta.url).resolve("pdfjs-dist/build/pdf.worker.min.mjs");
		const [buffer, info] = await Promise.all([readFile(workerPath), stat(workerPath)]);
		workerBytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		workerEtag = etagOf(info.size, info.mtimeMs);
	} catch {
		workerBytes = null;
	}
	return workerBytes;
}
/** Reject asset names that could escape the pdfjs-dist directory. */
function isSafeAssetName(name) {
	return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}
/**
* Read one pdf.js asset file (CMap or standard font) from the package root.
* The browser bundle loses pdf.js's `import.meta.url` asset defaults, so the
* host must serve them explicitly; without CMaps, CJK / symbol-encoded PDFs
* render with missing glyphs.
*/
async function loadPdfAsset(dir, name) {
	if (!isSafeAssetName(name)) return null;
	try {
		const require = createRequire(import.meta.url);
		const packageRoot = path.dirname(require.resolve("pdfjs-dist/package.json"));
		const buffer = await readFile(path.join(packageRoot, dir, name));
		return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	} catch {
		return null;
	}
}
/**
* Build the `/dsh-reader/*` request handler for one library + notes + llm +
* annotate + ocr service instance.
*
* The handler is host-neutral: it takes plain Node request/response objects and
* every path it answers is already prefixed with `/dsh-reader`, so a host only
* has to decide *where* to serve it (the dsh adapter registers it on the shared
* webserver; the standalone server hands it to `http.createServer`).
*
* @param library - the gated library filesystem service.
* @param notes - the gated summary service.
* @param llm - the model service for the AI sidebar.
* @param annotate - the in-place PDF annotation service.
* @param ocr - the region-recognition service (vision models).
* @param search - the whole-library content search service.
* @param recommend - the article recommender (fetch/rank/download into tmp/).
* @param recommendJobs - the background “find papers” run registry (a run must
*   outlive the browser connection that started it).
* @param progress - the per-workspace reading-progress store.
* @param review - the review-index service behind 评价.md / 待读清单.md upkeep.
* @param askJobs - the background AI-generation registry (a run must outlive the
*   browser connection that started it).
* @param rebuild - the build-alignment controller behind the toolbar button.
* @returns the request handler.
*/
function createReaderHandler(library, notes, llm, annotate, text, files, outline, ocr, search, recommend, recommendJobs, references, citations, citedBy, knowledge, glossary, progress, readtime, researchMap, researchTagging, researchSuggest, institutional, chats, review, askJobs, lookup, rebuild) {
	const handler = async (req, res) => {
		if (!isLoopbackRequest(req)) {
			forbidden(res);
			return;
		}
		const url = new URL(req.url ?? "/", "http://x");
		const pathname = url.pathname;
		const cwd = url.searchParams.get("cwd");
		const path = url.searchParams.get("path");
		const pdf = url.searchParams.get("pdf");
		if (req.method === "GET") {
			if (pathname === "/dsh-reader/pdf-worker") {
				const bytes = await loadPdfWorker();
				if (bytes === null) {
					res.writeHead(404);
					res.end();
					return;
				}
				const etag = workerEtag ?? etagOf(bytes.byteLength, 0);
				const validators = {
					"cache-control": "no-cache",
					etag,
					"x-content-type-options": "nosniff",
					vary: "accept-encoding"
				};
				if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
					res.writeHead(304, validators);
					res.end();
					return;
				}
				const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
				const encoding = negotiateEncoding(req.headers["accept-encoding"]);
				if (encoding === null) {
					res.writeHead(200, {
						...validators,
						"content-type": "text/javascript; charset=utf-8",
						"content-length": body.byteLength
					});
					res.end(body);
					return;
				}
				const packed = await compressBody(`pdf-worker\0${etag}\0${encoding}`, body, encoding);
				res.writeHead(200, {
					...validators,
					"content-type": "text/javascript; charset=utf-8",
					"content-encoding": encoding,
					"content-length": packed.byteLength
				});
				res.end(packed);
				return;
			}
			if (pathname.startsWith("/dsh-reader/assets/")) {
				const match = /^\/dsh-reader\/assets\/(cmaps|standard_fonts)\/([^/]+)$/.exec(pathname);
				if (match === null) {
					res.writeHead(404);
					res.end();
					return;
				}
				const bytes = await loadPdfAsset(match[1], match[2]);
				if (bytes === null) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-type": "application/octet-stream",
					"content-length": bytes.byteLength,
					"cache-control": "public, max-age=86400",
					"x-content-type-options": "nosniff"
				});
				res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
				return;
			}
			if (pathname === "/dsh-reader/list") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await library.list(cwd, path ?? "");
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/file") {
				if (cwd === null || cwd === "" || path === null || path === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const opened = await library.openFile(cwd, path);
				if (!opened.ok) {
					const status = opened.error.code === "path-outside-root" || opened.error.code === "is-directory" ? 403 : 404;
					json(res, FAIL(opened.error), status);
					return;
				}
				serveFileBytes(req, res, opened.value);
				return;
			}
			if (pathname === "/dsh-reader/annotations") {
				if (cwd === null || cwd === "" || pdf === null || pdf === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await annotate.list(cwd, pdf);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/models") {
				const models = await llm.listModels();
				json(res, OK(models));
				return;
			}
			if (pathname === "/dsh-reader/text") {
				const file = url.searchParams.get("pdf") ?? url.searchParams.get("path");
				if (cwd === null || cwd === "" || file === null || file === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const from = Number(url.searchParams.get("from") ?? "");
				const to = Number(url.searchParams.get("to") ?? "");
				if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await text.extract(cwd, file, from, to);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/outline-auto") {
				if (cwd === null || cwd === "" || pdf === null || pdf === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await outline.auto(cwd, pdf);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/references") {
				if (cwd === null || cwd === "" || pdf === null || pdf === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await references.extract(cwd, pdf);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/progress") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const items = await progress.list(cwd);
				json(res, OK(items));
				return;
			}
			if (pathname === "/dsh-reader/readtime") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const records = await readtime.list(cwd);
				json(res, OK({ records }));
				return;
			}
			if (pathname === "/dsh-reader/rebuild") {
				json(res, OK(await rebuild.status()));
				return;
			}
			if (pathname === "/dsh-reader/research-map") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const map = await researchMap.load(cwd);
				json(res, OK({ map }));
				return;
			}
			if (pathname === "/dsh-reader/research-suggest/worklist") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const rels = await researchSuggest.worklist(cwd);
				json(res, OK({ rels }));
				return;
			}
			if (pathname === "/dsh-reader/research-tagging/jobs") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const jobs = await researchTagging.list(cwd);
				json(res, OK({ jobs }));
				return;
			}
			if (pathname === "/dsh-reader/kb") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await knowledge.collect(cwd);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/glossary") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const items = await glossary.list(cwd);
				json(res, OK(items));
				return;
			}
			if (pathname === "/dsh-reader/chats") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const id = url.searchParams.get("id");
				if (id !== null && id !== "") {
					const thread = await chats.get(cwd, id);
					json(res, OK({ thread }));
					return;
				}
				const threads = await chats.list(cwd, pdf !== null && pdf !== "" ? pdf : void 0);
				json(res, OK({ threads }));
				return;
			}
			if (pathname === "/dsh-reader/citations") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await citations.build(cwd);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/cited-by") {
				if (cwd === null || cwd === "" || pdf === null || pdf === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await citedBy.library(cwd, pdf);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/cited-by/online") {
				if (cwd === null || cwd === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const title = url.searchParams.get("title") ?? "";
				if (title.trim() === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await citedBy.online(cwd, title);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			res.writeHead(404);
			res.end();
			return;
		}
		if (req.method === "POST") {
			if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
				json(res, FAIL(BAD_REQUEST), 415);
				return;
			}
			const payload = await readJsonBody(req);
			if (payload === null) {
				json(res, FAIL(BAD_REQUEST));
				return;
			}
			if (pathname === "/dsh-reader/annotate") {
				const cwdField = strField$1(payload, "cwd");
				const pdfField = strField$1(payload, "pdf");
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const page = typeof record.page === "number" ? record.page : 0;
				const kind = record.kind === "underline" || record.kind === "comment" ? record.kind : "highlight";
				const id = typeof record.id === "string" && record.id !== "" ? record.id : `a-${Date.now()}`;
				const rect = Array.isArray(record.rect) && record.rect.length === 4 && record.rect.every((n) => typeof n === "number") ? [
					record.rect[0],
					record.rect[1],
					record.rect[2],
					record.rect[3]
				] : [
					0,
					0,
					0,
					0
				];
				const quadpoints = Array.isArray(record.quadpoints) ? record.quadpoints.filter((n) => typeof n === "number") : void 0;
				const comment = typeof record.comment === "string" ? record.comment : void 0;
				const quote = typeof record.quote === "string" ? record.quote : void 0;
				const color = typeof record.color === "string" ? record.color : void 0;
				if (cwdField === null || pdfField === null || page < 1) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await annotate.add(cwdField, pdfField, {
					page,
					kind,
					id,
					rect,
					quadpoints,
					comment,
					quote,
					color
				});
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/unannotate") {
				const cwdField = strField$1(payload, "cwd");
				const pdfField = strField$1(payload, "pdf");
				const id = strField$1(payload, "id");
				if (cwdField === null || pdfField === null || id === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await annotate.remove(cwdField, pdfField, id);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/update") {
				const cwdField = strField$1(payload, "cwd");
				const pdfField = strField$1(payload, "pdf");
				const id = strField$1(payload, "id");
				const content = strOrEmpty(payload, "contents");
				if (cwdField === null || pdfField === null || id === null || content === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await annotate.update(cwdField, pdfField, id, content);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/export") {
				const cwdField = strField$1(payload, "cwd");
				const pdfField = strField$1(payload, "pdf");
				if (cwdField === null || pdfField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const listResult = await annotate.list(cwdField, pdfField);
				if (!listResult.ok) {
					json(res, FAIL(listResult.error));
					return;
				}
				const markdown = buildAnnotationsMarkdown(pdfField.split("/").pop() ?? pdfField, listResult.value);
				const saved = await notes.writeExport(cwdField, pdfField, markdown);
				json(res, saved.ok ? OK(saved.value) : FAIL(saved.error));
				return;
			}
			if (pathname === "/dsh-reader/progress") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const statusField = record.status;
				const status = statusField === "todo" || statusField === "reading" || statusField === "done" ? statusField : void 0;
				const starred = typeof record.starred === "boolean" ? record.starred : void 0;
				const page = typeof record.page === "number" && Number.isFinite(record.page) && record.page >= 0 ? record.page : void 0;
				const backlog = typeof record.backlog === "boolean" ? record.backlog : void 0;
				if (cwdField === null || rel === null || status === void 0 && starred === void 0 && page === void 0 && backlog === void 0) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const updated = await progress.upsert(cwdField, rel, {
					status,
					starred,
					page,
					backlog
				});
				json(res, updated === null ? FAIL(BAD_REQUEST) : OK(updated));
				return;
			}
			if (pathname === "/dsh-reader/readtime") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				const date = strField$1(payload, "date");
				const ms = typeof payload === "object" && payload !== null ? payload.ms : void 0;
				if (cwdField === null || rel === null || date === null || typeof ms !== "number" || !Number.isFinite(ms)) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = await readtime.add(cwdField, rel, date, ms);
				json(res, record === null ? FAIL(BAD_REQUEST) : OK(record));
				return;
			}
			if (pathname === "/dsh-reader/rebuild") {
				const result = await rebuild.start();
				json(res, OK(result));
				return;
			}
			if (pathname === "/dsh-reader/research-map") {
				const cwdField = strField$1(payload, "cwd");
				const mapPayload = typeof payload === "object" && payload !== null ? payload.map : void 0;
				if (cwdField === null || mapPayload === void 0) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const map = await researchMap.replace(cwdField, mapPayload);
				json(res, map === null ? FAIL(BAD_REQUEST) : OK({ map }));
				return;
			}
			if (pathname === "/dsh-reader/research-map/report") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await researchMap.writeWeeklyReport(cwdField, readtime);
				json(res, result.ok ? OK({ file: result.file }) : FAIL({
					code: "internal",
					message: result.message
				}), result.ok ? 200 : 500);
				return;
			}
			if (pathname === "/dsh-reader/research-tagging/start") {
				const cwdField = strField$1(payload, "cwd");
				const provider = strField$1(payload, "provider");
				const model = strField$1(payload, "model");
				if (cwdField === null || provider === null || model === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const job = await researchTagging.start(cwdField, provider, model);
				json(res, OK({ job }));
				return;
			}
			if (pathname === "/dsh-reader/research-tagging/stop") {
				const cwdField = strField$1(payload, "cwd");
				const jobId = strField$1(payload, "jobId");
				if (cwdField === null || jobId === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const stopped = researchTagging.stop(cwdField, jobId);
				json(res, OK({ stopped }));
				return;
			}
			if (pathname === "/dsh-reader/research-suggest") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				if (cwdField === null || rel === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const provider = typeof record.provider === "string" ? record.provider : void 0;
				const model = typeof record.model === "string" ? record.model : void 0;
				const attempt = record.attempt !== false;
				const suggestion = await researchSuggest.suggestFor(cwdField, rel, {
					attempt,
					...provider !== void 0 ? { provider } : {},
					...model !== void 0 ? { model } : {}
				});
				json(res, OK({ suggestion }));
				return;
			}
			if (pathname === "/dsh-reader/research-suggest/batch") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const rawRels = Array.isArray(record.rels) ? record.rels.filter((r) => typeof r === "string") : [];
				const rels = rawRels.length > 0 ? rawRels : await researchSuggest.worklist(cwdField);
				const provider = typeof record.provider === "string" ? record.provider : void 0;
				const model = typeof record.model === "string" ? record.model : void 0;
				const suggestions = await researchSuggest.suggestMany(cwdField, rels.slice(0, 40), {
					...provider !== void 0 ? { provider } : {},
					...model !== void 0 ? { model } : {}
				});
				json(res, OK({ suggestions }));
				return;
			}
			if (pathname === "/dsh-reader/research-suggest/record") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				const accepted = (typeof payload === "object" && payload !== null ? payload : {}).accepted;
				if (cwdField === null || rel === null || typeof accepted !== "boolean") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const memory = await researchSuggest.record(cwdField, rel, accepted);
				json(res, OK({ memory }));
				return;
			}
			if (pathname === "/dsh-reader/research-map/question") {
				const cwdField = strField$1(payload, "cwd");
				const anchor = strField$1(payload, "anchor");
				const text = strField$1(payload, "text");
				if (cwdField === null || anchor === null || text === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const today = /* @__PURE__ */ new Date();
				const pad = (n) => String(n).padStart(2, "0");
				const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
				const added = await researchMap.addQuestion(cwdField, anchor, text, day);
				json(res, added === null ? FAIL(BAD_REQUEST) : OK(added));
				return;
			}
			if (pathname === "/dsh-reader/research-map/tag") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				const questionId = strField$1(payload, "questionId");
				const stance = strField$1(payload, "stance");
				const source = strField$1(payload, "source");
				if (cwdField === null || rel === null || questionId === null || stance === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				if (stance !== "supports" && stance !== "borrows" && stance !== "background" && stance !== "challenges") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const tagSource = source === "manual" ? "manual" : "auto";
				const map = await researchMap.tag(cwdField, rel, questionId, stance, tagSource);
				json(res, map === null ? FAIL(BAD_REQUEST) : OK({ map }));
				return;
			}
			if (pathname === "/dsh-reader/ask") {
				const parsed = parseAskRequest(payload);
				if (!parsed.ok) {
					json(res, FAIL(parsed.error), 400);
					return;
				}
				const request = parsed.value;
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const abort = new AbortController();
				const onClientClose = () => {
					if (!abort.signal.aborted) abort.abort();
				};
				req.on("close", onClientClose);
				res.on("close", onClientClose);
				try {
					for await (const delta of llm.streamAsk(request, abort.signal, (note) => {
						if (!abort.signal.aborted) res.write(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
					}, (text) => {
						if (!abort.signal.aborted) res.write(`event: reasoning\ndata: ${JSON.stringify({ text })}\n\n`);
					})) res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
					res.write("event: done\ndata: {}\n\n");
				} catch (error) {
					if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
				}
				res.end();
				return;
			}
			if (pathname === "/dsh-reader/ask/start") {
				const parsed = parseAskStart(payload);
				if (!parsed.ok) {
					json(res, FAIL(parsed.error), 400);
					return;
				}
				json(res, OK({ job: await askJobs.start(parsed.value) }));
				return;
			}
			if (pathname === "/dsh-reader/ask/stream") {
				const jobId = strField$1(payload, "jobId");
				if (jobId === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const stream = {
					closed: false,
					unsubscribe: null
				};
				const endStream = () => {
					if (stream.closed) return;
					stream.closed = true;
					stream.unsubscribe?.();
					res.end();
				};
				const unsubscribe = askJobs.subscribe(jobId, (event) => {
					if (stream.closed) return;
					writeAskJobFrame(res, event);
					if (!isAskJobProgressFrame(event.kind)) endStream();
				});
				if (unsubscribe === null) {
					res.write(`event: error\ndata: ${JSON.stringify({
						kind: "error",
						message: "unknown job"
					})}\n\n`);
					res.end();
					return;
				}
				stream.unsubscribe = unsubscribe;
				req.on("close", endStream);
				res.on("close", endStream);
				if (stream.closed) unsubscribe();
				return;
			}
			if (pathname === "/dsh-reader/ask/jobs") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				json(res, OK({ jobs: askJobs.list(cwdField) }));
				return;
			}
			if (pathname === "/dsh-reader/ask/stop") {
				const jobId = strField$1(payload, "jobId");
				if (jobId === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				json(res, OK({ stopped: askJobs.stop(jobId) }));
				return;
			}
			if (pathname === "/dsh-reader/summarize/start") {
				const parsed = parseSummarizeStart(payload);
				if (!parsed.ok) {
					json(res, FAIL(parsed.error), 400);
					return;
				}
				const { cwd: cwdField, pdf: pdfField, provider, model, reasoningEffort } = parsed.value;
				const listResult = await annotate.list(cwdField, pdfField);
				if (!listResult.ok) {
					json(res, FAIL(listResult.error));
					return;
				}
				if (listResult.value.length === 0) {
					json(res, FAIL({
						code: "not-found",
						message: "no annotations to summarize"
					}), 400);
					return;
				}
				const notesText = listResult.value.map((annotation) => {
					const label = annotation.kind === "highlight" ? "高亮" : annotation.kind === "underline" ? "划线" : "注释";
					return `P${annotation.page} [${label}]${annotation.comment !== void 0 ? ` ${annotation.comment}` : ""}`;
				}).join("\n");
				const job = await askJobs.start({
					cwd: cwdField,
					pdf: pdfField,
					owner: {
						tab: "single",
						kind: "summarize"
					},
					request: {
						provider,
						model,
						mode: "summarize",
						text: notesText,
						...reasoningEffort !== void 0 ? { reasoningEffort } : {}
					}
				});
				json(res, OK({ job }));
				return;
			}
			if (pathname === "/dsh-reader/summarize") {
				const cwdField = strField$1(payload, "cwd");
				const pdfField = strField$1(payload, "pdf");
				const provider = strField$1(payload, "provider");
				const model = strField$1(payload, "model");
				if (cwdField === null || pdfField === null || provider === null || model === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const listResult = await annotate.list(cwdField, pdfField);
				if (!listResult.ok) {
					json(res, FAIL(listResult.error));
					return;
				}
				if (listResult.value.length === 0) {
					res.writeHead(200, {
						"content-type": "text/event-stream; charset=utf-8",
						"cache-control": "no-cache",
						connection: "keep-alive"
					});
					res.write("event: error\ndata: {\"message\":\"no annotations to summarize\"}\n\n");
					res.end();
					return;
				}
				const request = {
					provider,
					model,
					mode: "summarize",
					text: listResult.value.map((annotation) => {
						const label = annotation.kind === "highlight" ? "高亮" : annotation.kind === "underline" ? "划线" : "注释";
						return `P${annotation.page} [${label}]${annotation.comment !== void 0 ? ` ${annotation.comment}` : ""}`;
					}).join("\n"),
					reasoningEffort: strOrEmpty(payload, "reasoningEffort") ?? void 0
				};
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				let summary = "";
				try {
					for await (const delta of llm.streamAsk(request, void 0, (note) => {
						res.write(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
					}, (text) => {
						res.write(`event: reasoning\ndata: ${JSON.stringify({ text })}\n\n`);
					})) {
						summary += delta;
						res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
					}
					const saved = await notes.writeSummary(cwdField, pdfField, summary.trim());
					if (saved.ok) res.write(`event: done\ndata: ${JSON.stringify({ file: saved.value.file })}\n\n`);
					else res.write("event: error\ndata: {\"message\":\"summary generated but write failed\"}\n\n");
				} catch (error) {
					res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
				}
				res.end();
				return;
			}
			if (pathname === "/dsh-reader/move") {
				const cwdField = strField$1(payload, "cwd");
				const src = strField$1(payload, "src");
				const dst = strField$1(payload, "dst");
				if (cwdField === null || src === null || dst === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.move(cwdField, src, dst);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/copy") {
				const cwdField = strField$1(payload, "cwd");
				const src = strField$1(payload, "src");
				const dst = strField$1(payload, "dst");
				if (cwdField === null || src === null || dst === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.copy(cwdField, src, dst);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/review/sync") {
				const cwdField = strField$1(payload, "cwd");
				const dir = strOrEmpty(payload, "dir") ?? "";
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await review.syncDirectory(cwdField, dir);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/remove") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				if (cwdField === null || rel === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.remove(cwdField, rel);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/promote") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				if (cwdField === null || rel === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.promote(cwdField, rel);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/expunge") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				if (cwdField === null || rel === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.expunge(cwdField, rel);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/write") {
				const cwdField = strField$1(payload, "cwd");
				const rel = strField$1(payload, "rel");
				const content = strOrEmpty(payload, "content");
				if (cwdField === null || rel === null || content === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await files.writeText(cwdField, rel, content);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/ocr") {
				const task = typeof payload === "object" && payload !== null ? payload : {};
				const taskValue = task.task === "formula" || task.task === "content" ? task.task : null;
				const image = strField$1(payload, "image");
				const model = strOrEmpty(payload, "model");
				if (taskValue === null || image === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				try {
					const result = await ocr.recognize(image, taskValue, model ?? void 0);
					json(res, OK(result));
				} catch (error) {
					json(res, FAIL({
						code: "internal",
						message: String(error)
					}));
				}
				return;
			}
			if (pathname === "/dsh-reader/search") {
				const cwdField = strField$1(payload, "cwd");
				const query = strOrEmpty(payload, "query");
				const provider = strField$1(payload, "provider");
				const model = strField$1(payload, "model");
				const useAi = (typeof payload === "object" && payload !== null ? payload : {}).useAi !== false;
				if (cwdField === null || query === null || provider === null || model === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const abort = new AbortController();
				const onClientClose = () => {
					if (!abort.signal.aborted) abort.abort();
				};
				req.on("close", onClientClose);
				res.on("close", onClientClose);
				try {
					const result = await search.search(cwdField, {
						query,
						useAi,
						provider,
						model,
						signal: abort.signal,
						onProgress: (frame) => {
							res.write(`event: progress\ndata: ${JSON.stringify(frame)}\n\n`);
						}
					});
					res.write(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
					res.write("event: done\ndata: {}\n\n");
				} catch (error) {
					if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
				}
				res.end();
				return;
			}
			if (pathname === "/dsh-reader/recommend/start") {
				const parsed = parseRecommendRequest(payload);
				if (!parsed.ok) {
					json(res, FAIL(parsed.error), 400);
					return;
				}
				const sessionId = strOrEmpty(payload, "sessionId") ?? "";
				const started = await recommendJobs.startSearch({
					cwd: parsed.value.cwd,
					sessionId,
					config: parsed.value.config,
					provider: parsed.value.provider,
					model: parsed.value.model,
					...effortField(payload) !== void 0 ? { reasoningEffort: effortField(payload) } : {}
				});
				if (!started.ok) {
					json(res, FAIL({
						code: "internal",
						message: started.message
					}));
					return;
				}
				json(res, OK({ job: started.job }));
				return;
			}
			if (pathname === "/dsh-reader/recommend/stream") {
				const jobId = strField$1(payload, "jobId");
				if (jobId === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const from = typeof payload.from === "number" ? payload.from : 0;
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const stream = {
					closed: false,
					unsubscribe: null
				};
				const endStream = () => {
					if (stream.closed) return;
					stream.closed = true;
					stream.unsubscribe?.();
					res.end();
				};
				const unsubscribe = recommendJobs.subscribe(jobId, from, (event) => {
					if (stream.closed) return;
					writeJobFrame(res, event);
					if (event.kind !== "progress") endStream();
				});
				if (unsubscribe === null) {
					res.write(`event: error\ndata: ${JSON.stringify({
						kind: "error",
						message: "unknown job"
					})}\n\n`);
					res.end();
					return;
				}
				stream.unsubscribe = unsubscribe;
				req.on("close", endStream);
				res.on("close", endStream);
				if (stream.closed) unsubscribe();
				return;
			}
			if (pathname === "/dsh-reader/recommend/jobs") {
				const cwdField = strOrEmpty(payload, "cwd");
				if (cwdField === null || cwdField === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				json(res, OK({ jobs: recommendJobs.list(cwdField) }));
				return;
			}
			if (pathname === "/dsh-reader/recommend/seeds") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				json(res, OK({ seeds: selectSeeds(await progress.list(cwdField)) }));
				return;
			}
			if (pathname === "/dsh-reader/recommend/stop") {
				const jobId = strField$1(payload, "jobId");
				if (jobId === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				json(res, OK({ stopped: recommendJobs.stop(jobId) }));
				return;
			}
			if (pathname === "/dsh-reader/recommend") {
				const cwdField = strField$1(payload, "cwd");
				if ((typeof payload === "object" && payload !== null ? payload : {}).reset === true) {
					if (cwdField === null) {
						json(res, FAIL(BAD_REQUEST), 400);
						return;
					}
					await recommend.resetRecall(cwdField);
					json(res, OK({ reset: true }));
					return;
				}
				const parsed = parseRecommendRequest(payload);
				if (!parsed.ok) {
					json(res, FAIL(parsed.error), 400);
					return;
				}
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const abort = new AbortController();
				const onClientClose = () => {
					if (!abort.signal.aborted) abort.abort();
				};
				req.on("close", onClientClose);
				res.on("close", onClientClose);
				try {
					const result = await recommend.recommend(parsed.value.cwd, parsed.value.config, {
						provider: parsed.value.provider,
						model: parsed.value.model,
						signal: abort.signal,
						...effortField(payload) !== void 0 ? { reasoningEffort: effortField(payload) } : {},
						onProgress: (frame) => {
							res.write(`event: progress\ndata: ${JSON.stringify(frame)}\n\n`);
						}
					});
					res.write(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
					res.write("event: done\ndata: {}\n\n");
				} catch (error) {
					if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
				}
				res.end();
				return;
			}
			if (pathname === "/dsh-reader/lookup") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const raw = typeof record.raw === "string" ? record.raw : "";
				const overrides = {};
				if (typeof record.title === "string") overrides.title = record.title;
				if (typeof record.year === "string") overrides.year = record.year;
				if (typeof record.arxivId === "string") overrides.arxivId = record.arxivId;
				if (typeof record.doi === "string") overrides.doi = record.doi;
				if (Array.isArray(record.authors)) overrides.authors = record.authors.filter((name) => typeof name === "string");
				else if (typeof record.authors === "string") overrides.authors = record.authors.split(/[,，;；\n]/).map((name) => name.trim()).filter((name) => name !== "");
				if (raw.trim() === "" && Object.keys(overrides).length === 0) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await lookup.lookup(cwdField, raw, overrides);
				json(res, result.ok ? OK(result.value) : FAIL(result.error), result.ok ? 200 : 400);
				return;
			}
			if (pathname === "/dsh-reader/recommend/locate") {
				const cwdField = strField$1(payload, "cwd");
				const title = strField$1(payload, "title");
				if (cwdField === null || title === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = await recommend.locate(cwdField, title);
				json(res, OK({ paper: record ?? null }));
				return;
			}
			if (pathname === "/dsh-reader/recommend/analyze") {
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const provider = strField$1(payload, "provider");
				const model = strField$1(payload, "model");
				const target = typeof record.target === "object" && record.target !== null ? record.target : {};
				const title = typeof target.title === "string" ? target.title : "";
				const abstract = typeof target.abstract === "string" ? target.abstract : "";
				if (provider === null || model === null || title === "" || abstract === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const template = typeof record.template === "string" ? record.template : void 0;
				const result = await recommend.analyze({
					title,
					abstract,
					published: typeof target.published === "string" ? target.published : ""
				}, {
					provider,
					model,
					template,
					...effortField(payload) !== void 0 ? { reasoningEffort: effortField(payload) } : {}
				});
				json(res, OK(result));
				return;
			}
			if (pathname === "/dsh-reader/recommend/download/start") {
				const cwdField = strField$1(payload, "cwd");
				const picks = parsePicks(payload);
				if (cwdField === null || picks === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const after = parseDownloadAfter(payload);
				const started = await recommendJobs.startDownload({
					cwd: cwdField,
					sessionId: strOrEmpty(payload, "sessionId") ?? "",
					picks,
					...after !== void 0 ? { after } : {}
				});
				if (!started.ok) {
					json(res, FAIL({
						code: "internal",
						message: started.message
					}));
					return;
				}
				json(res, OK({ job: started.job }));
				return;
			}
			if (pathname === "/dsh-reader/recommend/download") {
				const cwdField = strField$1(payload, "cwd");
				const picks = parsePicks(payload);
				if (cwdField === null || picks === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const results = await recommend.downloadPicks(cwdField, picks);
				json(res, OK({ items: results }));
				return;
			}
			if (pathname === "/dsh-reader/institutional/prepare") {
				const cwdField = strField$1(payload, "cwd");
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const target = typeof record.target === "object" && record.target !== null ? record.target : {};
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await institutional.prepare(cwdField, {
					title: typeof target.title === "string" ? target.title : "",
					doi: typeof target.doi === "string" ? target.doi : void 0,
					url: typeof target.url === "string" ? target.url : void 0
				});
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/institutional/collect") {
				const cwdField = strField$1(payload, "cwd");
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const target = typeof record.target === "object" && record.target !== null ? record.target : {};
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await institutional.collect(cwdField, {
					title: typeof target.title === "string" ? target.title : "",
					source: typeof target.source === "string" ? target.source : void 0,
					since: typeof target.since === "number" ? target.since : void 0
				});
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/references/download") {
				const cwdField = strField$1(payload, "cwd");
				const entryRaw = (typeof payload === "object" && payload !== null ? payload : {}).entry;
				if (cwdField === null || typeof entryRaw !== "object" || entryRaw === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const entry = entryRaw;
				const result = await references.downloadOne(cwdField, {
					index: typeof entry.index === "number" ? entry.index : 0,
					raw: typeof entry.raw === "string" ? entry.raw : "",
					title: typeof entry.title === "string" ? entry.title : "",
					authors: typeof entry.authors === "string" ? entry.authors : "",
					year: typeof entry.year === "string" ? entry.year : "",
					venue: typeof entry.venue === "string" ? entry.venue : ""
				});
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/kb/generate") {
				const cwdField = strField$1(payload, "cwd");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const result = await knowledge.generate(cwdField);
				json(res, result.ok ? OK(result.value) : FAIL(result.error));
				return;
			}
			if (pathname === "/dsh-reader/kb/ask") {
				const cwdField = strField$1(payload, "cwd");
				const provider = strField$1(payload, "provider");
				const model = strField$1(payload, "model");
				const question = strOrEmpty(payload, "question");
				if (cwdField === null || provider === null || model === null || question === null || question.trim() === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const notes = await knowledge.readNotesText(cwdField);
				if (notes.text === "") {
					res.writeHead(200, {
						"content-type": "text/event-stream; charset=utf-8",
						"cache-control": "no-cache",
						connection: "keep-alive"
					});
					res.write("event: error\ndata: {\"message\":\"no read-paper notes to answer from\"}\n\n");
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-type": "text/event-stream; charset=utf-8",
					"cache-control": "no-cache",
					connection: "keep-alive"
				});
				const abort = new AbortController();
				const onClientClose = () => {
					if (!abort.signal.aborted) abort.abort();
				};
				req.on("close", onClientClose);
				res.on("close", onClientClose);
				try {
					res.write(`event: progress\ndata: ${JSON.stringify({ message: `基于 ${notes.read} 篇已读论文的笔记作答` })}\n\n`);
					for await (const delta of llm.streamKbAsk({
						provider,
						model,
						question,
						notesText: notes.text,
						signal: abort.signal
					})) res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
					res.write("event: done\ndata: {}\n\n");
				} catch (error) {
					if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
				}
				res.end();
				return;
			}
			if (pathname === "/dsh-reader/chats") {
				const cwdField = strField$1(payload, "cwd");
				const selected = strField$1(payload, "selected");
				const id = strField$1(payload, "id");
				if (cwdField === null || selected === null || selected === "" || id === null || id === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const rawTurns = Array.isArray(record.turns) ? record.turns : [];
				const parsed = parseThread({
					id,
					root: strOrEmpty(payload, "root") ?? "",
					selected,
					modelKey: strOrEmpty(payload, "modelKey") ?? "",
					targetLang: record.targetLang === "en" ? "en" : "zh",
					reasoningEffort: strOrEmpty(payload, "reasoningEffort") ?? void 0,
					title: strOrEmpty(payload, "title") ?? void 0,
					turns: rawTurns
				});
				if (parsed === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const stored = await chats.put(cwdField, parsed);
				json(res, OK({ thread: stored }));
				return;
			}
			if (pathname === "/dsh-reader/chats/rename") {
				const cwdField = strField$1(payload, "cwd");
				const id = strField$1(payload, "id");
				const title = strOrEmpty(payload, "title");
				if (cwdField === null || id === null || title === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const thread = await chats.rename(cwdField, id, title);
				json(res, thread === null ? FAIL(BAD_REQUEST) : OK({ thread }));
				return;
			}
			if (pathname === "/dsh-reader/chats/remove") {
				const cwdField = strField$1(payload, "cwd");
				const id = strOrEmpty(payload, "id");
				const selected = strOrEmpty(payload, "selected");
				if (cwdField === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				if (id !== null && id !== "") {
					const removed = await chats.remove(cwdField, id);
					json(res, OK({ removed: removed ? 1 : 0 }));
					return;
				}
				if (selected !== null && selected !== "") {
					const removed = await chats.removeForDocument(cwdField, selected);
					json(res, OK({ removed }));
					return;
				}
				json(res, FAIL(BAD_REQUEST), 400);
				return;
			}
			if (pathname === "/dsh-reader/glossary") {
				const cwdField = strField$1(payload, "cwd");
				const term = strField$1(payload, "term");
				const definition = strOrEmpty(payload, "definition");
				if (cwdField === null || term === null || definition === null || definition.trim() === "") {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const record = typeof payload === "object" && payload !== null ? payload : {};
				const aliases = Array.isArray(record.aliases) ? record.aliases.filter((a) => typeof a === "string") : [];
				const entry = await glossary.upsert(cwdField, term, definition, aliases);
				json(res, entry === null ? FAIL(BAD_REQUEST) : OK(entry));
				return;
			}
			if (pathname === "/dsh-reader/glossary/remove") {
				const cwdField = strField$1(payload, "cwd");
				const term = strField$1(payload, "term");
				if (cwdField === null || term === null) {
					json(res, FAIL(BAD_REQUEST), 400);
					return;
				}
				const removed = await glossary.remove(cwdField, term);
				json(res, OK({ removed }));
				return;
			}
			res.writeHead(404);
			res.end();
			return;
		}
		res.writeHead(405);
		res.end();
	};
	return handler;
}
//#endregion
//#region src/core/rebuild.ts
/** The status before anything has been built from this process. */
function idleStatus(mtimes) {
	return {
		state: "idle",
		step: null,
		stale: judgeStaleness(mtimes),
		mtimes,
		startedAt: null,
		finishedAt: null,
		log: "",
		message: "",
		restartRequired: false,
		rebuilt: []
	};
}
/**
* Judge both sides against the newest source timestamp.
*
* A missing artefact reads as timestamp 0, so a checkout that has never been
* built reports "stale" instead of "aligned" — the failure mode that matters,
* because an unbuilt tree serves nothing at all.
*
* @param mtimes - newest source mtime and oldest per-side artefact mtimes.
* @returns which sides need rebuilding.
*/
function judgeStaleness(mtimes) {
	return {
		lib: mtimes.src > mtimes.lib,
		web: mtimes.src > mtimes.web
	};
}
/**
* Is anything behind? (The button's badge, and the short-circuit for "no work".)
* @param stale - the staleness pair.
* @returns true when at least one side needs rebuilding.
*/
function anyStale(stale) {
	return stale.lib || stale.web;
}
/**
* Keep the last `limit` characters of a growing log.
* @param log - the accumulated output.
* @param limit - how much to keep (characters).
* @returns the tail, prefixed with a marker when something was dropped.
*/
function tailLog(log, limit = 8e3) {
	if (log.length <= limit) return log;
	return `…\n${log.slice(log.length - limit)}`;
}
//#endregion
//#region src/host/rebuild.ts
/**
* Rebuild service: what the toolbar's 「对齐两侧产物」 button asks the host to do.
*
* One source tree, two front ends (see `core/rebuild.ts`): `lib/` for the dsh
* plugin half and `web/` for the standalone UI. Building only one of them is how
* the two surfaces start disagreeing about what the reader can do — and nothing
* in the UI used to say so, so the mismatch was only ever noticed as "the 3847
* page is missing a button". This service exposes the same judgement
* `scripts/autobuild.sh` makes, on demand.
*
* Three deliberate properties:
*
* - **The command set is fixed.** The button runs exactly the two package
*   scripts (`pnpm build`, `pnpm build:web`); nothing from the request reaches
*   the command line. A rebuild is therefore never a remote-shell: the worst a
*   caller can do is spend a few seconds and rewrite the same files a build
*   would have rewritten anyway.
* - **One run at a time, process-wide AND machine-wide.** A double click must
*   not spawn two tsc runs into the same `lib/`, and `dsh web` + the standalone
*   server are two processes that could otherwise build simultaneously. The
*   in-process flag handles the first, the lock file the second.
* - **Only the stale side is rebuilt.** Rebuilding `lib/` when it is current
*   would set `restartRequired` and make the user restart `dsh web` for nothing.
*
* @module dsh-reader/host/rebuild
*/
/** Artefacts whose OLDEST timestamp decides whether `lib/` is stale. */
const LIB_ARTEFACTS = [
	"index.js",
	"client.js",
	"server.js",
	"mcp.js"
];
/** The standalone UI's entry document (assets are rewritten with it). */
const WEB_ARTEFACT = "web/index.html";
/** Source extensions that end up in a bundle. */
const SOURCE_EXTENSIONS = /* @__PURE__ */ new Set([
	".ts",
	".tsx",
	".css"
]);
/** Hard ceiling on one build step (a wedged tool must not hold the lock). */
const STEP_TIMEOUT_MS = 600 * 1e3;
/** A lock older than this is assumed abandoned (crash / SIGKILL / reboot). */
const LOCK_STALE_MS = 900 * 1e3;
/** How much build output to keep for the operator. */
const LOG_TAIL_CHARS = 8e3;
/** Environment variable that turns the feature off entirely. */
const REBUILD_DISABLE_ENV = "DSH_READER_NO_REBUILD";
/**
* Locate the reader package root by walking up from this module.
*
* The same source is bundled into `lib/*.js` (run from the package root) and
* imported directly from `src/host/` (tests), so neither a fixed `..` nor
* `process.cwd()` is reliable. The marker is `package.json` + a sibling `src/`.
*
* @param from - starting directory (defaults to this module's directory).
* @returns the absolute package root, or null when it cannot be found.
*/
function findPackageRoot(from) {
	let dir = from ?? path.dirname(fileURLToPath(import.meta.url));
	for (let depth = 0; depth < 8; depth += 1) {
		if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "src"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}
/** Newest mtime (epoch ms) of every source file under `<root>/src`. */
async function newestSourceMtime(root) {
	let newest = 0;
	let entries;
	try {
		entries = await readdir(path.join(root, "src"), {
			recursive: true,
			withFileTypes: true
		});
	} catch {
		return 0;
	}
	const stamp = async (file) => {
		try {
			const info = await stat(file);
			if (info.mtimeMs > newest) newest = info.mtimeMs;
		} catch {}
	};
	await Promise.all(entries.map(async (entry) => {
		if (entry.isDirectory()) return;
		if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) return;
		const parent = entry.parentPath ?? entry.path ?? path.join(root, "src");
		await stamp(path.join(parent, entry.name));
	}));
	return newest;
}
/** mtime of one path (0 when absent — never built counts as stale). */
async function mtimeOf(file) {
	try {
		return (await stat(file)).mtimeMs;
	} catch {
		return 0;
	}
}
/** Oldest mtime across the `lib/` artefacts (0 when any is missing). */
async function oldestLibMtime(root) {
	const stamps = await Promise.all(LIB_ARTEFACTS.map((name) => mtimeOf(path.join(root, "lib", name))));
	return stamps.some((stamp) => stamp === 0) ? 0 : Math.min(...stamps);
}
/** Resolve the `pnpm` executable: PATH first, then the running node's own dir. */
function resolvePnpm() {
	const names = process.platform === "win32" ? [
		"pnpm.cmd",
		"pnpm.exe",
		"pnpm"
	] : ["pnpm"];
	const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? "").split(path.delimiter)];
	for (const dir of dirs) {
		if (dir === "") continue;
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}
/** Run one npm script, streaming its output into `onChunk`. */
function runScript(pnpm, cwd, script, onChunk) {
	return new Promise((resolve) => {
		const child = spawn(pnpm, ["run", script], {
			cwd,
			env: {
				...process.env,
				PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
				CI: "1",
				NO_COLOR: "1",
				FORCE_COLOR: "0"
			},
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			windowsHide: true
		});
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, STEP_TIMEOUT_MS);
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => onChunk(chunk));
		child.stderr?.on("data", (chunk) => onChunk(chunk));
		child.once("error", (error) => {
			clearTimeout(timer);
			onChunk(`\n${error.message}\n`);
			resolve({
				code: null,
				timedOut
			});
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({
				code,
				timedOut
			});
		});
	});
}
/**
* The rebuild controller: staleness judgement plus one serialised build run.
*
* Holds no timers and no background loop — `status()` is cheap enough to poll
* while a run is in flight, which is exactly how the toolbar uses it.
*/
var RebuildService = class {
	/** The in-memory status (mtimes refreshed on every `status()`). */
	current;
	/** True while `run()` is in flight in THIS process. */
	running = false;
	/** Absolute package root, or null when the source tree is not reachable. */
	root;
	/**
	* @param packageRoot - override for tests; defaults to walking up from here.
	*/
	constructor(packageRoot) {
		this.root = packageRoot === void 0 ? findPackageRoot() : packageRoot;
		this.current = idleStatus({
			src: 0,
			lib: 0,
			web: 0
		});
	}
	/** Whether the operator disabled the feature via the environment. */
	get disabled() {
		const value = process.env[REBUILD_DISABLE_ENV];
		return value !== void 0 && value !== "" && value !== "0" && value !== "false";
	}
	/** The package root this service builds (null when unreachable). */
	get packageRoot() {
		return this.root;
	}
	/** Re-read the four timestamps the judgement needs. */
	async readMtimes() {
		if (this.root === null) return null;
		const [src, lib, web] = await Promise.all([
			newestSourceMtime(this.root),
			oldestLibMtime(this.root),
			mtimeOf(path.join(this.root, WEB_ARTEFACT))
		]);
		return {
			src,
			lib,
			web
		};
	}
	/**
	* Current status, with the staleness re-derived from disk.
	*
	* The mtimes are re-read on every call — that is what makes the badge honest
	* after an external `pnpm build` (or an agent) touched the tree. A read
	* failure keeps the last known timestamps instead of flipping to "aligned".
	*
	* @returns the status the toolbar renders.
	*/
	async status() {
		const mtimes = await this.readMtimes();
		if (mtimes !== null) this.current = {
			...this.current,
			mtimes,
			stale: judgeStaleness(mtimes),
			...this.current.state === "idle" ? {} : {}
		};
		return this.current;
	}
	/**
	* Begin an alignment run, or explain why not.
	*
	* @returns `{started, reason, status}`; the caller polls `status()` after.
	*/
	async start() {
		if (this.disabled) return {
			started: false,
			reason: "disabled",
			status: await this.status()
		};
		if (this.root === null) return {
			started: false,
			reason: "no-package",
			status: await this.status()
		};
		if (this.running) return {
			started: false,
			reason: "running",
			status: await this.status()
		};
		const status = await this.status();
		if (!anyStale(status.stale)) return {
			started: false,
			reason: "aligned",
			status
		};
		const lock = await this.acquireLock(this.root);
		if (lock === null) return {
			started: false,
			reason: "locked",
			status
		};
		const steps = [];
		if (status.stale.lib) steps.push("lib");
		if (status.stale.web) steps.push("web");
		this.running = true;
		this.current = {
			...status,
			state: "running",
			step: steps[0] ?? null,
			startedAt: Date.now(),
			finishedAt: null,
			log: "",
			message: "",
			restartRequired: false,
			rebuilt: []
		};
		this.run(steps, lock);
		return {
			started: true,
			reason: null,
			status: this.current
		};
	}
	/** Execute the planned steps, then settle the status. */
	async run(steps, lockPath) {
		const pnpm = resolvePnpm();
		let failed = null;
		let rebuiltLib = false;
		/** Sides that actually completed a build (the client refreshes for `web`). */
		const done = [];
		const append = (chunk) => {
			this.current = {
				...this.current,
				log: tailLog(this.current.log + chunk, LOG_TAIL_CHARS)
			};
		};
		try {
			if (pnpm === null) failed = {
				step: steps[0] ?? "lib",
				message: "pnpm not found on PATH"
			};
			else for (const step of steps) {
				this.current = {
					...this.current,
					step
				};
				const script = step === "lib" ? "build" : "build:web";
				append(`\n$ pnpm run ${script}\n`);
				const result = await runScript(pnpm, this.root, script, append);
				const ok = result.code === 0 && !result.timedOut;
				if (ok) {
					done.push(step);
					if (step === "lib") rebuiltLib = true;
				}
				if (!ok) {
					failed = {
						step,
						message: result.timedOut ? `pnpm run ${script} timed out after ${Math.round(STEP_TIMEOUT_MS / 6e4)} min` : `pnpm run ${script} exited with ${result.code ?? "no code"}`
					};
					break;
				}
			}
		} catch (error) {
			failed = {
				step: steps[0] ?? "lib",
				message: error instanceof Error ? error.message : String(error)
			};
		} finally {
			this.running = false;
			await unlink(lockPath).catch(() => void 0);
		}
		const mtimes = await this.readMtimes();
		const stale = mtimes === null ? this.current.stale : judgeStaleness(mtimes);
		const state = failed === null && !anyStale(stale) ? "done" : "failed";
		this.current = {
			...this.current,
			state,
			...mtimes === null ? {} : {
				mtimes,
				stale
			},
			step: failed === null ? null : failed.step,
			finishedAt: Date.now(),
			restartRequired: rebuiltLib && failed === null,
			rebuilt: done,
			message: failed === null ? anyStale(stale) ? "build finished but an artefact is still older than src/" : "" : failed.message
		};
	}
	/**
	* Take the machine-wide lock (a second reader process may be running).
	* @returns the lock path, or null when another live process owns it.
	*/
	async acquireLock(root) {
		const lockPath = path.join(root, ".rebuild.lock");
		await mkdir(path.dirname(lockPath), { recursive: true });
		try {
			const handle = await open(lockPath, "wx");
			await handle.writeFile(`${process.pid} ${Date.now()}\n`, "utf8");
			await handle.close();
			return lockPath;
		} catch {
			if (Date.now() - await mtimeOf(lockPath) > LOCK_STALE_MS) {
				await rm(lockPath, { force: true });
				try {
					const handle = await open(lockPath, "wx");
					await handle.writeFile(`${process.pid} ${Date.now()}\n`, "utf8");
					await handle.close();
					return lockPath;
				} catch {
					return null;
				}
			}
			return null;
		}
	}
};
//#endregion
//#region src/host/search.ts
/**
* Whole-library content search for the reader: scan every readable file under
* the workspace `library/` (PDFs + markdown), lazily extract and cache their
* text, rank a query with a hybrid of keyword hits and a character unigram
* cosine (the "content approximation" layer — zero model cost, instant), and
* optionally improve ordering with AI: per-article summaries built once on
* index time and a query-time rerank over the top candidates.
*
* The USTC gateway exposes no embedding/rerank model to the configured keys,
* so true vector search is unavailable; the unigram cosine is a cheap,
* dependency-free stand-in, and the AI layer reuses the DSH-configured chat
* models (LlmService) for summaries + rerank. The index lives in the dsh
* storage dir (`~/.dsh/storages/dsh-reader/<cwd-hash>.json`) so it survives
* restarts, is keyed per workspace, and is refreshed incrementally by
* mtime/size — nothing is re-extracted unless a file actually changed.
*
* The pure scoring helpers are exported for tests.
* @module dsh-reader/host/search
*/
/** Per-file text budget (chars) kept in the index for keywords / summaries. */
const TEXT_BUDGET = 8e4;
/** Per-page text budget during extraction (chars). */
const PAGE_TEXT_BUDGET = 12e3;
/** Index schema version — bump to force a full rebuild. */
const INDEX_VERSION = 1;
/** Maximum hits returned to the client. */
const MAX_RESULTS = 15;
/** Articles handed to the AI rerank (bounded payload: titles + summaries). */
const AI_RANK_LIMIT = 60;
/** Concurrent AI summary generations while building the index. */
const AI_PARALLEL = 2;
/** Persist the index every N AI summaries (write is cheap, but be gentle). */
const AI_SAVE_EVERY = 3;
/**
* Split a page of text into tokens: each CJK character is its own token,
* every latin/digit run becomes one lowercase word.
*/
function tokenizeText(text) {
	return text.toLowerCase().match(/[\u4e00-\u9fff\u3040-\u30ff]|[a-z0-9]+/g) ?? [];
}
/** Count token occurrences. */
function countTokens(tokens) {
	const out = {};
	for (const token of tokens) out[token] = (out[token] ?? 0) + 1;
	return out;
}
/** Sum of a frequency map. */
function tokenTotal(tokens) {
	let total = 0;
	for (const count of Object.values(tokens)) total += count;
	return total;
}
/** Cosine similarity of two sqrt-frequency vectors (needs only count maps). */
function cosineOf(a, aTotal, b, bTotal) {
	if (aTotal === 0 || bTotal === 0) return 0;
	let dot = 0;
	for (const key of Object.keys(a)) {
		if (b[key] === void 0) continue;
		dot += Math.sqrt(a[key] * b[key]);
	}
	return dot / Math.sqrt(aTotal * bTotal);
}
/** Keyword relevance: the share of distinct query tokens present in the doc. */
function keywordScore(queryTokens, docTokens) {
	if (queryTokens.length === 0) return 0;
	const seen = /* @__PURE__ */ new Set();
	let hits = 0;
	for (const token of queryTokens) {
		if (seen.has(token)) continue;
		seen.add(token);
		if (docTokens[token] !== void 0) hits += 1;
	}
	return hits / seen.size;
}
/** Combine keyword + vector scores into one ranking score. */
function combineScore(keyword, vector) {
	return .4 * keyword + .6 * vector;
}
/** Find up to `max` query-relevant passages across the page texts. */
function matchedPassages(pages, queryTokens, max = 3) {
	const needle = queryTokens[0];
	if (needle === void 0) return [];
	const out = [];
	for (const page of pages) {
		const lower = page.text.toLowerCase();
		let index = lower.indexOf(needle);
		while (index >= 0 && out.length < max) {
			const start = Math.max(0, index - 40);
			const end = Math.min(page.text.length, index + needle.length + 60);
			const snippet = (start > 0 ? "…" : "") + page.text.slice(start, end).replace(/\s+/g, " ").trim() + (end < page.text.length ? "…" : "");
			out.push({
				page: page.page,
				snippet
			});
			index = lower.indexOf(needle, index + needle.length);
		}
		if (out.length >= max) break;
	}
	return out;
}
/** Basename of a rel path without its extension (the search display name). */
function titleOf(rel) {
	const base = rel.split("/").pop() ?? rel;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(0, dot) : base;
}
/** The lowercased extension of a rel path. */
function extOf(rel) {
	const base = rel.split("/").pop() ?? rel;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
/** Join pdf.js text items into plain text (EOL → newline). */
function joinTextItems(items) {
	let out = "";
	for (const item of items) {
		out += item.str;
		out += item.hasEOL === true ? "\n" : " ";
	}
	return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
/**
* Whole-library search with a persistent, incrementally updated index.
*/
var SearchService = class {
	gate;
	llm;
	storageDir;
	/**
	* @param gate - the root gate every call is checked against.
	* @param llm - the model service for the optional AI search layer.
	* @param storageDir - directory holding the per-root index caches.
	*/
	constructor(gate, llm, storageDir = defaultReaderStorageDir()) {
		this.gate = gate;
		this.llm = llm;
		this.storageDir = storageDir;
	}
	/** Recursively list readable files (pdf/md) under a library root. */
	async walkLibrary(libDir) {
		const out = [];
		const visit = async (dirAbs, relPrefix) => {
			let dirents = [];
			try {
				dirents = await promises.readdir(dirAbs, { withFileTypes: true });
			} catch {
				return;
			}
			for (const dirent of dirents) {
				if (dirent.name.startsWith(".trash")) continue;
				const rel = relPrefix === "" ? dirent.name : `${relPrefix}/${dirent.name}`;
				const abs = path.join(dirAbs, dirent.name);
				if (dirent.isDirectory()) {
					await visit(abs, rel);
					continue;
				}
				if (!dirent.isFile()) continue;
				const ext = extOf(dirent.name);
				if (ext !== "pdf" && ext !== "md") continue;
				if (rel === "README.md" || rel === "tmp/README.md" || rel === "正式/README.md") continue;
				try {
					const stat = await promises.stat(abs);
					out.push({
						rel,
						kind: ext === "pdf" ? "pdf" : "md",
						size: stat.size,
						mtimeMs: stat.mtimeMs
					});
				} catch {}
			}
		};
		await visit(libDir, "");
		return out;
	}
	/** Extract page text of one article (pdf → pdf.js, md → raw read). */
	async extractEntry(libDir, file) {
		const abs = path.join(libDir, file.rel);
		if (file.kind === "md") {
			let raw;
			try {
				raw = await promises.readFile(abs, "utf8");
			} catch {
				return null;
			}
			return this.makeEntry(file, [{
				page: 0,
				text: raw
			}], false);
		}
		try {
			const pdfjs = await loadPdfJs();
			const buffer = await promises.readFile(abs);
			const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			const doc = await pdfjs.getDocument({
				data,
				cMapPacked: true
			}).promise;
			const pages = [];
			let total = "";
			for (let page = 1; page <= doc.numPages; page += 1) {
				if (total.length >= TEXT_BUDGET) break;
				try {
					const text = joinTextItems((await (await doc.getPage(page)).getTextContent()).items).slice(0, PAGE_TEXT_BUDGET);
					pages.push({
						page,
						text
					});
					total += total === "" ? text : `\n${text}`;
				} catch {
					pages.push({
						page,
						text: ""
					});
				}
			}
			await doc.destroy().catch(() => {});
			const truncated = total.length >= TEXT_BUDGET || pages.length < doc.numPages;
			return this.makeEntry(file, pages, truncated);
		} catch {
			return null;
		}
	}
	/** Build one index entry from extracted page texts. */
	makeEntry(file, pages, truncated) {
		const text = pages.map((page) => page.text).join("\n");
		const pagesTokens = pages.map((page) => {
			const tokens = countTokens(tokenizeText(page.text));
			return {
				page: page.page,
				tokens,
				total: tokenTotal(tokens)
			};
		});
		return {
			rel: file.rel,
			kind: file.kind,
			title: titleOf(file.rel),
			size: file.size,
			mtimeMs: file.mtimeMs,
			pages,
			text,
			textTruncated: truncated,
			pagesTokens,
			summary: null,
			summaryModel: null,
			aiError: null
		};
	}
	/** Stable hash of a workspace cwd → index file name. */
	indexPath(canonicalCwd) {
		const hash = createHash("sha1").update(canonicalCwd).digest("hex").slice(0, 12);
		return path.join(this.storageDir, `${hash}.json`);
	}
	/** Load the persisted index for a workspace (null when missing/obsolete). */
	async loadIndex(canonicalCwd, libRoot) {
		try {
			const raw = await promises.readFile(this.indexPath(canonicalCwd), "utf8");
			const parsed = JSON.parse(raw);
			if (parsed.version === INDEX_VERSION && parsed.cwd === canonicalCwd && parsed.libRoot === libRoot) return parsed;
		} catch {}
		return {
			version: INDEX_VERSION,
			cwd: canonicalCwd,
			libRoot,
			builtAt: Date.now(),
			entries: []
		};
	}
	/** Persist the index (atomic rename). */
	async saveIndex(index, canonicalCwd) {
		const file = this.indexPath(canonicalCwd);
		try {
			await promises.mkdir(path.dirname(file), { recursive: true });
			await promises.writeFile(file, JSON.stringify(index), "utf8");
		} catch {}
	}
	/** Ensure the index exists and is current for one workspace. */
	async ensureIndex(canonicalCwd, libDir, options) {
		const index = await this.loadIndex(canonicalCwd, libDir);
		const files = await this.walkLibrary(libDir);
		const byRel = new Map(files.map((file) => [file.rel, file]));
		const needsMigration = index.entries.some((entry) => !Array.isArray(entry.pagesTokens));
		const summaries = new Map(index.entries.map((entry) => [entry.rel, {
			summary: entry.summary,
			summaryModel: entry.summaryModel,
			aiError: entry.aiError
		}]));
		if (needsMigration) index.entries = [];
		index.entries = index.entries.filter((entry) => {
			const file = byRel.get(entry.rel);
			return file !== void 0 && file.size === entry.size && file.mtimeMs === entry.mtimeMs;
		});
		const stale = files.filter((file) => {
			const old = index.entries.find((entry) => entry.rel === file.rel);
			return old === void 0 || old.size !== file.size || old.mtimeMs !== file.mtimeMs;
		});
		for (let i = 0; i < stale.length; i += 1) {
			if (options.signal?.aborted) break;
			const file = stale[i];
			const entry = await this.extractEntry(libDir, file);
			if (entry !== null) {
				const previous = summaries.get(file.rel);
				if (previous !== void 0) {
					entry.summary = previous.summary;
					entry.summaryModel = previous.summaryModel;
					entry.aiError = previous.aiError;
				}
				const existing = index.entries.findIndex((item) => item.rel === file.rel);
				if (existing >= 0) index.entries.splice(existing, 1);
				index.entries.push(entry);
			}
			options.onProgress?.({
				stage: "extract",
				done: i + 1,
				total: stale.length,
				message: `正在提取 ${i + 1}/${stale.length}`
			});
		}
		if (options.useAi) {
			const needAi = index.entries.filter((entry) => entry.summary === null && entry.text.trim() !== "" && entry.aiError === null);
			if (needAi.length > 0) {
				options.onProgress?.({
					stage: "ai",
					done: 0,
					total: needAi.length,
					message: `开始生成要点摘要（${needAi.length} 篇）`
				});
				let done = 0;
				for (let start = 0; start < needAi.length; start += AI_PARALLEL) {
					const slice = needAi.slice(start, start + AI_PARALLEL);
					await Promise.all(slice.map(async (entry) => {
						if (options.signal?.aborted) return;
						try {
							entry.summary = await this.summarize(entry.text, options);
							entry.summaryModel = options.model;
						} catch (error) {
							entry.aiError = String(error);
						}
						done += 1;
						options.onProgress?.({
							stage: "ai",
							done,
							total: needAi.length,
							message: `正在生成要点摘要 ${done}/${needAi.length}`
						});
						if (done % AI_SAVE_EVERY === 0) await this.saveIndex(index, canonicalCwd);
					}));
				}
			}
		}
		if (stale.length > 0 || index.entries.length === 0 || options.useAi && index.entries.some((entry) => entry.summary !== null)) {
			index.builtAt = Date.now();
			await this.saveIndex(index, canonicalCwd);
		}
		return index;
	}
	/** Ask the model for a short retrieval summary of one article's text. */
	async summarize(text, options) {
		const system = [
			"你是文献库管理助手。给下面这篇文献生成简短的检索要点，帮助之后“根据大意找文章”。",
			"第一句用一句话概括主题；随后用 3-5 条空格/顿号分隔的短关键词或短语列出主要覆盖内容（方法、任务、数据集、核心概念、结论方向）。",
			"严格依据原文，不要编造；只输出要点本身，不要其他解释。"
		].join("\n");
		return this.llm.completeText({
			provider: options.provider,
			model: options.model,
			system,
			user: text.slice(0, TEXT_BUDGET),
			maxTokens: 512,
			signal: options.signal
		});
	}
	/** Ask the model to pick and order the most relevant candidates. */
	async rerank(query, candidates, options) {
		if (candidates.length < 2) return null;
		const system = [
			"你是文献库检索助手。用户描述了一段“想找什么”的意图，下面给出若干候选文献（标题 + 检索要点）。",
			"选中最符合用户意图的最多 8 篇，按相关度从高到低排列。",
			"只输出一个 JSON 数组，不要任何其他内容：",
			"[{\"rel\":\"候选的 rel 路径（原样）\",\"note\":\"一句话中文理由（10-20字）\"}, ...]"
		].join("\n");
		const user = `用户意图：${query}\n\n候选文献：\n${candidates.map((hit, i) => `${i + 1}. ${hit.title}${hit.summary !== void 0 && hit.summary !== "" ? ` — ${hit.summary}` : ""}（rel=${hit.rel}）`).join("\n")}`;
		const raw = await this.llm.completeText({
			provider: options.provider,
			model: options.model,
			system,
			user,
			maxTokens: 1200,
			signal: options.signal
		});
		const parsed = this.parseRerankRaw(raw);
		if (parsed === null || parsed.length === 0) return null;
		const byRel = new Map(candidates.map((hit) => [hit.rel, hit]));
		const ordered = [];
		for (const item of parsed) {
			const hit = byRel.get(item.rel);
			if (hit === void 0) continue;
			ordered.push({
				...hit,
				aiRanked: true,
				aiNote: item.note,
				score: Math.max(hit.score, 1)
			});
		}
		const chosen = new Set(ordered.map((hit) => hit.rel));
		for (const hit of candidates) if (!chosen.has(hit.rel)) ordered.push(hit);
		return ordered;
	}
	/** Extract and validate the JSON array from a model reply (fence-tolerant). */
	parseRerankRaw(raw) {
		const start = raw.indexOf("[");
		const end = raw.lastIndexOf("]");
		if (start < 0 || end <= start) return null;
		try {
			const parsed = JSON.parse(raw.slice(start, end + 1));
			if (!Array.isArray(parsed)) return null;
			return parsed.filter((item) => typeof item === "object" && item !== null && typeof item.rel === "string").map((item) => ({
				rel: item.rel,
				note: typeof item.note === "string" ? item.note : void 0
			}));
		} catch {
			return null;
		}
	}
	/** Run one whole-library content search. */
	async search(cwd, options) {
		const query = options.query.trim();
		if (query === "") return {
			query: "",
			indexedFiles: 0,
			aiUsed: false,
			hits: []
		};
		const verdict = await this.gate(cwd);
		if (!verdict.ok) throw new Error(verdict.error.message);
		const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME$1);
		const index = await this.ensureIndex(verdict.canonical, libDir, options);
		const queryTokens = tokenizeText(query);
		const qMap = countTokens(queryTokens);
		const qTotal = queryTokens.length;
		const scored = index.entries.filter((entry) => entry.text.trim() !== "" && entry.pagesTokens.some((page) => page.total > 0)).map((entry) => {
			let keyword = 0;
			let vector = 0;
			let score = 0;
			for (const page of entry.pagesTokens) {
				if (page.total === 0) continue;
				const pageKeyword = keywordScore(queryTokens, page.tokens);
				const pageVector = cosineOf(page.tokens, page.total, qMap, qTotal);
				const pageScore = combineScore(pageKeyword, pageVector);
				if (pageScore > score) {
					keyword = pageKeyword;
					vector = pageVector;
					score = pageScore;
				}
			}
			const titleTokens = countTokens(tokenizeText(entry.title));
			const titleBoost = keywordScore(queryTokens, titleTokens) * .35;
			return {
				entry,
				keyword,
				vector,
				score: score + titleBoost
			};
		}).sort((a, b) => b.score - a.score);
		const toHit = (item, aiRanked, aiNote) => ({
			rel: item.entry.rel,
			kind: item.entry.kind,
			title: item.entry.title,
			score: item.score,
			keywordScore: item.keyword,
			vectorScore: item.vector,
			aiRanked,
			aiNote,
			matchedPages: matchedPassages(item.entry.pages, queryTokens),
			summary: item.entry.summary ?? void 0
		});
		if (options.useAi) {
			const candidates = scored.slice(0, AI_RANK_LIMIT).map((item) => toHit(item, false));
			try {
				const reranked = await this.rerank(query, candidates, options);
				if (reranked !== null && reranked.length > 0) return {
					query,
					indexedFiles: index.entries.length,
					aiUsed: true,
					hits: reranked.slice(0, MAX_RESULTS)
				};
			} catch {}
		}
		const preRanked = scored.filter((item) => item.score > 1e-4).slice(0, MAX_RESULTS).map((item) => toHit(item, false));
		return {
			query,
			indexedFiles: index.entries.length,
			aiUsed: false,
			hits: preRanked
		};
	}
};
//#endregion
//#region src/host/services.ts
/**
* Build every reader service and the handler that serves them.
* @param options - host-supplied gate, LLM channel, storage dir and hooks.
* @returns the handler plus the two registries a host may need to reach.
*/
function createReaderServices(options) {
	const { gate, storageDir } = options;
	const report = options.onError ?? ((message, detail) => {
		console.error(message, detail);
	});
	const library = new LibraryService(gate);
	const notes = new NotesService(gate);
	const llm = new LlmService(options.llm);
	const askJobs = new AskJobService(llm, storageDir, { onSettled: async (job) => {
		if (job.status !== "done" || job.request.mode !== "summarize") return;
		const saved = await notes.writeSummary(job.cwd, job.pdf, job.text.trim());
		if (!saved.ok) report("[dsh-reader] summary write failed", saved.error.message);
	} });
	const annotate = new AnnotateService(gate);
	const text = new TextService(library);
	const review = new ReviewIndexService(gate);
	const progress = new ProgressService(gate, storageDir);
	const readtime = new ReadtimeService(gate, storageDir);
	const files = new FileOpsService(gate, [
		review.observer(),
		progress.observer(),
		readtime.observer()
	], review.transformer());
	const outline = new OutlineService(library);
	const ocr = new OcrService();
	const search = new SearchService(gate, llm, storageDir);
	const recommend = new RecommendService(gate, llm, storageDir);
	const lookup = new LookupService(gate);
	const recommendJobs = new RecommendJobService(recommend, storageDir, options.onRecommendSettled, {
		onLanded: async (cwd, rel, meta) => {
			await review.recordDownload(cwd, rel, meta);
		},
		onSaved: async (cwd, rel, after, meta) => {
			let finalRel = rel;
			if (after.promote === true) {
				const moved = await files.promote(cwd, rel);
				if (moved.ok) {
					finalRel = moved.value.path;
					await review.retitle(cwd, finalRel, meta.title ?? "");
				}
			}
			if (after.backlog === true) try {
				await progress.upsert(cwd, finalRel, { backlog: true });
			} catch {}
			return finalRel === rel ? null : finalRel;
		}
	});
	const references = new ReferencesService(library, gate);
	const citations = new CitationService(gate, references);
	const citedBy = new CitedByService(gate, citations);
	const researchMap = new ResearchMapService(gate, storageDir);
	const researchTagging = new ResearchTaggingService({
		llm,
		text,
		readtime,
		researchMap
	}, storageDir);
	const researchSuggest = new ResearchSuggestService({
		llm,
		text,
		readtime,
		researchMap
	}, storageDir);
	const glossary = new GlossaryService(gate, storageDir);
	const knowledge = new KnowledgeService(gate, progress, llm);
	const institutional = new InstitutionalService(gate);
	const chats = new ChatService(gate, storageDir);
	const rebuild = new RebuildService();
	return {
		handler: createReaderHandler(library, notes, llm, annotate, text, files, outline, ocr, search, recommend, recommendJobs, references, citations, citedBy, knowledge, glossary, progress, readtime, researchMap, researchTagging, researchSuggest, institutional, chats, review, askJobs, lookup, rebuild),
		llm,
		askJobs,
		recommendJobs,
		rebuild
	};
}
//#endregion
//#region src/server/default-models.ts
/** Levels the non-xhigh routes offer. */
const CORE_LEVELS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"max"
];
/** Levels the qwen / glm routes offer (they expose one extra step). */
const WIDE_LEVELS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Human labels for the effort selector. */
const EFFORT_LABELS = {
	none: "关闭",
	minimal: "极简",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最大"
};
/** Build one route's reasoning menu from its level list. */
function menu(levels) {
	return {
		efforts: levels.map((level) => ({
			id: level,
			name: EFFORT_LABELS[level] ?? level
		})),
		defaultEffort: "medium"
	};
}
/** The USTC gateway's route group. */
const USTC = {
	provider: "ustc",
	providerLabel: "USTC",
	baseURL: "http://localhost:4000",
	apiKeyEnv: "DEEPSEEK_API_KEY"
};
/** The official DeepSeek endpoint's route group. */
const OFFICIAL = {
	provider: "deepseek-official",
	providerLabel: "DeepSeek 官方",
	baseURL: "https://api.deepseek.com",
	apiKeyEnv: "DEEPSEEK_OFFICIAL_API_KEY"
};
/** Default model routes, in menu order. */
const DEFAULT_MODELS = [
	{
		...USTC,
		id: "deepseek-flash",
		label: "deepseek-flash",
		contextWindow: 1e6,
		reasoning: menu(CORE_LEVELS)
	},
	{
		...USTC,
		id: "deepseek-flash-2",
		label: "deepseek-flash-2",
		contextWindow: 1e6,
		reasoning: menu(CORE_LEVELS)
	},
	{
		...USTC,
		id: "deepseek-v4-flash-ascend1",
		label: "deepseek-v4-flash-ascend1",
		contextWindow: 7e5,
		reasoning: menu(CORE_LEVELS)
	},
	{
		...USTC,
		id: "qwen-chat",
		label: "qwen-chat",
		contextWindow: 262e3,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "qwen3.8-chat",
		label: "qwen3.8-chat",
		contextWindow: 262144,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "qwen-reasoner",
		label: "qwen-reasoner",
		contextWindow: 262e3,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "qwen3.8-reasoner",
		label: "qwen3.8-reasoner",
		contextWindow: 262144,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "qwen3.8-flash-next",
		label: "qwen3.8-flash-next",
		contextWindow: 262e3,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "glm-5.3-flash",
		label: "glm-5.3-flash",
		contextWindow: 1e6,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "smart/default",
		label: "smart/default",
		contextWindow: 262e3,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...USTC,
		id: "smart/reasoning",
		label: "smart/reasoning",
		contextWindow: 262e3,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...OFFICIAL,
		id: "deepseek-flash",
		label: "deepseek-flash",
		contextWindow: 1048576,
		reasoning: menu(WIDE_LEVELS)
	},
	{
		...OFFICIAL,
		id: "deepseek-v4-pro",
		label: "deepseek-v4-pro",
		contextWindow: 1048576,
		reasoning: menu(WIDE_LEVELS)
	}
];
//#endregion
//#region src/server/config.ts
/**
* Configuration for the standalone reader server.
*
* One JSON file (`~/.dsh-reader/config.json` by default) is the whole contract:
* which roots the reader may browse, which models it may call, where its state
* lives, and where it listens. Everything has a working default except `roots`
* — and an empty root list is a *closed* reader, not an open one, because the
* gate denies every path when it has no roots to allow.
*
* @module dsh-reader/server/config
*/
/** Interface the server binds by default (loopback only). */
const DEFAULT_HOST = "127.0.0.1";
/** Port the server binds by default. */
const DEFAULT_PORT = 3847;
/** Raised for a config file that exists but cannot be used. */
var ReaderConfigError = class extends Error {};
/** Where the config file lives unless `DSH_READER_CONFIG` says otherwise. */
function defaultConfigPath() {
	const override = process.env.DSH_READER_CONFIG;
	if (override !== void 0 && override !== "") return override;
	return path.join(os.homedir(), ".dsh-reader", "config.json");
}
/** Expand a leading `~` so a config file can name a home-relative path. */
function expandHome(value) {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2));
	return value;
}
/** Read a non-empty string field. */
function strField(record, key) {
	const value = record[key];
	if (value === void 0) return void 0;
	if (typeof value !== "string") throw new ReaderConfigError(`"${key}" must be a string`);
	return value === "" ? void 0 : value;
}
/** Read a positive integer field. */
function intField(record, key) {
	const value = record[key];
	if (value === void 0) return void 0;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 65535) throw new ReaderConfigError(`"${key}" must be an integer between 1 and 65535`);
	return value;
}
/** Read an array of non-empty strings. */
function strListField(record, key) {
	const value = record[key];
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) throw new ReaderConfigError(`"${key}" must be an array of strings`);
	return value.map((entry, index) => {
		if (typeof entry !== "string" || entry.trim() === "") throw new ReaderConfigError(`"${key}[${index}]" must be a non-empty string`);
		return expandHome(entry.trim());
	});
}
/** Read and validate one model route. */
function modelField(value, index) {
	const where = `models[${index}]`;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ReaderConfigError(`${where} must be an object`);
	const record = value;
	const provider = record.provider;
	const id = record.id;
	const baseURL = record.baseURL;
	if (typeof provider !== "string" || provider === "") throw new ReaderConfigError(`${where}.provider must be a non-empty string`);
	if (typeof id !== "string" || id === "") throw new ReaderConfigError(`${where}.id must be a non-empty string`);
	if (typeof baseURL !== "string" || baseURL === "") throw new ReaderConfigError(`${where}.baseURL must be a non-empty string`);
	const out = {
		provider,
		id,
		baseURL
	};
	const providerLabel = strField(record, "providerLabel");
	if (providerLabel !== void 0) out.providerLabel = providerLabel;
	const label = strField(record, "label");
	if (label !== void 0) out.label = label;
	const apiKey = strField(record, "apiKey");
	if (apiKey !== void 0) out.apiKey = apiKey;
	const apiKeyEnv = strField(record, "apiKeyEnv");
	if (apiKeyEnv !== void 0) out.apiKeyEnv = apiKeyEnv;
	const contextWindow = intField(record, "contextWindow");
	if (contextWindow !== void 0) out.contextWindow = contextWindow;
	const reasoning = record.reasoning;
	if (reasoning !== void 0) {
		if (typeof reasoning !== "object" || reasoning === null || Array.isArray(reasoning)) throw new ReaderConfigError(`${where}.reasoning must be an object`);
		const reasoningRecord = reasoning;
		const efforts = reasoningRecord.efforts;
		if (!Array.isArray(efforts)) throw new ReaderConfigError(`${where}.reasoning.efforts must be an array`);
		out.reasoning = {
			efforts: efforts.map((effort, effortIndex) => {
				const at = `${where}.reasoning.efforts[${effortIndex}]`;
				if (typeof effort !== "object" || effort === null || Array.isArray(effort)) throw new ReaderConfigError(`${at} must be an object`);
				const effortRecord = effort;
				const effortId = effortRecord.id;
				if (typeof effortId !== "string" || effortId === "") throw new ReaderConfigError(`${at}.id must be a non-empty string`);
				return {
					id: effortId,
					name: typeof effortRecord.name === "string" && effortRecord.name !== "" ? effortRecord.name : effortId,
					...typeof effortRecord.description === "string" ? { description: effortRecord.description } : {}
				};
			}),
			...typeof reasoningRecord.defaultEffort === "string" && reasoningRecord.defaultEffort !== "" ? { defaultEffort: reasoningRecord.defaultEffort } : {}
		};
	}
	return out;
}
/** Build the config used when no file exists: loopback, no roots, default models. */
function defaults() {
	return {
		host: DEFAULT_HOST,
		port: DEFAULT_PORT,
		roots: [],
		storageDir: defaultReaderStorageDir(),
		models: DEFAULT_MODELS
	};
}
/**
* Load the reader's configuration.
* @param explicitPath - config file to read; defaults to `DSH_READER_CONFIG` or
*   `~/.dsh-reader/config.json`.
* @returns the resolved config. A missing file yields the defaults; a file that
*   exists but is malformed throws rather than silently running misconfigured.
*/
function loadReaderConfig(explicitPath) {
	const file = explicitPath ?? defaultConfigPath();
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return defaults();
		throw new ReaderConfigError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new ReaderConfigError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ReaderConfigError(`${file} must contain a JSON object`);
	const record = parsed;
	const base = defaults();
	const modelsValue = record.models;
	let models = base.models;
	if (modelsValue !== void 0) {
		if (!Array.isArray(modelsValue)) throw new ReaderConfigError("\"models\" must be an array");
		models = modelsValue.map(modelField);
	}
	return {
		host: strField(record, "host") ?? base.host,
		port: intField(record, "port") ?? base.port,
		roots: (strListField(record, "roots") ?? [...base.roots]).map((root) => path.resolve(root)),
		storageDir: (() => {
			const dir = strField(record, "storageDir");
			return dir === void 0 ? base.storageDir : path.resolve(dir);
		})(),
		models
	};
}
//#endregion
//#region src/server/static-files.ts
/**
* Static file serving for the standalone reader UI.
*
* The built page (`web/`) is served from the same origin as the API, which is
* what lets the whole client half keep using relative `/dsh-reader/*` URLs with
* no configuration. Three rules matter here: a request may never escape the web
* root, an unknown path falls back to `index.html` (so `?root=...` and any
* future client-side route survive a reload), and the bytes should cost as
* little as possible — this UI is routinely opened from a phone over a reverse
* SSH tunnel, where a 1.4 MB uncompressed bundle is the whole first impression.
*
* @module dsh-reader/server/static-files
*/
/** Content types the built UI actually contains. */
const CONTENT_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8"
};
/** Content type for one file path. */
function contentTypeOf(file) {
	return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}
/**
* Resolve one URL path inside the web root.
* @param root - absolute web root.
* @param urlPath - the request path (may carry percent escapes).
* @returns the absolute file path, or null when the request escapes the root.
*/
function resolveWebPath(root, urlPath) {
	let decoded;
	try {
		decoded = decodeURIComponent(urlPath);
	} catch {
		return null;
	}
	const rel = decoded.replace(/^\/+/, "");
	const target = path.resolve(root, rel === "" ? "index.html" : rel);
	const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
	return target.startsWith(rootWithSep) ? target : null;
}
/**
* Send one file, revalidating first and compressing on the way out.
*
* The `stat` happens before the read so a revalidation (304) never touches the
* file contents — which is the common case for a returning reader, whose
* browser already holds the previous copy of these hashed assets.
*
* @param req - request, read for `If-None-Match` / `Accept-Encoding`.
* @param res - response to write.
* @param target - absolute file path.
* @param urlPath - the path this file is being served *as* (decides caching).
* @returns false when the file is absent or not a regular file.
*/
async function sendFile(req, res, target, urlPath) {
	let info;
	try {
		info = await stat(target);
	} catch {
		return false;
	}
	if (!info.isFile()) return false;
	const contentType = contentTypeOf(target);
	const etag = etagOf(info.size, info.mtimeMs);
	const validators = {
		etag,
		"last-modified": info.mtime.toUTCString(),
		"cache-control": cacheControlFor(urlPath),
		vary: "accept-encoding"
	};
	if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
		res.writeHead(304, validators);
		res.end();
		return true;
	}
	const body = await readFile(target);
	const encoding = isCompressible(contentType) && body.byteLength >= 1024 ? negotiateEncoding(req.headers["accept-encoding"]) : null;
	if (encoding === null) {
		res.writeHead(200, {
			...validators,
			"content-type": contentType,
			"content-length": body.byteLength
		});
		res.end(body);
		return true;
	}
	const packed = await compressBody(`${target}\0${info.mtimeMs}\0${encoding}`, body, encoding);
	res.writeHead(200, {
		...validators,
		"content-type": contentType,
		"content-encoding": encoding,
		"content-length": packed.byteLength
	});
	res.end(packed);
	return true;
}
/**
* Serve one asset, falling back to the SPA entry so client-side state in the URL
* survives a reload.
* @param root - absolute web root.
* @param urlPath - the request path.
* @param req - request, read for revalidation and encoding headers.
* @param res - response to write.
*/
async function serveWebAsset(root, urlPath, req, res) {
	const target = resolveWebPath(root, urlPath);
	if (target === null) {
		res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
		res.end("forbidden\n");
		return;
	}
	if (await sendFile(req, res, target, urlPath)) return;
	if (await sendFile(req, res, path.join(root, "index.html"), "/index.html")) return;
	res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
	res.end("reader UI not built yet — run `pnpm build:web`\n");
}
//#endregion
//#region src/server/index.ts
/**
* Standalone reader server — the reader with no dsh around it.
*
* It serves the very same `/dsh-reader/*` surface the dsh plugin does (one
* handler, one set of services, see `host/services.ts`) on its own port, which
* is what lets any other harness drive the reader over plain HTTP: list the
* library, read a PDF's text, annotate it, search it, ask a model about it.
*
* Two deliberate defaults:
*   - it binds loopback only, because the reader can write to your PDFs;
*   - an empty `roots` list serves nothing, because the gate denies every path
*     when it has no root to allow. Opening a library is an explicit act.
*
* @module dsh-reader/server
*/
/** API prefix the client half calls; same origin, so nothing configures it. */
const READER_API_PREFIX = "/dsh-reader";
/** Root-list endpoint the standalone UI reads to offer a choice. */
const ROOTS_ROUTE = `${READER_API_PREFIX}/roots`;
/** Built UI directory: `web/`, a sibling of the compiled server bundle. */
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web");
/**
* Start the reader on its own port.
* @param config - resolved configuration; defaults to loading the config file.
* @returns the running server (resolve after the port is actually bound).
*/
async function startReaderServer(config = loadReaderConfig()) {
	const services = createReaderServices({
		gate: createRootGate(() => config.roots),
		llm: new OpenAiLlmChannel(config.models),
		storageDir: config.storageDir
	});
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://reader.invalid");
		if (url.pathname === ROOTS_ROUTE) {
			res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({
				ok: true,
				value: { roots: config.roots }
			}));
			return;
		}
		if (url.pathname === READER_API_PREFIX || url.pathname.startsWith(`${READER_API_PREFIX}/`)) {
			services.handler(req, res).catch((error) => {
				console.error("[dsh-reader] unhandled request failure", error);
				if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
				res.end();
			});
			return;
		}
		serveWebAsset(WEB_DIR, url.pathname, req, res).catch((error) => {
			console.error("[dsh-reader] static file failure", error);
			if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
			res.end();
		});
	});
	return await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : config.port;
			resolve({
				config,
				url: `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${port}`,
				services,
				close: async () => await new Promise((done, fail) => {
					server.close((error) => {
						error === void 0 ? done() : fail(error);
					});
				})
			});
		});
	});
}
/** Human-readable startup lines (also the operator's first troubleshooting stop). */
function describeStartup(server, configPath) {
	const { config } = server;
	return [
		`dsh-reader listening on ${server.url} (API base ${server.url}/dsh-reader)`,
		`config:   ${configPath}`,
		`roots:    ${config.roots.length === 0 ? "(none — every request will be denied)" : config.roots.join(", ")}`,
		`storage:  ${config.storageDir}`,
		`models:   ${config.models.length} route(s) across ${new Set(config.models.map((model) => model.provider)).size} provider(s)`,
		config.roots.length === 0 ? "Add a root to the config file (a library is <root>/library), then restart." : `Open ${server.url}/ in a browser for the standalone reader UI.`
	];
}
/** Run the server when this module is the process entry point. */
async function main() {
	let config;
	try {
		config = loadReaderConfig();
	} catch (error) {
		if (error instanceof ReaderConfigError) {
			console.error(`[dsh-reader] ${error.message}`);
			process.exitCode = 1;
			return;
		}
		throw error;
	}
	const server = await startReaderServer(config);
	for (const line of describeStartup(server, defaultConfigPath())) console.log(line);
	const shutdown = (signal) => {
		console.log(`[dsh-reader] ${signal} received, shutting down`);
		server.close().then(() => process.exit(0), (error) => {
			console.error("[dsh-reader] shutdown failed", error);
			process.exit(1);
		});
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}
const entry = process.argv[1];
if (entry !== void 0 && import.meta.url === pathToFileURL(entry).href) main().catch((error) => {
	console.error("[dsh-reader] failed to start", error);
	process.exit(1);
});
//#endregion
export { startReaderServer };
