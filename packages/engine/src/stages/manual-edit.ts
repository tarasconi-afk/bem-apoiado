import { join } from 'node:path';
import { checkPage, PageSpec } from '@bem-apoiado/core';
import type { FetchLike } from '../llm.ts';
import { writeStage } from '../runs.ts';
import { buildIndex, PAGES_DIR, writeJson } from '../store.ts';
import { auditDraft } from './audit.ts';
import { blockRefs, type Draft } from './draft-schema.ts';
import { styleIssues } from './page.ts';

// Edição manual pelo painel: o editor muda o TEXTO de blocos (resposta curta, parágrafos, avisos); as
// fontes citadas de cada bloco ficam como estão. A regra vale para o editor também: o bloco alterado passa
// pelo gate e pelo auditor; só grava se todos os alterados forem SUSTENTADOS. Tabela fica fora (v1).
// Evidência já guardada (22/12): o texto pode terminar com "[+clm_x, clm_y]" para LIGAR ao bloco fatos que o motor já
// coletou e a página não usou (a definição de "colchão misto" do Inmetro ficou 6 semanas guardada e fora da página que
// recebe essa busca). Só acrescenta; id inexistente é recusado pelo gate e o auditor julga o bloco com os trechos novos.
const LIGAR = /\s*\[\+\s*(clm_[a-z0-9]+(?:\s*,\s*clm_[a-z0-9]+)*)\s*\]$/;
export function separarEvidencias(raw: string): { text: string; ligar: string[] } {
  const t = raw.replace(/\s+/g, ' ').trim();
  const m = LIGAR.exec(t);
  return m ? { text: t.slice(0, m.index).trim(), ligar: m[1]!.split(',').map((x) => x.trim()) } : { text: t, ligar: [] };
}

export type ManualEditOutcome =
  | { status: 'SAVED'; changed: string[] }
  | { status: 'UNCHANGED' }
  | { status: 'REJECTED'; problems: { ref: string; msg: string }[] };

export function applyTextEdits(d: Draft, edits: Record<string, string>): { draft: Draft; changed: string[] } {
  const draft: Draft = structuredClone(d);
  const changed: string[] = [];
  for (const [ref, raw] of Object.entries(edits)) {
    const { text, ligar } = separarEvidencias(raw);
    // Título e descrição para o Google (06/11): sem fonte citada, passam só pelas regras de forma (tamanho, travessão,
    // número na descrição que não está no título).
    if (ref === 'title' || ref === 'description') {
      if (text && text !== draft[ref]) (draft[ref] = text), changed.push(ref);
      continue;
    }
    if (ref === 'verdict') {
      if (text && text !== draft.verdict.text) {
        draft.verdict.text = text;
        draft.verdict.claim_ids = [...new Set([...draft.verdict.claim_ids, ...ligar])];
        changed.push(ref);
      }
      continue;
    }
    const m = /^([^#]+)#(\d+)$/.exec(ref);
    const b = m ? draft.sections.find((s) => s.id === m[1])?.blocks[Number(m[2])] : undefined;
    if (!b || b.kind === 'table' || !text || text === b.text) continue;
    b.text = text;
    if (ligar.length) b.claim_ids = [...new Set([...b.claim_ids, ...ligar])];
    changed.push(ref);
  }
  return { draft, changed };
}

export async function manualEdit(page: PageSpec, edits: Record<string, string>, runId: string, fetchImpl?: FetchLike, now = new Date()): Promise<ManualEditOutcome> {
  const base: Draft = { title: page.title, description: page.description, verdict: page.verdict, sections: page.sections };
  const { draft, changed } = applyTextEdits(base, edits);
  if (!changed.length) return { status: 'UNCHANGED' };
  const touched = new Set(changed);
  const size = [
    ...(touched.has('title') && (draft.title.length < 10 || draft.title.length > 70) ? [{ ref: 'title', msg: `o título tem ${draft.title.length} caracteres; use de 10 a 70` }] : []),
    ...(touched.has('description') && (draft.description.length < 50 || draft.description.length > 160) ? [{ ref: 'description', msg: `a descrição tem ${draft.description.length} caracteres; use de 50 a 160` }] : []),
  ];
  if (size.length) return { status: 'REJECTED', problems: size };
  const idx = buildIndex();
  const spec = PageSpec.parse({ ...page, ...draft });
  const gate = [
    ...checkPage(spec, idx).map((v) => ({ ref: v.where, msg: `${v.code} ${v.detail}` })),
    ...styleIssues(draft).filter((i) => (i.ref && touched.has(i.ref)) || (touched.has('title') && /^title:/.test(i.msg))).map((i) => ({ ref: i.ref ?? 'title', msg: i.msg })),
  ];
  if (gate.length) return { status: 'REJECTED', problems: gate };
  const blocks = new Set([...touched].filter((r) => r !== 'title' && r !== 'description'));
  const a = blocks.size ? await auditDraft(draft, idx.claims, idx.sources, fetchImpl, new Map(), blocks) : { findings: [] };
  writeStage(runId, 'manual-edit', { slug: page.slug, changed, findings: a.findings });
  const bad = a.findings.filter((f) => f.verdict !== 'SUPPORTED');
  if (bad.length) return { status: 'REJECTED', problems: bad.map((f) => ({ ref: f.ref, msg: `${f.verdict}: ${f.problem}${f.fix ? ` Versão que as fontes sustentam: "${f.fix}"` : ''}` })) };
  writeJson(join(PAGES_DIR, `${page.slug}.json`), PageSpec.parse({
    ...spec, updated_at: now.toISOString().slice(0, 10),
    provenance: { ...page.provenance, run_id: `${page.provenance.run_id}+editor:${runId}` },
  }));
  return { status: 'SAVED', changed };
}

// Blocos editáveis (para o formulário do painel), com as fontes citadas de cada um.
export function editableBlocks(page: PageSpec): { ref: string; label: string; text: string; claim_ids: string[] }[] {
  const d: Draft = { title: page.title, description: page.description, verdict: page.verdict, sections: page.sections };
  const heading = new Map(page.sections.map((s) => [s.id, s.heading]));
  return blockRefs(d)
    .filter((u) => !u.ref.includes('.r'))
    .map((u) => ({ ref: u.ref, label: u.ref === 'verdict' ? 'Resposta curta' : `${heading.get(u.ref.split('#')[0]!) ?? ''} · bloco ${Number(u.ref.split('#')[1]) + 1}`, text: u.text, claim_ids: u.claim_ids }));
}
