/**
 * Table pure helpers (shared): convert a GFM markdown table to CSV (and
 * back), and locate a markdown table inside a (possibly prose-wrapped) model
 * reply. Used by the region-recognition "table" task (feature E) — the vision
 * model emits a markdown table, this module turns it into copyable CSV.
 * No Node or DOM APIs — unit-testable.
 * @module dsh-reader/core/table
 */
/** Split one markdown table row into its cells (respects escaped \|). */
export function splitMarkdownRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith('|'))
        trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|'))
        trimmed = trimmed.slice(0, -1);
    const cells = [];
    let buffer = '';
    let escaped = false;
    for (const char of trimmed) {
        if (escaped) {
            buffer += char;
            escaped = false;
            continue;
        }
        if (char === '\\') {
            escaped = true;
            continue;
        }
        if (char === '|') {
            cells.push(buffer.trim());
            buffer = '';
            continue;
        }
        buffer += char;
    }
    cells.push(buffer.trim());
    return cells;
}
/** Whether a line is a markdown table separator row (|---|...). */
export function isTableDivider(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');
}
/**
 * Parse the first markdown table in a text block into rows of cells. Returns
 * [] when no table is present. The header row is row 0; divider rows are
 * dropped.
 */
export function parseMarkdownTable(text) {
    const lines = text.split('\n');
    let headerIndex = -1;
    for (let index = 0; index < lines.length; index += 1) {
        if (lines[index].trim().startsWith('|')) {
            headerIndex = index;
            break;
        }
    }
    if (headerIndex < 0)
        return [];
    const rows = [];
    for (let index = headerIndex; index < lines.length; index += 1) {
        const line = lines[index].trim();
        if (line === '') {
            // A blank line ends the table.
            if (rows.length > 0)
                break;
            continue;
        }
        if (!line.startsWith('|')) {
            // The first non-table line after the table started ends it.
            if (rows.length > 0)
                break;
            continue;
        }
        if (index === headerIndex + 1 && isTableDivider(line))
            continue;
        rows.push(splitMarkdownRow(line));
    }
    return rows;
}
/** Escape one cell for CSV output (RFC-style quoting). */
export function csvCell(value) {
    if (/[",\r\n]/.test(value)) {
        return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
}
/** Convert parsed table rows to a CSV string. */
export function tableToCsv(rows) {
    return rows.map((row) => row.map((cell) => csvCell(String(cell))).join(',')).join('\n');
}
/** Rebuild a clean GFM markdown table from parsed rows. */
export function tableToMarkdown(rows) {
    if (rows.length === 0)
        return '';
    const out = [];
    const render = (row) => {
        const cells = rows[0]?.length ?? 1;
        const padded = [...row];
        while (padded.length < cells)
            padded.push('');
        return `| ${padded.map((cell) => String(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
    };
    out.push(render(rows[0]));
    out.push(`| ${(rows[0] ?? []).map(() => '---').join(' | ')} |`);
    for (let index = 1; index < rows.length; index += 1) {
        out.push(render(rows[index]));
    }
    return out.join('\n');
}
/** Extract and convert the first markdown table in a model reply to CSV. */
export function extractTableCsv(text) {
    const rows = parseMarkdownTable(text);
    if (rows.length === 0)
        return { markdown: '', csv: '', rowCount: 0 };
    // Pad short rows so CSV columns stay aligned.
    const width = Math.max(...rows.map((row) => row.length));
    const padded = rows.map((row) => {
        const next = [...row];
        while (next.length < width)
            next.push('');
        return next;
    });
    return {
        markdown: tableToMarkdown(padded),
        csv: tableToCsv(padded),
        rowCount: padded.length - 1,
    };
}
