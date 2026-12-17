/**
 * Tests for the citation-graph helpers: reference↔title matching (with the
 * minimum-length guard), graph building / dedupe / no-self edges, circle
 * layout, stats; plus a host end-to-end build over two real on-disk PDFs.
 * @module dsh-reader/tests/citations
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildCitationGraph,
  citeStats,
  citeTitleFingerprint,
  layoutCircle,
  referenceCitesPaper,
  type CitePaperRefs,
} from '../src/core/citations.ts'
import { CitationService } from '../src/host/citations.ts'
import { ReferencesService } from '../src/host/references.ts'
import type { LibraryService } from '../src/host/library.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

describe('referenceCitesPaper', () => {
  it('matches a reference that contains the paper title', () => {
    expect(referenceCitesPaper(
      'K. Lee. Reinforcement learning for robot manipulation. IEEE 2023.',
      'Reinforcement Learning for Robot Manipulation',
    )).toBe(true)
  })

  it('rejects short / noisy titles and unrelated references', () => {
    expect(referenceCitesPaper('ICRA is a venue.', 'ICRA')).toBe(false)
    expect(referenceCitesPaper('something completely different here', 'Reinforcement Learning for Robot Manipulation')).toBe(false)
  })
})

describe('paper-inbox file names (the 0-edge regression)', () => {
  // The library stores PDFs as `<slug-of-title>-<arxiv id>.pdf` (paper-inbox
  // convention), but a reference prints the title with no id at all. Before the
  // fingerprint stripped the id tail, the containment test could never hold and
  // the citation panel rendered every node with zero edges.
  const FILE_A = 'tacforesight-force-guided-tactile-world-model-2606.11184v1'
  const FILE_B = 'tactspace-learning-a-physics-enriched-shared-2606.18959v1'

  it('drops the arXiv id tail from a file-name title', () => {
    expect(citeTitleFingerprint(FILE_A)).toBe('tacforesight force guided tactile world model')
    expect(citeTitleFingerprint(FILE_B)).toBe('tactspace learning a physics enriched shared')
    // A versionless id is stripped too, and a title that merely contains
    // digits mid-string keeps them.
    expect(citeTitleFingerprint('some-paper-2606.11184')).toBe('some paper')
    expect(citeTitleFingerprint('vision 2026 benchmark')).toBe('vision 2026 benchmark')
  })

  it('matches a reference to the file name it belongs to', () => {
    expect(referenceCitesPaper(
      'Y. Zhang et al. TacForesight: Force-Guided Tactile World Model. arXiv preprint, 2026.',
      FILE_A,
    )).toBe(true)
    expect(referenceCitesPaper(
      'L. Wang et al. TactSpace: Learning a Physics-Enriched Shared Representation. 2026.',
      FILE_B,
    )).toBe(true)
  })

  it('matches a truncated file-name title against the full printed title', () => {
    // paper-inbox truncates long titles; the truncation still yields a prefix of
    // the printed title, so whole-fingerprint containment recovers this edge.
    const truncated = 'learning-physical-interaction-a-survey-of-2608.07558v1'
    expect(referenceCitesPaper(
      'Q. Li. Learning Physical Interaction: A Survey of Tactile Representation Learning. 2026.',
      truncated,
    )).toBe(true)
  })

  it('matches when the reference omits the subtitle the file name kept', () => {
    // The reference prints only the main title; the file-name fingerprint keeps
    // going past it, so whole-string containment fails and only the
    // long-enough-PREFIX rule can recover the edge.
    const file = 'star-sparse-tactile-representation-learning-in-2609.12549v2'
    expect(referenceCitesPaper(
      'J. Wu et al. STAR: Sparse Tactile Representation. arXiv, 2026.',
      file,
    )).toBe(true)
  })

  it('matches a reference whose text layer truncated mid-title', () => {
    // The other direction of truncation: the REFERENCE is the short side, and
    // what survives is a contiguous chunk of the title. Only a chunk long
    // enough to be more than shared vocabulary may claim it this way.
    expect(referenceCitesPaper(
      'Force-Guided Tactile World Model.',
      FILE_A,
    )).toBe(true)
    // ... while a two-word fragment still may not.
    expect(referenceCitesPaper('Tactile world.', FILE_A)).toBe(false)
  })

  it('still rejects a title that is merely shared vocabulary', () => {
    // Guards the prefix rule: a generic short prefix must not match.
    expect(referenceCitesPaper('A study of tactile sensing. 2024.', 'tactile-representation-2609.00001v1')).toBe(false)
  })

  it('draws the edge between two paper-inbox named papers', () => {
    const papers: CitePaperRefs[] = [
      { paper: { rel: `正式/${FILE_A}/${FILE_A}.pdf`, title: FILE_A }, refs: ['X. TactSpace: Learning a Physics-Enriched Shared Representation. 2026.'] },
      { paper: { rel: `正式/${FILE_B}/${FILE_B}.pdf`, title: FILE_B }, refs: [] },
    ]
    const graph = buildCitationGraph(papers)
    expect(graph.edges).toHaveLength(1)
    expect(graph.edges[0]?.source).toContain(FILE_A)
    expect(graph.edges[0]?.target).toContain(FILE_B)
    expect(citeStats(graph).edges).toBe(1)
  })
})

describe('buildCitationGraph', () => {
  const papers: CitePaperRefs[] = [
    { paper: { rel: 'A.pdf', title: 'Reinforcement Learning for Robot Manipulation' }, refs: ['Wikipedia. Adaptive Tactile Sensing Platform. 2021.'] },
    { paper: { rel: 'B.pdf', title: 'Adaptive Tactile Sensing Platform' }, refs: ['A paper citing A. Reinforcement learning for robot manipulation. 2020.'] },
    { paper: { rel: 'C.pdf', title: 'Unrelated Survey' }, refs: [] },
  ]

  it('draws edges from citing to cited, no self-edges, deduped', () => {
    const graph = buildCitationGraph(papers)
    expect(graph.papers).toHaveLength(3)
    const has = (source: string, target: string): boolean => graph.edges.some((e) => e.source === source && e.target === target)
    expect(has('A.pdf', 'B.pdf')).toBe(true) // A's ref lists B's title
    expect(has('B.pdf', 'A.pdf')).toBe(true) // B's ref lists A's title
    expect(has('C.pdf', 'A.pdf')).toBe(false)
    expect(has('C.pdf', 'B.pdf')).toBe(false)
    expect(graph.edges.filter((e) => e.source === e.target)).toHaveLength(0)
  })

  it('carries a via snippet for tooltips', () => {
    const graph = buildCitationGraph(papers)
    const edge = graph.edges.find((e) => e.source === 'A.pdf')
    expect(edge?.via ?? '').toContain('Adaptive Tactile Sensing Platform')
  })
})

describe('layoutCircle / citeStats', () => {
  it('places the first node at the top and spreads the rest clockwise', () => {
    const papers = [{ rel: '1.pdf', title: 'One' }, { rel: '2.pdf', title: 'Two' }, { rel: '3.pdf', title: 'Three' }]
    const nodes = layoutCircle(papers, 100, 100, 50)
    expect(nodes).toHaveLength(3)
    expect(nodes[0]?.x).toBeCloseTo(100)
    expect(nodes[0]?.y).toBeCloseTo(50) // top
    expect(nodes[1]?.x).toBeGreaterThan(nodes[0]!.x)
  })

  it('counts nodes / edges / citing papers', () => {
    const graph = {
      papers: [{ rel: 'A.pdf', title: 'A' }, { rel: 'B.pdf', title: 'B' }, { rel: 'C.pdf', title: 'C' }],
      edges: [{ source: 'A.pdf', target: 'B.pdf' }, { source: 'A.pdf', target: 'C.pdf' }],
    }
    expect(citeStats(graph)).toEqual({ nodes: 3, edges: 2, citing: 1 })
  })
})

describe('CitationService (host, end to end)', () => {
  let cwd: string
  let service: CitationService
  const PAPER_A = 'Reinforcement Learning for Robot Manipulation.pdf'
  const PAPER_B = 'Adaptive Tactile Sensing Platform.pdf'

  beforeAll(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-reader-citations-'))
    const libDir = path.join(cwd, 'library')
    await fs.mkdir(libDir, { recursive: true })
    // Two minimal PDFs; one references the other's title by name.
    await fs.writeFile(path.join(libDir, PAPER_A), buildPdf('Abstract A body.\nReferences\n[1] Adaptive Tactile Sensing Platform. IEEE 2023.'))
    await fs.writeFile(path.join(libDir, PAPER_B), buildPdf('Abstract B body.\nNo references here.'))
    const gate: WorkspaceGate = async (c) => ({ ok: true, canonical: await fs.realpath(c) })
    const library = {
      readFile: async (_cwd: string, rel: string) => {
        const data = await fs.readFile(path.join(libDir, rel))
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        return { ok: true, value: { data: bytes, mime: 'application/pdf', size: bytes.byteLength } }
      },
    } as unknown as LibraryService
    service = new CitationService(gate, new ReferencesService(library))
  })

  afterAll(async () => {
    await fs.rm(cwd, { recursive: true, force: true })
  })

  it('finds the citing edge between the two on-disk papers', async () => {
    const result = await service.build(cwd)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.papers).toHaveLength(2)
      const edge = result.value.edges.find((e) => e.source === PAPER_A)
      expect(edge?.target).toBe(PAPER_B)
    }
  })
})

/** Minimal single-page PDF whose text layer carries the given lines. */
function buildPdf(body: string): Uint8Array {
  const lines = body.split('\n')
  const ops = lines.map((line, index) => `${index === 0 ? 'BT /F1 10 Tf 20 700 Td' : '0 -14 Td'}(${line})Tj`).join('\n') + '\nET'
  const stream = Buffer.from(ops, 'utf8')
  const pdf = [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 700]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    `4 0 obj<</Length ${stream.length}>>stream`,
    stream.toString(),
    'endstream endobj',
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
    'trailer<</Size 6/Root 1 0 R>>',
    '%%EOF',
  ].join('\n')
  return new Uint8Array(Buffer.from(pdf, 'utf8'))
}
