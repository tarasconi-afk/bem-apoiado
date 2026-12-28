import { describe, expect, it } from 'vitest';
import { applyTextEdits } from '../src/stages/manual-edit.ts';

const d = {
  title: 'Título de teste longo o bastante', description: 'Descrição de teste com tamanho suficiente para o schema da página.',
  verdict: { text: 'Resposta curta original.', basis: 'reasoning', claim_ids: ['clm_a'] },
  sections: [{ id: 's1', heading: 'Seção', blocks: [
    { kind: 'paragraph', text: 'Texto original.', basis: 'evidence', claim_ids: ['clm_b'] },
    { kind: 'table', columns: ['a', 'b'], rows: [{ cells: [{ text: 'x', claim_ids: [] }, { text: 'y', claim_ids: [] }] }], caption: 'c' },
  ] }],
} as never;

describe('edição manual', () => {
  it('muda só texto de bloco não-tabela; fontes ficam; espaços normalizados; igual não conta', () => {
    const r = applyTextEdits(d, { verdict: '  Resposta   nova. ', 's1#0': 'Texto original.', 's1#1': 'tentativa na tabela', 's9#0': 'não existe' });
    expect(r.changed).toEqual(['verdict']);
    expect(r.draft.verdict).toEqual({ text: 'Resposta nova.', basis: 'reasoning', claim_ids: ['clm_a'] });
    expect((r.draft as any).sections[0].blocks[1].rows[0].cells[0].text).toBe('x');
    expect((d as any).verdict.text).toBe('Resposta curta original.');
  });

  it('liga evidência já guardada ao bloco com [+clm_x], sem repetir nem tirar as que já estavam', () => {
    const r = applyTextEdits(d, { verdict: 'Resposta com definição. [+clm_c, clm_a]', 's1#0': 'Texto trocado. [+clm_d]' });
    expect(r.draft.verdict).toEqual({ text: 'Resposta com definição.', basis: 'reasoning', claim_ids: ['clm_a', 'clm_c'] });
    expect((r.draft as any).sections[0].blocks[0]).toMatchObject({ text: 'Texto trocado.', claim_ids: ['clm_b', 'clm_d'] });
    expect(applyTextEdits(d, { verdict: 'Veja a nota [1] no fim [clm_c]' }).draft.verdict.claim_ids).toEqual(['clm_a']);
  });

  it('[-clm_y] tira do bloco a evidência que não sustenta mais o texto, junto ou não de [+clm_x], e nunca deixa o bloco sem nenhuma', () => {
    const r = applyTextEdits(d, { verdict: 'Troca de fonte. [+clm_c] [-clm_a]', 's1#0': 'Só tirar. [-clm_b]' });
    expect(r.draft.verdict).toEqual({ text: 'Troca de fonte.', basis: 'reasoning', claim_ids: ['clm_c'] });
    expect((r.draft as any).sections[0].blocks[0]).toMatchObject({ text: 'Só tirar.', claim_ids: ['clm_b'] });
    expect(applyTextEdits(d, { verdict: 'Ordem trocada. [-clm_a] [+clm_c]' }).draft.verdict.claim_ids).toEqual(['clm_c']);
  });

  it('edita cabeçalho, célula, coluna e legenda da tabela, e marca só as linhas alteradas', () => {
    const r = applyTextEdits(d, { 's1#cabecalho': 'Peso suportado', 's1#1.r0.c1': 'y novo [+clm_z]' });
    expect(r.changed).toEqual(['s1#cabecalho', 's1#1.r0']);
    expect((r.draft as any).sections[0].blocks[1].rows[0].cells[1]).toEqual({ text: 'y novo', claim_ids: ['clm_z'] });
    const c = applyTextEdits(d, { 's1#1.col1': 'B', 's1#1.legenda': 'Nova legenda' });
    expect(c.changed).toEqual(['s1#1.r0']);
    expect((c.draft as any).sections[0].blocks[1]).toMatchObject({ columns: ['a', 'B'], caption: 'Nova legenda' });
  });

  it('remove bloco e renumera as refs alteradas; seção vazia sai; parágrafo novo exige evidência', () => {
    const e = structuredClone(d) as any;
    e.sections[0].blocks.push({ kind: 'paragraph', text: 'Terceiro bloco.', basis: 'evidence', claim_ids: ['clm_e'] });
    e.sections.push({ id: 's2', heading: 'Norma', blocks: [{ kind: 'paragraph', text: 'Norma x.', basis: 'evidence', claim_ids: ['clm_n'] }] });
    const r = applyTextEdits(e, { 's1#0': '(remover bloco)', 's1#2': 'Terceiro bloco reescrito.', 's2#0': '(remover bloco)' });
    expect((r.draft as any).sections.map((s: any) => s.id)).toEqual(['s1']);
    expect((r.draft as any).sections[0].blocks.map((b: any) => b.text ?? b.caption)).toEqual(['c', 'Terceiro bloco reescrito.']);
    expect(r.changed).toContain('s1#1');
    expect(r.changed).not.toContain('s1#2');
    expect(applyTextEdits(e, { 's1#novo': 'Sem fonte.' }).changed).toEqual([]);
    expect(applyTextEdits(e, { 's1#novo': 'Com fonte. [+clm_k]' }).changed).toEqual(['s1#3']);
  });

  it('remove linha, renumera a linha alterada abaixo dela e nunca deixa a tabela vazia', () => {
    const e = structuredClone(d) as any;
    const cel = (t: string) => ({ text: t, claim_ids: [] });
    e.sections[0].blocks[1].rows.push({ cells: [cel('l1'), cel('v1')] }, { cells: [cel('l2'), cel('v2')] });
    const r = applyTextEdits(e, { 's1#1.r0': '(remover linha)', 's1#1.r2.c1': 'v2 novo' });
    expect(r.changed).toEqual(['s1#1.r1', 's1#1.r0:removida']);
    expect((r.draft as any).sections[0].blocks[1].rows.map((l: any) => l.cells[1].text)).toEqual(['v1', 'v2 novo']);
    expect((applyTextEdits(d, { 's1#1.r0': '(remover linha)' }).draft as any).sections[0].blocks[1].rows).toHaveLength(1);
  });
});
