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
// pelo gate e pelo auditor; só grava se todos os alterados forem SUSTENTADOS.
// Evidência já guardada (22/12): o texto pode terminar com "[+clm_x, clm_y]" para LIGAR ao bloco fatos que o motor já
// coletou e a página não usou (a definição de "colchão misto" do Inmetro ficou 6 semanas guardada e fora da página que
// recebe essa busca). Só acrescenta; id inexistente é recusado pelo gate e o auditor julga o bloco com os trechos novos.
// Retirada (28/12): "[-clm_y]" no fim, antes ou depois do "[+…]". Bloco reescrito com fonte certa continuava citando a
// errada (tabela de duração citando a tabela de peso da Castor). Bloco nunca fica sem nenhuma evidência por esta via.
const MARCA = /\s*\[([+-])\s*(clm_[a-z0-9_]+(?:\s*,\s*clm_[a-z0-9_]+)*)\s*\]$/;
export function separarEvidencias(raw: string): { text: string; ligar: string[]; tirar: string[] } {
  let text = raw.replace(/\s+/g, ' ').trim();
  const ids: Record<string, string[]> = { '+': [], '-': [] };
  for (let m = MARCA.exec(text); m; m = MARCA.exec(text)) {
    ids[m[1]!]!.push(...m[2]!.split(',').map((x) => x.trim()));
    text = text.slice(0, m.index).trim();
  }
  return { text, ligar: ids['+']!, tirar: ids['-']! };
}

export type ManualEditOutcome =
  | { status: 'SAVED'; changed: string[] }
  | { status: 'UNCHANGED' }
  | { status: 'REJECTED'; problems: { ref: string; msg: string }[] };

// Auditoria profunda (28/12): só dava para trocar parágrafo, e os defeitos que mais pesam para o leitor (cabeçalho que
// não diz nada, coluna repetida, linha sem dado, seção de norma que não decide compra) ficavam para o redator pago.
// Refs novas, iguais às do Ferramenta Clara: `<secao>#cabecalho`; `<secao>#i.rN.cM`, `.legenda` e `.colN` (tabela);
// `<secao>#i.rN` = "(remover linha)"; `<secao>#i` = "(remover bloco)"; `<secao>#novo` = parágrafo novo no fim da seção,
// que precisa trazer evidência em [+clm_x]. Remover não afirma nada: não há o que auditar. O resto segue auditado.
export const REMOVER_LINHA = '(remover linha)';
export const REMOVER_BLOCO = '(remover bloco)';

export function applyTextEdits(d: Draft, edits: Record<string, string>): { draft: Draft; changed: string[] } {
  const draft: Draft = structuredClone(d);
  let changed: string[] = [];
  const linhas: { sec: string; bloco: number; linha: number }[] = [];
  const blocos: { sec: string; bloco: number }[] = [];
  const secao = (id: string) => draft.sections.find((s) => s.id === id);
  for (const [ref, raw] of Object.entries(edits)) {
    const { text, ligar, tirar } = separarEvidencias(raw);
    const somar = (ids: string[]) => {
      const n = [...new Set([...ids, ...ligar])].filter((x) => !tirar.includes(x));
      return n.length ? n : ids;
    };
    // Título e descrição para o Google (06/11): sem fonte citada, passam só pelas regras de forma (tamanho, travessão,
    // número na descrição que não está no título).
    if (ref === 'title' || ref === 'description') {
      if (text && text !== draft[ref]) (draft[ref] = text), changed.push(ref);
      continue;
    }
    if (ref === 'verdict') {
      if (text && text !== draft.verdict.text) {
        draft.verdict.text = text;
        draft.verdict.claim_ids = somar(draft.verdict.claim_ids);
        changed.push(ref);
      }
      continue;
    }
    const cab = /^([^#]+)#cabecalho$/.exec(ref);
    if (cab) {
      const s = secao(cab[1]!);
      if (s && text && text !== s.heading) (s.heading = text), changed.push(ref);
      continue;
    }
    const nov = /^([^#]+)#novo$/.exec(ref);
    if (nov) {
      const s = secao(nov[1]!);
      if (s && text && ligar.length) s.blocks.push({ kind: 'paragraph', text, basis: 'evidence', claim_ids: ligar }), changed.push(`${s.id}#${s.blocks.length - 1}`);
      continue;
    }
    const t = /^([^#]+)#(\d+)\.(?:r(\d+)(?:\.c(\d+))?|col(\d+)|legenda)$/.exec(ref);
    if (t) {
      const tb = secao(t[1]!)?.blocks[Number(t[2])];
      if (!tb || tb.kind !== 'table' || !text) continue;
      const todas = () => tb.rows.map((_, i) => `${t[1]}#${t[2]}.r${i}`);
      if (t[4] !== undefined) {
        const cell = tb.rows[Number(t[3])]?.cells[Number(t[4])];
        if (!cell || (cell.text === text && !ligar.length)) continue;
        cell.text = text;
        cell.claim_ids = somar(cell.claim_ids);
        changed.push(`${t[1]}#${t[2]}.r${t[3]}`);
      } else if (t[3] !== undefined) {
        if (text === REMOVER_LINHA && tb.rows[Number(t[3])]) linhas.push({ sec: t[1]!, bloco: Number(t[2]), linha: Number(t[3]) });
      } else if (t[5] !== undefined) {
        if (tb.columns[Number(t[5])] === undefined || tb.columns[Number(t[5])] === text) continue;
        tb.columns[Number(t[5])] = text;
        changed.push(...todas());
      } else if (tb.caption !== text) (tb.caption = text), changed.push(...todas());
      continue;
    }
    const m = /^([^#]+)#(\d+)$/.exec(ref);
    const b = m ? secao(m[1]!)?.blocks[Number(m[2])] : undefined;
    if (b && text === REMOVER_BLOCO) {
      blocos.push({ sec: m![1]!, bloco: Number(m![2]) });
      continue;
    }
    if (!b || b.kind === 'table' || !text || text === b.text) continue;
    b.text = text;
    b.claim_ids = somar(b.claim_ids);
    changed.push(ref);
  }
  // Do fim para o começo e depois das edições, que usam a numeração original; as refs alteradas que mudam de posição são
  // renumeradas, senão o auditor julgaria o bloco vizinho. A tabela nunca fica sem linha nem a página sem seção.
  linhas.sort((x, y) => y.linha - x.linha).forEach((r) => {
    const tb = secao(r.sec)!.blocks[r.bloco]!;
    if (tb.kind !== 'table' || tb.rows.length <= 1) return;
    tb.rows.splice(r.linha, 1);
    const pre = `${r.sec}#${r.bloco}.r`;
    changed = changed.flatMap((c) => {
      const n = c.startsWith(pre) && /^\d+$/.test(c.slice(pre.length)) ? Number(c.slice(pre.length)) : -1;
      return n === r.linha ? [] : n > r.linha ? [`${pre}${n - 1}`] : [c];
    });
    changed.push(`${pre}${r.linha}:removida`);
  });
  blocos.sort((x, y) => y.bloco - x.bloco).forEach((r) => {
    const s = secao(r.sec)!;
    if (s.blocks.length === 1 && draft.sections.length === 1) return;
    s.blocks.splice(r.bloco, 1);
    changed = changed.flatMap((c) => {
      const m = c.includes(':') ? null : /^([^#]+)#(\d+)(\..*)?$/.exec(c);
      if (!m || m[1] !== r.sec) return [c];
      return Number(m[2]) === r.bloco ? [] : Number(m[2]) > r.bloco ? [`${m[1]}#${Number(m[2]) - 1}${m[3] ?? ''}`] : [c];
    });
    changed.push(`${r.sec}#${r.bloco}:removido`);
    if (!s.blocks.length) draft.sections = draft.sections.filter((x) => x !== s);
  });
  return { draft, changed: [...new Set(changed)] };
}

// Tudo o que dá para conferir sem gastar crédito: aplica, valida o schema e passa pelos gates.
export function prepararEdicao(page: PageSpec, edits: Record<string, string>) {
  const base: Draft = { title: page.title, description: page.description, verdict: page.verdict, sections: page.sections };
  const { draft, changed } = applyTextEdits(base, edits);
  const touched = new Set(changed);
  const size = [
    ...(touched.has('title') && (draft.title.length < 10 || draft.title.length > 70) ? [{ ref: 'title', msg: `o título tem ${draft.title.length} caracteres; use de 10 a 70` }] : []),
    ...(touched.has('description') && (draft.description.length < 50 || draft.description.length > 160) ? [{ ref: 'description', msg: `a descrição tem ${draft.description.length} caracteres; use de 50 a 160` }] : []),
  ];
  const idx = buildIndex();
  if (size.length || !changed.length) return { draft, changed, idx, spec: page, gate: size };
  const spec = PageSpec.parse({ ...page, ...draft });
  // Bloco removido muda a conta de repetição e de tabela citada: a seção inteira dele conta como alterada nas regras.
  const secs = new Set(changed.filter((c) => /:removid/.test(c)).map((c) => c.split('#')[0]!));
  const vale = (ref: string) => touched.has(ref) || secs.has(ref.split('#')[0]!);
  const gate = [
    ...checkPage(spec, idx).map((v) => ({ ref: v.where, msg: `${v.code} ${v.detail}` })),
    ...styleIssues(draft).filter((i) => (i.ref && vale(i.ref)) || (touched.has('title') && /^title:/.test(i.msg))).map((i) => ({ ref: i.ref ?? 'title', msg: i.msg })),
  ];
  return { draft, changed, idx, spec, gate };
}

export async function manualEdit(page: PageSpec, edits: Record<string, string>, runId: string, fetchImpl?: FetchLike, now = new Date()): Promise<ManualEditOutcome> {
  const { draft, changed, idx, spec, gate } = prepararEdicao(page, edits);
  if (gate.length) return { status: 'REJECTED', problems: gate };
  if (!changed.length) return { status: 'UNCHANGED' };
  // Título, descrição, cabeçalho e o que foi removido não citam fonte: só os blocos com texto vão ao auditor.
  const blocks = new Set(changed.filter((r) => r !== 'title' && r !== 'description' && !r.endsWith('#cabecalho') && !r.includes(':removid')));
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
