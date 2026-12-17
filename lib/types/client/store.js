/**
 * Framework-free state core of the reader: a small library store built on the
 * same subscribe/getSnapshot primitive as the sibling panels, so every
 * decision lives outside React (StrictMode-safe). Async work (directory and
 * annotation fetches) runs in the action layer.
 * @module dsh-reader/client/store
 */
/** Directory part of a rel path ('' when the path is at the library root). */
function srcDirOf(rel) {
    const index = rel.lastIndexOf('/');
    return index > 0 ? rel.slice(0, index) : '';
}
/** Basename of a rel path. */
function basenameOf(rel) {
    const index = rel.lastIndexOf('/');
    return index >= 0 ? rel.slice(index + 1) : rel;
}
/** Create a state handle with an immutable snapshot (new object per update). */
export function createState(initial) {
    let state = initial;
    const listeners = new Set();
    return {
        getSnapshot: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        update(fn) {
            const next = fn(state);
            if (next === state)
                return;
            state = next;
            for (const listener of listeners)
                listener();
        },
    };
}
/** Whether two annotation rects are close enough to be the same mark. */
function sameRect(a, b) {
    return Math.abs(a[0] - b[0]) < 2 && Math.abs(a[1] - b[1]) < 2 && Math.abs(a[2] - b[2]) < 2 && Math.abs(a[3] - b[3]) < 2;
}
/** Merge a patch into one progress record (missing fields keep their defaults). */
function mergeProgress(prev, rel, patch) {
    return {
        rel,
        status: patch.status ?? prev?.status ?? 'todo',
        starred: patch.starred ?? prev?.starred ?? false,
        page: patch.page ?? prev?.page ?? 0,
        backlog: patch.backlog ?? prev?.backlog ?? false,
        updatedAt: Date.now(),
    };
}
/** Create the library store wired to one api. */
export function createLibraryStore(api) {
    const handle = createState({
        root: '',
        dirs: {},
        missing: false,
        expanded: [],
        loading: [],
        selected: null,
        selectedName: '',
        annotations: [],
        annotationsLoading: false,
        annotationsError: null,
        selectionQuote: null,
        selectionPage: 1,
        pageText: null,
        pageTextNum: 1,
        totalPages: 0,
        docVersion: 0,
        jump: null,
        gotoPage: null,
        searchFocus: null,
        progresses: {},
        similarSeed: null,
        compareSet: [],
        compareMode: false,
        compareRequest: null,
    });
    /** Load one dir's listing into the cache. */
    const ensureDir = async (root, rel) => {
        const state = handle.getSnapshot();
        if (state.root !== root || state.dirs[rel] !== undefined || state.loading.includes(rel))
            return;
        handle.update((prev) => ({ ...prev, loading: [...prev.loading, rel] }));
        const result = await api.list(root, rel);
        handle.update((prev) => {
            if (prev.root !== root)
                return prev;
            if (rel !== '' && !prev.expanded.includes(rel)) {
                return { ...prev, loading: prev.loading.filter((item) => item !== rel) };
            }
            const dirs = { ...prev.dirs };
            if (result.ok) {
                dirs[rel] = result.value.entries;
                return { ...prev, dirs, missing: rel === '' ? result.value.missing : prev.missing, loading: prev.loading.filter((item) => item !== rel) };
            }
            delete dirs[rel];
            return { ...prev, dirs, loading: prev.loading.filter((item) => item !== rel) };
        });
    };
    /** Drop cached subtrees under a collapsed dir (its own key included). */
    const dropSubtree = (dirs, rel) => {
        const prefix = rel === '' ? '' : `${rel}/`;
        const next = {};
        for (const key of Object.keys(dirs)) {
            if (rel !== '' && (key === rel || key.startsWith(prefix)))
                continue;
            next[key] = dirs[key];
        }
        return next;
    };
    /** Load annotations for the open PDF (guarded against switches). */
    const loadAnnotationsFor = async (root, rel) => {
        handle.update((prev) => (prev.root === root && prev.selected === rel ? { ...prev, annotationsLoading: true } : prev));
        const result = await api.listAnnotations(root, rel);
        handle.update((prev) => {
            if (prev.root !== root || prev.selected !== rel)
                return prev;
            if (!result.ok)
                return { ...prev, annotations: [], annotationsLoading: false, annotationsError: result.error.message };
            return { ...prev, annotations: result.value, annotationsLoading: false, annotationsError: null };
        });
    };
    /** Load the per-workspace reading-progress records (guarded against root switches). */
    const loadProgressInto = async (root) => {
        const result = await api.listProgress(root);
        handle.update((prev) => {
            if (prev.root !== root)
                return prev;
            if (!result.ok)
                return prev;
            return { ...prev, progresses: result.value };
        });
    };
    /** Force a PDF reload so in-place annotations re-render from the file. */
    const bumpDocVersion = () => {
        handle.update((prev) => ({ ...prev, docVersion: prev.docVersion + 1 }));
    };
    /** Lowercased extension of a library rel path ('' when none). */
    const extOfRel = (rel) => {
        const base = rel.split('/').pop() ?? rel;
        const dot = base.lastIndexOf('.');
        return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    };
    /** Generate a unique annotation id. */
    const makeAnnotationId = () => `a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    /** Persist several annotations with one PDF reload (idempotent per spot). */
    const writeAnnotations = async (inputs) => {
        const current = handle.getSnapshot();
        if (current.root === '' || current.selected === null || inputs.length === 0)
            return;
        const sent = [];
        for (const input of inputs) {
            const view = {
                id: makeAnnotationId(),
                page: input.page,
                kind: input.kind,
                rect: input.rect,
                quadpoints: input.quadpoints,
                comment: input.comment,
                quote: input.quote,
                color: input.color,
            };
            const result = await api.addAnnotation(current.root, current.selected, { ...input, id: view.id });
            sent.push(result.ok ? { view, ok: true } : { view, ok: false, error: result.error.message });
        }
        const added = sent.filter((item) => item.ok).map((item) => item.view);
        // De-dup within the batch itself first (two identical marks in one write),
        // then against the already-persisted annotations.
        const selfDeduped = added.filter((view, index, all) => all.findIndex((other) => other.page === view.page && other.kind === view.kind && sameRect(other.rect, view.rect)) === index);
        const firstError = sent.find((item) => !item.ok)?.error ?? null;
        handle.update((prev) => {
            if (prev.root !== current.root || prev.selected !== current.selected)
                return prev;
            const unique = selfDeduped.filter((view) => !prev.annotations.some((item) => item.page === view.page && item.kind === view.kind && sameRect(item.rect, view.rect)));
            return { ...prev, annotations: [...prev.annotations, ...unique], annotationsError: firstError };
        });
        if (added.length > 0) {
            bumpDocVersion();
            void loadAnnotationsFor(current.root, current.selected);
        }
    };
    /** Remove several annotations with one PDF reload. */
    const eraseAnnotations = async (ids) => {
        const current = handle.getSnapshot();
        if (current.root === '' || current.selected === null)
            return;
        const uniqueIds = [...new Set(ids)];
        if (uniqueIds.length === 0)
            return;
        const removed = [];
        let firstError = null;
        for (const id of uniqueIds) {
            const result = await api.removeAnnotation(current.root, current.selected, id);
            if (result.ok)
                removed.push(id);
            else if (firstError === null)
                firstError = result.error.message;
        }
        handle.update((prev) => {
            if (prev.root !== current.root || prev.selected !== current.selected)
                return prev;
            return { ...prev, annotations: prev.annotations.filter((item) => !removed.includes(item.id)), annotationsError: firstError };
        });
        if (removed.length > 0) {
            bumpDocVersion();
            void loadAnnotationsFor(current.root, current.selected);
        }
    };
    const store = Object.assign(handle, {
        setRoot(root) {
            handle.update((prev) => (prev.root === root ? prev : {
                ...prev,
                root,
                dirs: {},
                missing: false,
                expanded: [],
                loading: [],
                selected: null,
                selectedName: '',
                annotations: [],
                annotationsLoading: false,
                annotationsError: null,
                selectionQuote: null,
                selectionPage: 1,
                pageText: null,
                pageTextNum: 1,
                totalPages: 0,
                progresses: {},
                similarSeed: null,
                compareSet: [],
                compareMode: false,
                compareRequest: null,
            }));
            if (root !== '') {
                void ensureDir(root, '');
                void loadProgressInto(root);
            }
        },
        toggleDir(rel) {
            const state = handle.getSnapshot();
            const expanded = state.expanded.includes(rel);
            if (expanded) {
                handle.update((prev) => ({
                    ...prev,
                    expanded: prev.expanded.filter((item) => item !== rel),
                    dirs: dropSubtree(prev.dirs, rel),
                }));
            }
            else {
                handle.update((prev) => ({ ...prev, expanded: [...prev.expanded, rel] }));
                void ensureDir(state.root, rel);
            }
        },
        openPdf(rel) {
            const name = rel.split('/').pop() ?? rel;
            const state = handle.getSnapshot();
            if (state.selected !== rel) {
                const isPdf = extOfRel(rel) === 'pdf';
                handle.update((prev) => ({ ...prev, selected: rel, selectedName: name, annotations: [], annotationsLoading: isPdf, annotationsError: null }));
                if (state.root !== '' && isPdf)
                    void loadAnnotationsFor(state.root, rel);
                // Auto-mark "reading" the first time a file is opened; a deliberately
                // finished file stays "done" until the user opens it again knowingly.
                if (state.root !== '') {
                    const prev = state.progresses[rel];
                    if (prev === undefined || prev.status === 'todo')
                        void this.markStatus(rel, 'reading');
                }
            }
        },
        async addAnnotation(input) {
            await writeAnnotations([input]);
        },
        async addAnnotations(inputs) {
            await writeAnnotations(inputs);
        },
        async removeAnnotation(id) {
            await eraseAnnotations([id]);
        },
        async removeAnnotations(ids) {
            await eraseAnnotations(ids);
        },
        async updateAnnotation(id, contents) {
            const current = handle.getSnapshot();
            if (current.root === '' || current.selected === null)
                return;
            const result = await api.updateAnnotation(current.root, current.selected, id, contents);
            if (!result.ok) {
                handle.update((prev) => (prev.root === current.root && prev.selected === current.selected ? { ...prev, annotationsError: result.error.message } : prev));
                return;
            }
            handle.update((prev) => {
                if (prev.root !== current.root || prev.selected !== current.selected)
                    return prev;
                return {
                    ...prev,
                    annotations: prev.annotations.map((item) => (item.id === id ? { ...item, comment: contents } : item)),
                    annotationsError: null,
                };
            });
            bumpDocVersion();
            void loadAnnotationsFor(current.root, current.selected);
        },
        setSelection(quote, page) {
            handle.update((prev) => (prev.selectionQuote === quote && prev.selectionPage === page ? prev : { ...prev, selectionQuote: quote, selectionPage: page }));
        },
        clearSelection() {
            handle.update((prev) => (prev.selectionQuote === null ? prev : { ...prev, selectionQuote: null }));
        },
        setPageText(page, text) {
            handle.update((prev) => (prev.pageTextNum === page && prev.pageText === text ? prev : { ...prev, pageText: text, pageTextNum: page }));
        },
        setTotalPages(count) {
            handle.update((prev) => (prev.totalPages === count ? prev : { ...prev, totalPages: count }));
        },
        refresh() {
            const state = handle.getSnapshot();
            if (state.root === '')
                return;
            void ensureDir(state.root, '');
        },
        async reloadDir(rel) {
            const state = handle.getSnapshot();
            if (state.root === '')
                return;
            // Drop the cached listing (and any expanded subtree) so ensureDir refetches.
            handle.update((prev) => {
                const dirs = dropSubtree(prev.dirs, rel);
                return { ...prev, dirs, loading: prev.loading.filter((item) => item !== rel) };
            });
            void ensureDir(state.root, rel);
        },
        async syncReview(dir) {
            const state = handle.getSnapshot();
            if (state.root === '')
                return null;
            const result = await api.reviewSync(state.root, dir);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return null;
            }
            // The index file itself may have just been created: refresh its listing.
            this.reloadDir(dir);
            return result.value;
        },
        async moveFile(rel, dstDir) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.move(state.root, rel, dstDir);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            this.reloadDir(srcDirOf(rel));
            this.reloadDir(srcDirOf(dstDir));
            // If the moved file was open, follow it to its new path.
            if (state.selected === rel) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, selected: result.value.path, selectedName: basenameOf(result.value.path) } : prev));
            }
            return true;
        },
        async copyFile(rel, dstDir) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.copy(state.root, rel, dstDir);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            this.reloadDir(srcDirOf(dstDir));
            return true;
        },
        async promoteFile(rel) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.promote(state.root, rel);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            // The source always lives under tmp/ ('' = tmp listing), and the target
            // under 正式/; refresh both, then follow an open PDF to its new path.
            this.reloadDir(srcDirOf(rel));
            this.reloadDir('正式');
            if (state.selected === rel) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, selected: result.value.path, selectedName: basenameOf(result.value.path) } : prev));
            }
            return true;
        },
        async trashFile(rel) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.remove(state.root, rel);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            this.reloadDir(srcDirOf(rel));
            if (state.selected === rel) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, selected: null, selectedName: '', annotations: [], docVersion: prev.docVersion + 1 } : prev));
            }
            return true;
        },
        async purgeFile(rel) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.expunge(state.root, rel);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            this.reloadDir(srcDirOf(rel));
            if (state.selected === rel) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, selected: null, selectedName: '', annotations: [], docVersion: prev.docVersion + 1 } : prev));
            }
            return true;
        },
        async saveMarkdown(rel, content) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return false;
            const result = await api.writeMarkdown(state.root, rel, content);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return false;
            }
            // Force the markdown stage to reload the saved text on refresh.
            handle.update((prev) => (prev.root === state.root ? { ...prev, docVersion: prev.docVersion + 1 } : prev));
            return true;
        },
        async markStatus(rel, status) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return;
            handle.update((prev) => (prev.root === state.root ? {
                ...prev,
                progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { status }) },
            } : prev));
            const result = await api.setProgress(state.root, rel, { status });
            if (result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev));
            }
        },
        async toggleStar(rel) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return;
            const nextStarred = !(state.progresses[rel]?.starred ?? false);
            handle.update((prev) => (prev.root === state.root ? {
                ...prev,
                progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { starred: nextStarred }) },
            } : prev));
            const result = await api.setProgress(state.root, rel, { starred: nextStarred });
            if (result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev));
            }
        },
        async toggleBacklog(rel) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return;
            const nextBacklog = !(state.progresses[rel]?.backlog ?? false);
            handle.update((prev) => (prev.root === state.root ? {
                ...prev,
                progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { backlog: nextBacklog }) },
            } : prev));
            const result = await api.setProgress(state.root, rel, { backlog: nextBacklog });
            if (result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev));
            }
        },
        async savePage(rel, page) {
            const state = handle.getSnapshot();
            if (state.root === '' || rel === '')
                return;
            handle.update((prev) => (prev.root === state.root ? {
                ...prev,
                progresses: { ...prev.progresses, [rel]: mergeProgress(prev.progresses[rel], rel, { page }) },
            } : prev));
            const result = await api.setProgress(state.root, rel, { page });
            if (result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, progresses: { ...prev.progresses, [rel]: result.value } } : prev));
            }
        },
        requestSimilar(title, mode = 'search') {
            const current = handle.getSnapshot();
            if (current.similarSeed !== null && current.similarSeed.title === title && current.similarSeed.mode === mode)
                return;
            handle.update((prev) => ({ ...prev, similarSeed: { title, mode, nonce: Date.now() } }));
        },
        claimSimilarSeed() {
            handle.update((prev) => (prev.similarSeed === null ? prev : { ...prev, similarSeed: null }));
        },
        compareOpen() {
            handle.update((prev) => (prev.compareRequest === null ? { ...prev, compareRequest: { nonce: Date.now() } } : prev));
        },
        toggleCompare(rel) {
            if (rel === '' || extOfRel(rel) !== 'pdf')
                return;
            handle.update((prev) => {
                const already = prev.compareSet.includes(rel);
                if (already)
                    return { ...prev, compareSet: prev.compareSet.filter((item) => item !== rel) };
                if (prev.compareSet.length >= 4)
                    return prev;
                return { ...prev, compareSet: [...prev.compareSet, rel] };
            });
        },
        clearCompare() {
            handle.update((prev) => (prev.compareSet.length === 0 && !prev.compareMode ? prev : { ...prev, compareSet: [], compareMode: false }));
        },
        setCompareMode(on) {
            handle.update((prev) => (prev.compareMode === on ? prev : { ...prev, compareMode: on }));
        },
        requestCompare() {
            handle.update((prev) => ({ ...prev, compareRequest: { nonce: Date.now() } }));
        },
        claimCompareRequest() {
            handle.update((prev) => (prev.compareRequest === null ? prev : { ...prev, compareRequest: null }));
        },
        async exportNotes() {
            const state = handle.getSnapshot();
            if (state.root === '' || state.selected === null)
                return { ok: false };
            const result = await api.exportAnnotations(state.root, state.selected);
            if (!result.ok) {
                handle.update((prev) => (prev.root === state.root ? { ...prev, annotationsError: result.error.message } : prev));
                return { ok: false };
            }
            // The new sidecar should appear in the library tree right away.
            this.reloadDir(srcDirOf(state.selected));
            return { ok: true, file: result.value.file };
        },
        jumpToAnnotation(id, page) {
            handle.update((prev) => ({ ...prev, jump: { id, page, nonce: Date.now() } }));
        },
        clearJump() {
            handle.update((prev) => (prev.jump === null ? prev : { ...prev, jump: null }));
        },
        goToPage(page) {
            const state = handle.getSnapshot();
            if (state.gotoPage !== null && state.gotoPage.page === page)
                return;
            handle.update((prev) => ({ ...prev, gotoPage: { page, nonce: Date.now() } }));
        },
        clearGotoPage() {
            handle.update((prev) => (prev.gotoPage === null ? prev : { ...prev, gotoPage: null }));
        },
        focusSearch(page, keyword, occurrence) {
            handle.update((prev) => ({ ...prev, searchFocus: { page, keyword, occurrence, nonce: Date.now() } }));
        },
        clearSearchFocus() {
            handle.update((prev) => (prev.searchFocus === null ? prev : { ...prev, searchFocus: null }));
        },
    });
    return store;
}
/** Create the reader open controller (starts closed). */
export function createOpenController() {
    const handle = createState({ open: false });
    return Object.assign(handle, {
        toggle() { handle.update((prev) => ({ open: !prev.open })); },
        open() { handle.update((prev) => (prev.open ? prev : { open: true })); },
        close() { handle.update((prev) => (prev.open ? { open: false } : prev)); },
    });
}
