import { cutAtWord } from '../board.ts';
import { plainOutcome } from '../changes.ts';
import { reuseEvidence } from './reuse.ts';
import { ensureAnchors } from './links.ts';
import { ensureSearchLinks } from './search-links.ts';
import { sameIntent, discoverIdeas, promoteIdeas } from './ideas.ts';
import { live, newRunId, writeStage } from '../runs.ts';
import { fetchSnapshot, hasKey, homeOrder, HOME_ORDER_FILE, latestSnapshot, opportunities } from '../gsc.ts';
import { firstForbidden, motivoInadequado, textoDoProduto, tiposParaProduto } from '@bem-apoiado/core';
import { nextReaudit, reauditPage } from './reaudit.ts';
import { MODELS } from '../models.ts';
import { BRIEF_SYSTEM, BriefOut, ensureImages } from '../images.ts';
import { applyCalibration, calibrate, loadVerdicts } from '../feedback.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { callJson, creditsLeft, creditsSpent, LlmError } from '../llm.ts';
import { loadNiche } from '../niche.ts';
import { creditsThisMonth, SearchError } from '../search.ts';
import { buildIndex as indiceDeEvidencias, DATA, loadAdequacao, loadPages, loadProducts, loadTopics, readState, ROOT, STATE_DIR, writeJson, writeState } from '../store.ts';
import { TopicBrief, type PageSpec, type Product } from '@bem-apoiado/core';
import { findProductsFromAmazon } from './products.ts';
import { REFRESH_AFTER_DAYS, refreshProducts } from './refresh.ts';
import { discoverSources, loadRegistry, makersFor } from './discover.ts';
import { decisionReadiness, logReadiness, NOTE_PREFIX, saveRules, type Readiness } from './readiness.ts';
import { editPage } from './edit.ts';
import { improveTopic, MAX_IMPROVE_ATTEMPTS, retryOff } from './improve.ts';
import { buildPage, styleIssues } from './page.ts';
import { failureCause, reviewMetrics, reviewPage } from './review.ts';
import { adjustWithResearch } from './requests.ts';
import { withoutDuplicates } from './duplicates.ts';
import { planTopic } from './plan.ts';
import { maintainSnippet } from './snippet.ts';
import { loadTopic, research } from './research.ts';

// Piloto automático: um ciclo = uma pauta, do plano à página revisada. Não mexe em git (o script
// de ciclo faz isso); só escreve em data/ e deixa um resumo para o PR em .pr/.

const Queue = z.object({
  items: z.array(z.object({ query: z.string().min(3), added_at: z.string(), origin: z.string().default('manual') })),
});

// Fila editada pelo painel: adiciona no fim (sem duplicar) ou remove pela consulta exata.
// Corta texto editorial para a lista de etapas SEM partir palavra (28/10, o editor leu "conforme frio,
// volume, uso ou prefe" no cartao). Mensagem de erro tecnica continua cortada como estava: ali o que importa
// e o inicio, e ninguem le aquilo como frase.
const corte = (t: string, max: number) => {
  const c = cutAtWord(t, max);
  return c.length < t.length ? `${c}…` : c;
};

// Mesma intenção de algo que já existe (12/11, auditoria: "pillow top" entrou pelo painel ao lado da página de mais
// impressões do site, e "suporte para notebook vale a pena" ao lado de "suporte para notebook: qual escolher"). A
// promoção de ideias já filtrava; o painel, não. Devolve o motivo, ou null.
export function recusaDaFila(query: string, conhecidas: { label: string; slug: string }[]): string | null {
  const gemea = conhecidas.find((k) => k.slug !== slugOf(query) && sameIntent(query, k.label, true));
  return gemea ? `mesma intenção de ${gemea.slug}` : null;
}
export function conhecidasDaFila(): { label: string; slug: string }[] {
  const path = join(DATA, 'queue.json');
  const fila = existsSync(path) ? Queue.parse(JSON.parse(readFileSync(path, 'utf8'))).items : [];
  return [
    ...loadPages().map((p) => ({ label: p.title, slug: p.slug })),
    ...loadTopics().map((t) => ({ label: t.primary_query, slug: t.slug })),
    ...fila.map((i) => ({ label: i.query, slug: slugOf(i.query) })),
  ];
}
export function editQueue(op: 'add' | 'remove', query: string, now = new Date()): boolean {
  const path = join(DATA, 'queue.json');
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { items: [] };
  const q = Queue.parse(raw);
  const key = slugOf(query);
  const has = q.items.some((i) => slugOf(i.query) === key);
  if (op === 'add' && (has || query.trim().length < 3 || recusaDaFila(query, conhecidasDaFila()))) return false;
  if (op === 'remove' && !has) return false;
  const items = op === 'add'
    ? [...q.items, { query: query.trim(), added_at: now.toISOString().slice(0, 10), origin: 'painel' }]
    : q.items.filter((i) => slugOf(i.query) !== key);
  writeFileSync(path, JSON.stringify({ ...raw, items }, null, 2) + '\n');
  // Tirada da fila pelo editor: a ideia correspondente vira "descartada" e some da lista de sugestões (22/10:
  // duas pautas tiradas da fila voltaram pelo botão "adicionar" das ideias, que ainda as mostrava como novas).
  if (op === 'remove') {
    const f = join(DATA, 'ideas.json');
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, 'utf8'));
      const list = Array.isArray(d) ? d : d.ideas ?? [];
      let touched = false;
      for (const i of list) if (slugOf(i.query) === key && i.status !== 'descartada') { i.status = 'descartada'; i.reason = 'tirada da fila pelo editor'; touched = true; }
      if (touched) writeFileSync(f, JSON.stringify(d, null, 2) + '\n');
    }
  }
  return true;
}

// Teto diário de créditos de IA, somado entre ciclos (contador fora do git).
export const DAILY_CREDIT_CAP = Number(process.env.BEM_DAILY_CREDIT_CAP ?? 150);
// Ciclo manual (botão do painel) fora do teto diário até 20 páginas no ar; o limite por ciclo continua valendo.
export const MANUAL_FREE_UNTIL_PAGES = 20;
export function dailyCapFor(manual = process.env.BEM_MANUAL_RUN === '1', livePages = loadPages().filter((p) => p.status !== 'draft').length): number {
  return manual && livePages < MANUAL_FREE_UNTIL_PAGES ? Number.POSITIVE_INFINITY : DAILY_CREDIT_CAP;
}
const LEDGER = join(STATE_DIR, 'llm-usage.json');
const today = () => new Date().toISOString().slice(0, 10);
export function creditsToday(): number {
  return existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, 'utf8'))[today()] ?? 0) : 0;
}
function recordCredits(c: number): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const l = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : {};
  l[today()] = (l[today()] ?? 0) + c;
  writeFileSync(LEDGER, JSON.stringify(l, null, 2));
}

export interface CycleResult {
  // MAINTENANCE: nenhuma pauta nova, mas o catálogo de produtos mudou (renovação ou produtos novos).
  status: 'PAGE_APPROVED' | 'PAGE_DRAFT' | 'NOTHING_TO_DO' | 'DAILY_CAP' | 'STOPPED' | 'MAINTENANCE';
  slug?: string;
  query?: string;
  steps: string[];
  credits: number;
  review?: unknown;
}

export const slugOf = (q: string) => q.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// Pauta de um tipo sem pelo menos 2 fabricantes cadastrados não anda (22/10: "mesa regulável vale a pena" saiu
// só com Flexform achada em busca aberta e regras de teleatendimento; o juiz reprovou com razão). Tipos: os da
// pauta, se já planejada; senão, os cujo nome aparece na dúvida ("mesa", "suporte", "colchão"...). Sem tipo
// reconhecido, não bloqueia. O painel mostra "faltam fabricantes" para o editor aprovar domínios.
export const MIN_MAKERS = 2;
// Pauta adiada pela checagem antes da redação sai da vez por alguns dias (22/10: o protetor de colchão adiado
// continuava "a próxima" e o ciclo manual seguinte refaria a mesma busca sem fonte, em vez de ir à pauta seguinte).
export const DEFERRED_FILE = 'deferred-topics.json';
export const DEFER_DAYS = 3;
export function isDeferred(slug: string, now = new Date()): boolean {
  const at = readState<Record<string, string>>(DEFERRED_FILE, {})[slug];
  return !!at && now.getTime() - Date.parse(at) < DEFER_DAYS * 86_400_000;
}
// Pausa de páginas novas (16/11, dono): com muitos resultados esperando decisão, cada página nova só aumenta a pilha
// (9 ramos em 16/11, ~210 créditos/dia em páginas que ninguém tinha lido). A partir do limite, o ciclo faz só
// manutenção (imagens, re-auditoria, lacunas, enriquecimento, produtos) até o dono decidir os ramos.
export const MAX_PENDING_BRANCHES = 5;
// 17/11: conta só ramos com página nova ou rascunho (BEM_PENDING_PAGES, do cycle.sh). Ramo só de manutenção (inclusive
// os pagina/manutencao-* que a própria pausa gera) não conta: com eles a pausa se realimentava (6 ramos em 16–17/11).
export function pendentesNoAmbiente(env = process.env.BEM_PENDING_PAGES ?? process.env.BEM_PENDING_SLUGS): number {
  return new Set((env ?? '').split(',').map((x) => x.trim()).filter((x) => x && x !== 'manutencao')).size;
}
export function pausaDePaginasNovas(n: number): string | null {
  return n >= MAX_PENDING_BRANCHES ? `pausa de páginas novas: ${n} ramos esperando você (limite ${MAX_PENDING_BRANCHES}); o ciclo faz só manutenção até você decidir` : null;
}

// Pesquisa própria sem nenhuma evidência (16/11, colchão de espuma para acampamento: discover 0 fontes, research
// 0 evidências; a checagem passou só com evidência emprestada de pautas vizinhas e a redação gastou 75,7 créditos
// num rascunho com 67% de enchimento). Sem evidência própria não há redação: a pauta é adiada e o que ela pergunta
// vira lacuna, para a próxima tentativa ir atrás disso (caminho do improve), e não direto para a redação.
export function semEvidenciaPropria(aceitas: number): boolean {
  return aceitas === 0;
}

export function lacksMakers(query: string, topic?: TopicBrief): boolean {
  try {
    return lacksMakersOrThrow(query, topic);
  } catch {
    return false; // sem nicho ou cadastro legível (instalação nova, teste): não bloqueia
  }
}
function lacksMakersOrThrow(query: string, topic?: TopicBrief): boolean {
  const norm = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const kinds = topic?.product_kinds.length
    ? topic.product_kinds
    : loadNiche().product_kinds.filter((k) => k.id !== 'outro' && norm(query).includes(norm(k.label).split(' ')[0]!)).map((k) => k.id);
  if (!kinds.length) return false;
  const reg = loadRegistry();
  return kinds.every((k) => new Set(makersFor([k], reg).map((m) => m.publisher)).size < MIN_MAKERS);
}

// Pauta esgotada: pesquisada, sem lacuna registrada e com página escrita (aprovada ou rascunho). Sem página,
// "sem lacuna" não é fim de caminho — é trabalho interrompido antes da redação. 29/10, toalha de banho: o teto
// de créditos parou o ciclo depois de 64 evidências e 0 perguntas sem resposta, e a fila a aposentou com a
// pesquisa paga e nenhuma página. A regra antiga dizia "esgotada" para os dois casos.
const exhausted = (t: TopicBrief, written: Set<string>) => t.evidence_gaps.length === 0 && written.has(t.slug);

// Nova tentativa de pauta que já parou por falta de evidência (lacuna registrada). Vai DEPOIS das pautas novas:
// de 29/10 a 04/11, látex, cobertor ou manta e cama box voltaram a cada 3 dias na frente de "como escolher lençol",
// "edredom" e "cobertor" e gastaram ~170 créditos em 8 ciclos sem nenhuma página (0 de 4 melhorias viraram página).
// Pesquisa paga e interrompida sem lacuna (teto de créditos, saída inválida) não é isto: essa é retomada e mantém a vez.
// Também mantém a vez a pauta que PASSOU na checagem antes da redação (tem regra de escolha gravada) e parou sem
// página: 04/11 22h, "como escolher lençol" passou com 4 regras, parou no teto durante a redação, as 2 perguntas sem
// resposta viraram lacuna e a regra acima a mandou para trás de "edredom" — com a pesquisa paga e pronta para escrever.
// Rascunho com lacuna (melhoria de página já escrita) continua indo depois das pautas novas.
export const isGapRetry = (t?: TopicBrief, hasPage = false) =>
  !!t && t.researched_source_ids.length > 0 && t.evidence_gaps.length > 0 && (hasPage || !t.editorial_notes.some((n) => n.startsWith(NOTE_PREFIX)));

// Assunto da pauta, para não escolher duas seguidas do mesmo (13/11: 3 ciclos seguidos em toalha — "toalha que enxuga
// melhor", "toalha que não solta pelo", "quando trocar a toalha" — enquanto pautas de outros produtos esperavam).
// Assunto = palavra principal do tipo de produto do nicho (Colchão, Toalha, Lençol...): pelos tipos da pauta, ou pelo
// nome do tipo escrito na consulta; sem tipo reconhecido, a primeira palavra de conteúdo da consulta.
const semAcento = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const VAZIAS = new Set(['como', 'qual', 'quais', 'quando', 'quanto', 'onde', 'porque', 'por', 'que', 'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'do', 'da', 'dos', 'das', 'e', 'ou', 'para', 'com', 'sem', 'em', 'no', 'na', 'escolher', 'trocar', 'lavar', 'usar', 'comprar', 'melhor', 'tipos', 'tipo', 'diferenca', 'vale', 'pena', 'tamanho', 'tamanhos']);
export function assuntosDaPauta(query: string, topicKinds: string[] = [], kinds: { id: string; label: string }[] = []): string[] {
  const nucleo = (label: string) => semAcento(label).split(/\s+/)[0]!;
  const q = semAcento(query);
  const porTipo = topicKinds.length
    ? kinds.filter((k) => topicKinds.includes(k.id) && k.id !== 'outro')
    : kinds.filter((k) => k.id !== 'outro' && new RegExp(`\\b${nucleo(k.label)}`).test(q));
  const s = [...new Set(porTipo.map((k) => nucleo(k.label)))];
  if (s.length) return s;
  const palavra = q.split(/[^a-z0-9]+/).find((w) => w.length >= 3 && !VAZIAS.has(w));
  return palavra ? [palavra.replace(/s$/, '')] : [];
}

// Entre as candidatas na ordem da fila (novas antes das novas tentativas), a primeira de assunto diferente da última
// pauta iniciada; se todas da mesma classe forem do mesmo assunto, segue a ordem da fila.
export function escolherPorAssunto(cands: { query: string; retry: boolean; assuntos: string[]; retomada?: boolean }[], ultimo: string[]): { query: string | null; adiada: string | null } {
  const classe = cands.some((c) => !c.retry) ? cands.filter((c) => !c.retry) : cands;
  if (!classe.length) return { query: null, adiada: null };
  const mesmo = (c: { assuntos: string[] }) => c.assuntos.some((a) => ultimo.includes(a));
  const primeira = classe[0]!;
  // Pauta retomada (pesquisa já paga, parou antes da página) mantém a vez: adiar só atrasaria o que já foi pago.
  if (!ultimo.length || !mesmo(primeira) || primeira.retomada) return { query: primeira.query, adiada: null };
  const outra = classe.find((c) => !mesmo(c));
  return outra ? { query: outra.query, adiada: primeira.query } : { query: primeira.query, adiada: null };
}

export const RECENT_TOPICS_FILE = 'pautas-recentes.json';
type PautaRecente = { query: string; assuntos: string[]; at: string };
function kindsDoNicho(): { id: string; label: string }[] {
  try {
    return loadNiche().product_kinds;
  } catch {
    return [];
  }
}
function registrarPautaIniciada(query: string, topicKinds: string[] = []): void {
  const prev = readState<PautaRecente[]>(RECENT_TOPICS_FILE, []);
  writeState(RECENT_TOPICS_FILE, [...prev, { query, assuntos: assuntosDaPauta(query, topicKinds, kindsDoNicho()), at: new Date().toISOString() }].slice(-5));
}
const ultimoAssunto = (): string[] => readState<PautaRecente[]>(RECENT_TOPICS_FILE, []).at(-1)?.assuntos ?? [];

// Próxima pauta: primeira da fila sem página aprovada e que ainda não esgotou as tentativas; pauta nova antes de
// nova tentativa por lacuna (isGapRetry), que só roda quando não há pauta nova disponível; e de assunto diferente da
// última pauta iniciada, quando houver outra (escolherPorAssunto).
export function proximaPauta(): { query: string | null; adiada: string | null } {
  const path = join(DATA, 'queue.json');
  if (!existsSync(path)) return { query: null, adiada: null };
  const q = Queue.parse(JSON.parse(readFileSync(path, 'utf8')));
  const topics = new Map(loadTopics().map((t) => [t.slug, t]));
  const approved = new Set(loadPages().filter((p) => p.status !== 'draft').map((p) => p.slug));
  // Pauta com ramo pagina/* ainda não mesclado: o aprendizado dela ainda não está no main.
  // Esperar o merge em vez de refazer (e pagar de novo) o mesmo trabalho.
  const pending = new Set((process.env.BEM_PENDING_SLUGS ?? '').split(',').filter(Boolean));
  const planFails = readState<Record<string, number>>('plan-failures.json', {});
  const written = new Set(loadPages().map((p) => p.slug));
  const kinds = kindsDoNicho();
  const cands: { query: string; retry: boolean; assuntos: string[]; retomada?: boolean }[] = [];
  for (const item of q.items) {
    if ((planFails[item.query] ?? 0) >= 2) continue;
    const slug = slugOf(item.query);
    if (approved.has(slug) || pending.has(slug)) continue;
    const t = topics.get(slug);
    if (t && t.researched_source_ids.length > 0 && (t.improve_attempts >= MAX_IMPROVE_ATTEMPTS || exhausted(t, written) || retryOff(t.product_kinds))) continue;
    if (lacksMakers(item.query, t)) continue;
    if (isDeferred(slug)) continue;
    const retry = isGapRetry(t, written.has(slug));
    cands.push({ query: item.query, retry, assuntos: assuntosDaPauta(item.query, t?.product_kinds, kinds), retomada: !retry && !!t && t.researched_source_ids.length > 0 });
  }
  return escolherPorAssunto(cands, ultimoAssunto());
}
export function nextQuery(): string | null {
  return proximaPauta().query;
}

// Situação de cada pauta da fila, pela mesma regra do nextQuery (para o painel mostrar o que anda e o que não).
export type QueueState = 'no ar' | 'rascunho' | 'esperando você' | 'esgotada' | 'falhou no planejamento' | 'faltam fabricantes' | 'adiada (falta fonte)' | 'próxima' | 'na fila';
export function queueStatus(pendingSlugs: Set<string>): { query: string; state: QueueState }[] {
  const path = join(DATA, 'queue.json');
  if (!existsSync(path)) return [];
  const q = Queue.parse(JSON.parse(readFileSync(path, 'utf8')));
  const topics = new Map(loadTopics().map((t) => [t.slug, t]));
  const pages = new Map(loadPages().map((p) => [p.slug, p]));
  const planFails = readState<Record<string, number>>('plan-failures.json', {});
  const rows: { query: string; state: QueueState; retry: boolean }[] = q.items.map((item) => {
    const slug = slugOf(item.query);
    const page = pages.get(slug);
    const t = topics.get(slug);
    let state: QueueState;
    if (page && page.status !== 'draft') state = 'no ar';
    else if (pendingSlugs.has(slug)) state = 'esperando você';
    else if ((planFails[item.query] ?? 0) >= 2) state = 'falhou no planejamento';
    else if (t && t.researched_source_ids.length > 0 && (t.improve_attempts >= MAX_IMPROVE_ATTEMPTS || exhausted(t, new Set(pages.keys())) || retryOff(t.product_kinds))) state = page ? 'rascunho' : 'esgotada';
    else if (lacksMakers(item.query, t)) state = 'faltam fabricantes';
    else if (isDeferred(slug)) state = 'adiada (falta fonte)';
    else state = 'na fila';
    return { query: item.query, state, retry: isGapRetry(t, !!page) };
  });
  // A mesma escolha do nextQuery: a primeira pauta nova; sem nenhuma, a primeira nova tentativa; de assunto diferente
  // da última pauta iniciada quando houver outra.
  const kinds = kindsDoNicho();
  const escolha = escolherPorAssunto(rows.filter((r) => r.state === 'na fila').map((r) => { const t = topics.get(slugOf(r.query)); return { query: r.query, retry: r.retry, assuntos: assuntosDaPauta(r.query, t?.product_kinds, kinds), retomada: !r.retry && !!t && t.researched_source_ids.length > 0 }; }), ultimoAssunto());
  const next = rows.find((r) => r.query === escolha.query);
  if (next) next.state = 'próxima';
  return rows.map(({ query, state }) => ({ query, state }));
}

// Produtos para páginas no ar: página aprovada (pelo motor ou pelo editor no painel) cuja pauta tem
// tipos de produto mas nenhum produto desses tipos no catálogo. Uma tentativa por página por semana.
export const PRODUCTS_RETRY_DAYS = 7;
export const PRODUCTS_MIN_CREDITS = 20;

export const PRODUCTS_PER_PAGE = 3;

// CICLO SÓ DE MANUTENÇÃO (10/12/2026, PM, autorizado pelo dono; do FC ea90a473): o BA está parado em ~1.500 impressões
// por semana na posição 13 apesar das páginas novas. 1 dos 4 ciclos (22h, BEM_CICLO_SO_MANUTENCAO) não escreve página
// nova: produtos para até 3 páginas (ordem de impressões), manutenção pesada e 1 ajuste guiado pelo GSC.
export function cicloSoManutencao(now = new Date(), env = process.env.BEM_CICLO_SO_MANUTENCAO, manual = process.env.BEM_MANUAL_RUN): boolean {
  if (manual === '1') return false;
  const horas = (env ?? '22').split(',').map((h) => Number(h.trim())).filter((h) => Number.isInteger(h));
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(now));
  return horas.includes(h);
}
let modoManutencao = false;
export const GSC_AJUSTE_FILE = 'gsc-ajuste.json';
export const GSC_AJUSTE_DIAS = 28;
export const GSC_AJUSTE_CREDITOS = 15;
export function escolherAjusteGsc(pages: PageSpec[], stats: Map<string, { impressions: number; position: number; queries: { query: string; impressions: number; position: number }[] }>, feitos: Record<string, string>, now = new Date()): { slug: string; buscas: { query: string; impressions: number }[] } | null {
  const cands = pages
    .filter((p) => p.status !== 'draft')
    .map((p) => ({ p, st: stats.get(p.slug) }))
    .filter((x) => x.st && x.st.impressions >= 50 && x.st.position >= 4 && x.st.position <= 15)
    .filter((x) => !(feitos[x.p.slug] && now.getTime() - Date.parse(feitos[x.p.slug]!) < GSC_AJUSTE_DIAS * 86_400_000))
    .sort((a, b) => b.st!.impressions - a.st!.impressions);
  for (const { p, st } of cands) {
    const buscas = [...st!.queries].filter((q) => q.impressions >= 3).sort((a, b) => b.impressions - a.impressions).slice(0, 6).map((q) => ({ query: q.query, impressions: q.impressions }));
    if (buscas.length >= 2) return { slug: p.slug, buscas };
  }
  return null;
}
export function pedidoAjusteGsc(buscas: { query: string; impressions: number }[]): string {
  return (`Leitores chegam a esta página pelo Google com estas buscas: ${buscas.map((b) => `"${b.query}" (${b.impressions})`).join('; ')}. ` +
    'Para cada busca que a página ainda não responde de forma direta, ajuste ou acrescente UMA frase curta, no bloco mais adequado, ' +
    'que responda com o que as fontes da página já sustentam. Não mude o título nem a descrição. Não acrescente número, modelo ou ' +
    'fato que as fontes não trazem; se a fonte não sustenta a resposta, não faça.').slice(0, 1000);
}
async function maintainGscAjuste(steps: string[]): Promise<boolean> {
  if (!modoManutencao || creditsLeft() < GSC_AJUSTE_CREDITOS) return false;
  const snap = latestSnapshot();
  if (!snap) return false;
  const { pageStats } = await import('../gsc.ts');
  const feitos = readState<Record<string, string>>(GSC_AJUSTE_FILE, {});
  const alvo = escolherAjusteGsc(loadPages(), pageStats(snap), feitos);
  if (!alvo) return false;
  writeState(GSC_AJUSTE_FILE, { ...feitos, [alvo.slug]: new Date().toISOString() });
  try {
    const msg = await adjustWithResearch(alvo.slug, pedidoAjusteGsc(alvo.buscas), newRunId(`${alvo.slug}-ajuste-gsc`), undefined, { research: false, learn: false });
    steps.push(`ajuste pelo GSC em ${alvo.slug} (${alvo.buscas.length} buscas): ${String(msg).slice(0, 160)}`);
    return !/NÃO salvo/.test(String(msg));
  } catch (e) {
    steps.push(`ajuste pelo GSC em ${alvo.slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}
const impressoesGsc = async (): Promise<Map<string, number>> => {
  const snap = latestSnapshot();
  if (!snap) return new Map();
  const { pageStats } = await import('../gsc.ts');
  return new Map([...pageStats(snap)].map(([slug, st]) => [slug, st.impressions] as [string, number]));
};

export function pagesNeedingProducts(pages: PageSpec[], topics: TopicBrief[], products: Product[], attempts: Record<string, string>, now = new Date(), impressoes?: Map<string, number>, serve: (slug: string, x: Product) => boolean = () => true, tipos: (slug: string, daPauta: string[]) => string[] = (_s, k) => k): string[] {
  const kindsOf = new Map(topics.map((t) => [t.slug, tipos(t.slug, t.product_kinds)]));
  return pages
    .filter((p) => p.status !== 'draft')
    .filter((p) => {
      const kinds = kindsOf.get(p.slug) ?? [];
      // Meta: PRODUCTS_PER_PAGE exemplos por página (os de tipo compartilhado com outras páginas contam).
      if (kinds.length === 0 || products.filter((x) => kinds.includes(x.kind) && serve(p.slug, x)).length >= PRODUCTS_PER_PAGE) return false;
      const last = attempts[p.slug];
      return !last || now.getTime() - new Date(last).getTime() >= PRODUCTS_RETRY_DAYS * 86_400_000;
    })
    .sort((a, b) => (impressoes?.get(b.slug) ?? 0) - (impressoes?.get(a.slug) ?? 0))
    .map((p) => p.slug);
}

// Manutenção do catálogo dentro do ciclo (e não num timer separado): as mudanças saem no mesmo ramo
// e passam pelo mesmo gate/aceite; se um ciclo falha, o próximo retoma sozinho, sem depender de dia da semana.
// Imagens que faltam (tipo novo do nicho, capa de página aprovada): até 2 por ciclo, ~5 créditos cada.
// Falha aqui nunca derruba o ciclo; a página fica com a imagem do tipo (ou a ilustração) até a próxima vez.
async function maintainImages(steps: string[]): Promise<boolean> {
  if (creditsLeft() < IMAGE_MIN_CREDITS) return false;
  try {
    const writeBrief = async (subject: string) =>
      (await callJson({ role: 'extractor', system: BRIEF_SYSTEM, user: subject, schema: BriefOut, schemaName: 'image_brief', maxTokens: 600 })).data;
    // Imagem gerada fica no resultado do ciclo até o aceite; o main ainda não a tem. Sem esta memória fora do git, cada
    // ciclo gerava de novo a mesma capa (24/10: a do baú 4 vezes, ~15 créditos à toa). Vale 14 dias.
    const recent = readState<Record<string, string>>('images-made.json', {});
    const skip = new Set(Object.entries(recent).filter(([, at]) => Date.now() - Date.parse(at) < 14 * 86_400_000).map(([id]) => id));
    // Imagem que falhou volta nos ciclos seguintes, até IMAGE_MAX_ATTEMPTS vezes em IMAGE_FAIL_WINDOW_DAYS (16/11).
    const falhas = readState<Record<string, { n: number; at: string; erro: string }>>(IMAGE_FAILS_FILE, {});
    for (const id of imagensDesistidas(falhas)) skip.add(id);
    const novasFalhas: string[] = [];
    const made = await ensureImages(ROOT, loadNiche().product_kinds, loadPages(), writeBrief, {
      max: 2, products: loadProducts(), skip,
      onFail: (id, e) => {
        const antes = falhas[id] && Date.now() - Date.parse(falhas[id]!.at) < IMAGE_FAIL_WINDOW_DAYS * 86_400_000 ? falhas[id]!.n : 0;
        falhas[id] = { n: antes + 1, at: new Date().toISOString(), erro: e.message.slice(0, 120) };
        novasFalhas.push(`${id} falhou (${e.message.slice(0, 60)}); tentativa ${antes + 1} de ${IMAGE_MAX_ATTEMPTS}${antes + 1 < IMAGE_MAX_ATTEMPTS ? ', volta no próximo ciclo' : ', desisto por ' + IMAGE_FAIL_WINDOW_DAYS + ' dias'}`);
      },
    });
    for (const m of made) delete falhas[m.id];
    if (novasFalhas.length || made.length) writeState(IMAGE_FAILS_FILE, falhas);
    if (made.length) writeState('images-made.json', { ...recent, ...Object.fromEntries(made.map((m) => [m.id, new Date().toISOString()])) });
    if (made.length) steps.push(`imagens: ${made.map((m) => m.id).join(', ')} (~${made.reduce((t, m) => t + m.credits, 0).toFixed(1)} créditos)`);
    if (novasFalhas.length) steps.push(`imagens: ${novasFalhas.join('; ')}`);
    return made.length > 0;
  } catch (e) {
    steps.push(`imagens: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}
const IMAGE_MIN_CREDITS = 15;
export const IMAGE_FAILS_FILE = 'images-failed.json';
export const IMAGE_MAX_ATTEMPTS = 3;
export const IMAGE_FAIL_WINDOW_DAYS = 7;
export function imagensDesistidas(falhas: Record<string, { n: number; at: string }>, now = Date.now()): string[] {
  return Object.entries(falhas).filter(([, f]) => f.n >= IMAGE_MAX_ATTEMPTS && now - Date.parse(f.at) < IMAGE_FAIL_WINDOW_DAYS * 86_400_000).map(([id]) => id);
}

// Re-auditoria: uma página publicada por ciclo (auditor trocado ou mais de 30 dias). Com o Luna custa
// ~1 crédito; o remendo, quando há, é do redator. Página corrigida só vai ao ar depois do aceite humano.
async function maintainAudit(runId: string, steps: string[]): Promise<boolean> {
  const last = readState<Record<string, { at: string; model: string }>>('reaudit.json', {});
  const page = nextReaudit(loadPages(), last);
  if (!page || creditsLeft() < REAUDIT_MIN_CREDITS) return false;
  const r = await reauditPage(page, runId);
  if (r.status !== 'SAFE_STOP') writeState('reaudit.json', { ...last, [page.slug]: { at: new Date().toISOString(), model: MODELS.auditor.id } });
  steps.push(
    r.status === 'CLEAN' ? `re-auditoria de ${page.slug}: sem problemas`
      : r.status === 'FIXED' ? `re-auditoria de ${page.slug}: ${r.fixed.length} bloco(s) corrigido(s) (${r.fixed.join(', ')}); confira na prévia antes de aceitar`
      : r.status === 'OPEN' ? `re-auditoria de ${page.slug}: ${r.open.length} problema(s) sem correção segura; página publicada mantida`
      : r.status === 'WORSE' ? `re-auditoria de ${page.slug}: a versão corrigida ficou pior para o leitor (antes ${r.before} de 4, depois ${r.after}); página publicada mantida`
      : `re-auditoria de ${page.slug}: parou (${r.reason})`,
  );
  return r.status === 'FIXED';
}
const REAUDIT_MIN_CREDITS = 20;

// Página no ar com fonte ainda não pesquisada (ex.: reextraída com tabela legível) e lacunas abertas:
// pesquisa só essas fontes e reescreve. Passou na auditoria e na revisão: vai para o ramo (aceite humano,
// com prévia). Não passou: a página publicada volta exatamente como estava. Uma por ciclo, no máximo 1x/semana.
async function maintainEnrich(runId: string, steps: string[]): Promise<boolean> {
  const attempts = readState<Record<string, string>>('enrich-attempts.json', {});
  const week = 7 * 86_400_000;
  const topics = new Map(loadTopics().map((t) => [t.slug, t]));
  const page = loadPages().find((p) => {
    const t = topics.get(p.slug);
    return p.status !== 'draft' && t && t.evidence_gaps.length > 0 && t.source_ids.some((s) => !t.researched_source_ids.includes(s)) && !(attempts[p.slug] && Date.now() - Date.parse(attempts[p.slug]!) < week);
  });
  if (!page || creditsLeft() < ENRICH_MIN_CREDITS) return false;
  // 03–04/11: dois ciclos seguidos gastaram 57 de 60 créditos reescrevendo páginas no ar (uma reprovada) e a pauta
  // da fila esperou as duas vezes, porque a manutenção roda antes e a página nova precisa de 15. Com pauta
  // esperando, enriquecer só uma vez a cada 24 h: um ciclo por dia melhora o que está no ar, os outros escrevem.
  // 17/11: com a pausa de páginas novas a fila não roda, então "há pauta na fila" não é motivo para esperar
  // (16–17/11: quatro ciclos seguidos de manutenção que não enriqueceram nada).
  if (enrichWaits(attempts, Date.now(), () => !pausaDePaginasNovas(pendentesNoAmbiente()) && nextQuery() !== null)) {
    steps.push(`enriquecimento de ${page.slug} fica para depois: já houve um nas últimas 24 h e há pauta na fila`);
    return false;
  }
  writeState('enrich-attempts.json', { ...attempts, [page.slug]: new Date().toISOString() });
  const t = topics.get(page.slug)!;
  const only = t.source_ids.filter((s) => !t.researched_source_ids.includes(s));
  const original = readFileSync(join(DATA, 'pages', `${page.slug}.json`), 'utf8');
  // Execução própria: no mesmo ciclo pode haver outra página, e os registros não podem se sobrescrever.
  const rid = newRunId(`${page.slug}-enrich`);
  try {
    const r = await research(page.slug, rid, undefined, only);
    if (r.accepted.length === 0) {
      steps.push(`enriquecimento de ${page.slug}: ${only.length} fonte(s) relida(s), nenhuma evidência nova`);
      return true; // a pauta registra as fontes como pesquisadas
    }
    let p = await buildPage(page.slug, rid);
    // Reprovada por pouco: a mesma correção automática que o rascunho de página nova recebe (29/10, edredom: a
    // versão enriquecida chegou com a auditoria limpa e foi descartada por um termo não explicado, "capa duvet",
    // levando 36 créditos junto). Se a correção resolver, a versão nova fica; senão, a publicada volta intacta.
    if (p.status === 'NOT_PUBLISHABLE' && creditsLeft() >= AUTO_CORRECT_MIN_CREDITS + ENRICH_REVIEW_CREDITS) {
      await autoCorrect(page.slug, rid, steps);
      const fixed = loadPages().find((x) => x.slug === page.slug);
      // A correção automática não decide: quem decide é a mesma revisão que reprovou. Sem conferir de novo,
      // a versão corrigida entraria no ar sem ninguém ter dito que ela passou.
      if (fixed) {
        const rv = await reviewPage(fixed, loadTopic(page.slug));
        writeStage(rid, 'review-after-autocorrecao', { review: rv.review, usage: rv.usage });
        steps.push(`revisão da versão enriquecida depois da correção: ${rv.review.publishable ? 'passou' : `ainda não (${failureCause(rv.review)})`}`);
        if (rv.review.publishable) {
          const ok: PageSpec = { ...fixed, status: page.status, provenance: { ...fixed.provenance, review: reviewMetrics(rv.review) } };
          writeJson(join(DATA, 'pages', `${page.slug}.json`), ok);
          p = { ...p, status: 'PASS', page: ok };
        }
      }
    }
    if (p.status !== 'PASS') {
      writeFileSync(join(DATA, 'pages', `${page.slug}.json`), original);
      steps.push(`enriquecimento de ${page.slug}: +${r.accepted.length} evidências, mas a nova versão não passou (${p.status}); página publicada mantida`);
      return true;
    }
    steps.push(`enriquecimento de ${page.slug}: +${r.accepted.length} evidências, página reescrita e aprovada pela auditoria; confira na prévia antes de aceitar`);
    return true;
  } catch (e) {
    writeFileSync(join(DATA, 'pages', `${page.slug}.json`), original);
    steps.push(`enriquecimento de ${page.slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}
const ENRICH_MIN_CREDITS = 40;
export const ENRICH_GAP_WITH_QUEUE = 24 * 3_600_000;
export function enrichWaits(attempts: Record<string, string>, now: number, queueHasTopic: () => boolean): boolean {
  const last = Math.max(0, ...Object.values(attempts).map((a) => Date.parse(a)).filter((n) => !Number.isNaN(n)));
  return now - last < ENRICH_GAP_WITH_QUEUE && queueHasTopic();
}
// Margem para a revisão de 3 avaliações que confere a versão corrigida antes de ela entrar no ar.
const ENRICH_REVIEW_CREDITS = 4;

// Página no ar marcada em data/source-gaps.json (ajuste do editor que não melhorou porque falta fonte, não texto) e
// sem fonte nova para ler: busca fonte para a lacuna, uma vez por semana por página, por até 3 semanas. O que achar entra na pauta como fonte
// ainda não pesquisada, e o enriquecimento acima lê e reescreve (com aceite no quadro). 23/10: a cadeira
// ergonômica ou gamer teve 8 ajustes de texto sem ganho; faltava fonte que dissesse quando escolher cada tipo.
async function maintainGapSources(steps: string[]): Promise<boolean> {
  const sf = join(DATA, 'source-gaps.json');
  if (!existsSync(sf)) return false;
  const marked = JSON.parse(readFileSync(sf, 'utf8')) as Record<string, { at: string; gaps: string[]; tries: number; last?: string }>;
  const week = 7 * 86_400_000;
  const topics = new Map(loadTopics().map((t) => [t.slug, t]));
  const live = new Set(loadPages().filter((p) => p.status !== 'draft').map((p) => p.slug));
  // A última tentativa também fica fora do git: o registro em data/ vai no resultado do ciclo e, até o aceite, o main não
  // o tem (24/10: a busca do solteirão rodou em 4 ciclos seguidos). Erro de 23/10, quando o registro saiu do estado.
  const tried = readState<Record<string, string>>('gap-search-attempts.json', {});
  const lastOf = (s: string) => Math.max(marked[s]!.last ? Date.parse(marked[s]!.last!) : 0, tried[s] ? Date.parse(tried[s]!) : 0);
  const slug = Object.keys(marked).find((s) => {
    const t = topics.get(s);
    return live.has(s) && t && t.source_ids.every((x) => t.researched_source_ids.includes(x)) && Date.now() - lastOf(s) >= week;
  });
  if (!slug || creditsLeft() < ENRICH_MIN_CREDITS) return false;
  const m = marked[slug]!;
  writeState('gap-search-attempts.json', { ...tried, [slug]: new Date().toISOString() });
  try {
    const r = await discoverSources(slug, newRunId(`${slug}-lacuna`), { maxSearches: 4, maxSources: 5, makerSearches: 4 });
    const added = r.added.filter((a) => a.created).length;
    const tries = added ? 0 : m.tries + 1;
    // 3 semanas sem fonte: desiste e diz o que falta (só um fabricante indicado pelo editor resolve).
    const { [slug]: _, ...rest } = marked;
    writeJson(sf, added || tries < 3 ? { ...marked, [slug]: { ...m, tries, last: new Date().toISOString() } } : rest);
    steps.push(`busca de fonte para a lacuna de ${slug} ("${corte(m.gaps[0]!, 80)}"): ${added ? `${added} fonte(s) nova(s); a página é reescrita com elas no enriquecimento` : tries < 3 ? `nada novo; tenta de novo em 7 dias (${tries} de 3)` : 'nada em 3 semanas; a busca para. Só um fabricante ou fonte indicada por você resolve'}`);
    return true;
  } catch (e) {
    steps.push(`busca de fonte para a lacuna de ${slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}
const PAGE_MIN_CREDITS = 15;
// Retomada da redação de uma pauta já pesquisada: só com crédito para a página inteira (uma página nova
// custou 33 créditos em 29/10). Abaixo disso a redação estouraria o teto de novo, no mesmo lugar.
const PAGE_RESUME_MIN_CREDITS = 35;

// Descoberta de pautas (autocompletar do Google + triagem barata), uma vez por semana; as 5 melhores
// ideias novas entram na fila. Custa ~1 crédito. A lista completa fica em data/ideas.json (painel).
async function maintainIdeas(steps: string[]): Promise<boolean> {
  const last = readState<{ at: string } | null>('ideas-run.json', null);
  if (last && Date.now() - Date.parse(last.at) < 7 * 86_400_000) return false;
  try {
    const r = await discoverIdeas();
    writeState('ideas-run.json', { at: new Date().toISOString() });
    const promoted = promoteIdeas((q) => editQueue('add', q), 5);
    steps.push(`ideias: ${r.added.length} pauta(s) nova(s) achadas no autocompletar do Google${promoted.length ? `; na fila: ${promoted.map((q) => `"${q}"`).join(', ')}` : ''}`);
    return r.added.length > 0 || promoted.length > 0;
  } catch (e) {
    steps.push(`ideias: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}

// Search Console (se conectado): retrato diário; pautas novas a partir de buscas fortes sem página (até 2
// por semana, fora de tema de saúde vetado); ordem da home pelos dados do Google. Só a fila e a ordem
// entram no git, e só quando mudam.
async function maintainGsc(steps: string[]): Promise<boolean> {
  if (!hasKey()) return false;
  try {
    const last = latestSnapshot();
    const snap = last && Date.now() - Date.parse(last.fetched_at) < 20 * 3600_000 ? last : await fetchSnapshot();
    let changed = false;
    const pages = loadPages().filter((p) => p.status !== 'draft');
    const order = homeOrder(snap, pages.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((p) => p.slug));
    const prev = existsSync(HOME_ORDER_FILE) ? (JSON.parse(readFileSync(HOME_ORDER_FILE, 'utf8')) as { order: string[] }).order : [];
    if (snap.rows.length > 0 && JSON.stringify(order) !== JSON.stringify(prev)) {
      writeFileSync(HOME_ORDER_FILE, JSON.stringify({ order, source: 'Search Console', period: `${snap.start}..${snap.end}` }, null, 2) + '\n');
      steps.push(`home reordenada pelo Search Console (${order.slice(0, 3).join(', ')}…)`);
      changed = true;
    }
    const added = readState<{ at: string }[]>('gsc-topics.json', []).filter((x) => Date.now() - Date.parse(x.at) < 7 * 86_400_000);
    if (added.length < 2) {
      const queuePath = join(DATA, 'queue.json');
      const queued = new Set(existsSync(queuePath) ? Queue.parse(JSON.parse(readFileSync(queuePath, 'utf8'))).items.map((i) => slugOf(i.query)) : []);
      const forbidden = loadNiche().forbidden_terms;
      const ops = opportunities(snap, new Set(loadTopics().map((t) => t.slug)), queued, slugOf);
      for (const t of ops.newTopics.filter((x) => !firstForbidden(x.query, forbidden)).slice(0, 2 - added.length)) {
        if (editQueue('add', t.query)) {
          added.push({ at: new Date().toISOString() });
          steps.push(`pauta nova do Search Console: "${t.query}" (${t.impressions} impressões, aparecemos via /${t.page}/)`);
          changed = true;
        }
      }
      writeState('gsc-topics.json', added);
    }
    return changed;
  } catch (e) {
    steps.push(`Search Console: falhou (${(e as Error).message.slice(0, 100)})`);
    return false;
  }
}

// Resumo que não passa na trava (mais de 3 frases, abre com norma, termo do motor no Como decidir): reescreve a resposta
// curta e o "Como decidir" de uma página no ar por ciclo, com as evidências que ela já tem (~2–3 créditos).
// Sai como resultado para o editor aceitar; tentativa no máximo 1x por semana por página.
export const SUMMARY_FIX = 'Reescreva a resposta curta e o "Como decidir" para quem vai comprar, em palavras simples: a resposta curta em até 3 frases, começando pela resposta prática (o que escolher ou conferir), sem abrir com norma ou regulador e sem "trechos citados".';
// Trava de retrabalho do resumo (13/11, mesma ideia do tentativas.ts do Ferramenta Clara): reescrita recusada (regra
// do site ou revisão pior) fica gravada com a impressão do texto da página; enquanto a página não muda, não tenta de
// novo. pillow-top-o-que-e-e-vale-a-pena foi tentada e recusada em 05/11 (revisão pior) e de novo em 13/11 01h
// ("repete a condição de como-decidir#1"), com o mesmo texto de partida. Falha técnica (saída inválida) não trava.
export const SUMMARY_REFUSED_FILE = 'summary-fix-recusas.json';
export type RecusaResumo = { at: string; fp: string; motivo: string };
export const impressaoDaPagina = (p: Pick<PageSpec, 'title' | 'description' | 'verdict' | 'sections'>) =>
  createHash('sha256').update(JSON.stringify([p.title, p.description, p.verdict, p.sections])).digest('hex').slice(0, 16);
export function resumoJaRecusado(p: PageSpec, recusas: Record<string, RecusaResumo>): RecusaResumo | null {
  const r = recusas[p.slug];
  return r && r.fp === impressaoDaPagina(p) ? r : null;
}
async function maintainSummary(runId: string, steps: string[]): Promise<boolean> {
  const tried = readState<Record<string, string>>('summary-fix.json', {});
  const recusas = readState<Record<string, RecusaResumo>>(SUMMARY_REFUSED_FILE, {});
  const weak = (p: PageSpec) => (p.provenance.review as { quick_answer?: boolean } | undefined)?.quick_answer === false || styleIssues({ title: p.title, description: p.description, verdict: p.verdict, sections: p.sections } as never).some((i) => i.ref === 'verdict' || (/termo do motor/.test(i.msg) && (i.ref ?? '').startsWith('como-decidir')));
  // Aprovação do editor depois da última mudança vale mais que a regra: não reescreve o que ele aprovou.
  const verdicts = loadVerdicts();
  const approvedByEditor = (p: PageSpec) => verdicts.some((v) => v.slug === p.slug && v.verdict === 'approve' && v.at.slice(0, 10) >= p.updated_at);
  const candidatas = loadPages().filter((p) => p.status !== 'draft' && weak(p) && !approvedByEditor(p) && !(tried[p.slug] && Date.now() - Date.parse(tried[p.slug]!) < 7 * 86_400_000));
  // Só registra no ciclo a primeira travada que estaria na vez (evita uma linha por página a cada ciclo).
  const travada = candidatas.find((p) => resumoJaRecusado(p, recusas));
  const page = candidatas.find((p) => !resumoJaRecusado(p, recusas));
  if (travada && (!page || candidatas.indexOf(travada) < candidatas.indexOf(page))) {
    const r = resumoJaRecusado(travada, recusas)!;
    steps.push(`resumo de ${travada.slug}: não repetido (mesma versão recusada em ${r.at.slice(0, 10)} por ${corte(r.motivo, 100)})`);
  }
  if (!page || creditsLeft() < 10) return false;
  writeState('summary-fix.json', { ...tried, [page.slug]: new Date().toISOString() });
  try {
    const fp = impressaoDaPagina(page);
    const msg = await adjustWithResearch(page.slug, SUMMARY_FIX, runId, undefined, { research: false, learn: false });
    steps.push(`resumo de ${page.slug}: ${msg.startsWith('texto ajustado') ? 'reescrito para leigo (confira na prévia antes de aceitar)' : corte(msg, 120)}`);
    if (/ajuste (NÃO salvo|não aplicado)/.test(msg)) writeState(SUMMARY_REFUSED_FILE, { ...recusas, [page.slug]: { at: new Date().toISOString(), fp, motivo: msg.replace(/^.*?ajuste (NÃO salvo|não aplicado):?\s*/s, '') } });
    return msg.startsWith('texto ajustado');
  } catch (e) {
    steps.push(`resumo de ${page.slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}

// Parágrafos repetidos em páginas no ar: remove a cópia (determinístico, sem custo de IA). Sai como resultado
// para o editor aceitar, com o antes → depois. Até 3 páginas por ciclo.
// Domínios novos: o motor avalia até 5 por ciclo (~0,1 crédito cada) e decide só com confiança alta; depois revoga
// o que ele aprovou e não rendeu. Tudo vai para o cadastro (aprendizado, entra sozinho) com motivo e desfazer no painel.
async function maintainDomains(steps: string[]): Promise<boolean> {
  if (creditsLeft() < 10) return false;
  try {
    const { evaluateDomains, auditApprovedDomains } = await import('./domains.ts');
    const revoked = auditApprovedDomains();
    const ds = await evaluateDomains({ max: 5 });
    const say = (a: string) => ds.filter((d) => d.action === a).map((d) => d.host);
    const parts = [say('allow').length ? `aprovados ${say('allow').join(', ')}` : '', say('block').length ? `bloqueados ${say('block').join(', ')}` : '', say('unsure').length ? `em dúvida (ficam para você) ${say('unsure').join(', ')}` : '', revoked.length ? `revogados ${revoked.map((r) => r.host).join(', ')}` : ''].filter(Boolean);
    if (parts.length) steps.push(`domínios novos: ${parts.join('; ')}`);
    return ds.length > 0 || revoked.length > 0;
  } catch (e) {
    steps.push(`domínios novos: avaliação falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}

async function maintainDuplicates(steps: string[]): Promise<boolean> {
  let changed = false;
  for (const p of loadPages().filter((x) => x.status !== 'draft').slice(0)) {
    const d = { title: p.title, description: p.description, verdict: p.verdict, sections: p.sections };
    const r = withoutDuplicates(d as never);
    if (!r.removed.length) continue;
    const spec = { ...p, ...r.draft };
    writeJson(join(DATA, 'pages', `${p.slug}.json`), spec);
    steps.push(`repetição em ${p.slug}: ${r.removed.length} parágrafo(s) que repetiam outro saíram (${r.removed.join(', ')})`);
    changed = true;
    if (steps.filter((x) => x.startsWith('repetição em')).length >= 3) break;
  }
  return changed;
}

// Âncoras dos links internos para páginas no ar que ainda não têm (até 5 por ciclo, ~0,1 crédito cada).
// O site liga a primeira ocorrência delas no texto das outras páginas; o texto não muda.
async function maintainLinks(steps: string[]): Promise<boolean> {
  try {
    // Mesma memória fora do git das imagens: página que já ganhou links num resultado pendente não ganha de novo.
    const recent = readState<Record<string, string>>('links-made.json', {});
    const fresh = (slug: string) => !!recent[slug] && Date.now() - Date.parse(recent[slug]!) < 14 * 86_400_000;
    const pages = loadPages().filter((p) => !fresh(p.slug));
    // Âncoras: a verdade é o data/link-anchors.json (só página sem âncora é processada), não o estado. 06/11: dois
    // lençóis marcados em 03/11 ficaram sem âncora (o resultado não chegou ao main) e o filtro de 14 dias os pulava.
    const done = await ensureAnchors(loadPages());
    if (done.length) steps.push(`links internos: âncoras para ${done.join(', ')}`);
    // Buscas na Amazon (link com a nossa tag) para página no ar que ainda não tem: ~0,05 crédito cada.
    const amz = await ensureSearchLinks(pages);
    if (amz.length) steps.push(`buscas na Amazon para ${amz.join(', ')}`);
    const now = new Date().toISOString();
    if (done.length || amz.length) writeState('links-made.json', { ...recent, ...Object.fromEntries([...done, ...amz].map((x) => [x, now])) });
    return done.length > 0 || amz.length > 0;
  } catch (e) {
    steps.push(`links internos: falhou (${(e as Error).message.slice(0, 80)})`);
    return false;
  }
}

async function maintainProducts(runId: string, steps: string[], only?: string): Promise<boolean> {
  let changed = false;
  if (!only) {
    try {
      const r = await refreshProducts(runId);
      if (r.refreshed.length || r.retired.length) {
        changed = true;
        steps.push(`produtos: ${r.refreshed.length} disponibilidade(s) renovada(s), ${r.retired.length} retirado(s)${r.retired.length ? ` (${r.retired.map((x) => `${x.asin}: ${x.reason}`).join('; ')})` : ''}`);
      }
    } catch (e) {
      steps.push(`produtos: renovação falhou (${(e as Error).message.slice(0, 80)})`);
    }
  }
  // Modelos que a página cita pelo nome, à venda (26/10): uma página por ciclo, cada uma a cada 30 dias; a página
  // recém-aprovada (only) primeiro.
  const citedTried = readState<Record<string, string>>('cited-products-attempts.json', {});
  // Página sem modelos gravados em data/cited-models.json (criado em 26/10) entra antes dos 30 dias: é o que
  // alimenta o link pelo nome no site.
  const { loadCitedModels } = await import('./cited.ts');
  const saved = loadCitedModels().pages;
  const citedNext = only ? [only] : loadPages().filter((p) => p.status !== 'draft' && (!saved[p.slug] || Date.now() - Date.parse(citedTried[p.slug] ?? '1970-01-01') > 30 * 86_400_000)).map((p) => p.slug);
  for (const slug of citedNext.slice(0, 1)) {
    if (creditsLeft() < PRODUCTS_MIN_CREDITS) break;
    citedTried[slug] = new Date().toISOString();
    writeState('cited-products-attempts.json', citedTried);
    try {
      const { findCitedProducts } = await import('./products.ts');
      const r = await findCitedProducts(slug, runId);
      if (r.added.length) changed = true;
      if (r.cited.length) steps.push(`modelos citados em ${slug} (${r.cited.join('; ')}): ${r.added.length ? `à venda: ${r.added.map((a) => a.label).join('; ')}` : 'nenhum anúncio novo do mesmo modelo'}`);
    } catch (e) {
      steps.push(`modelos citados em ${slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    }
  }
  const attempts = readState<Record<string, string>>('products-attempts.json', {});
  // Só conta o produto que serve à página (28/12): seis travesseiros comuns davam a de travesseiro de corpo por "cheia".
  const adq = loadAdequacao(), evid = indiceDeEvidencias();
  const serve = (s: string, x: Product) => !motivoInadequado(adq, s, { asin: x.asin, texto: textoDoProduto(x, evid) });
  const needy = pagesNeedingProducts(loadPages(), loadTopics(), loadProducts(), attempts, new Date(), await impressoesGsc().catch(() => undefined), serve, (s, k) => tiposParaProduto(adq, s, k)).filter((s) => !only || s === only);
  for (const slug of needy.slice(0, modoManutencao ? 3 : 1)) {
    if (creditsLeft() < PRODUCTS_MIN_CREDITS) {
      steps.push(`produtos para ${slug}: adiado (orçamento do ciclo)`);
      break;
    }
    attempts[slug] = new Date().toISOString();
    writeState('products-attempts.json', attempts);
    try {
      const r = await findProductsFromAmazon(slug, runId);
      if (r.added.length) changed = true;
      steps.push(`produtos para ${slug}: ${r.added.length} adicionado(s)${r.added.length ? ` (${r.added.map((a) => a.label).join('; ')})` : ''}`);
    } catch (e) {
      steps.push(`produtos para ${slug}: falhou (${(e as Error).message.slice(0, 80)})`);
    }
  }
  return changed;
}

// Manutenção que custa mais (redator e auditor). Teto estourado aqui não derruba o ciclo: o que terminou fica.
async function heavyMaintenance(runId: string, steps: string[]): Promise<boolean> {
  let changed = false;
  for (const step of [() => maintainImages(steps), () => maintainAudit(runId, steps), () => maintainGapSources(steps), () => maintainEnrich(runId, steps), () => maintainSummary(runId, steps)]) {
    try {
      changed = (await step()) || changed;
    } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      steps.push(`manutenção parou por ${e.code === 'BUDGET_EXCEEDED' ? 'teto de créditos' : 'falha do provedor'}; o que terminou fica`);
      break;
    }
  }
  return changed;
}

export async function runCycle(runId: string): Promise<CycleResult> {
  // Cada passo concluído vai também para o status ao vivo do painel.
  const steps: string[] = new Proxy([] as string[], {
    get(t, k, r) {
      if (k === 'push') return (...xs: string[]) => { const n = t.push(...xs); live({ steps: [...t] }); return n; };
      return Reflect.get(t, k, r);
    },
  });
  // Manutenção pesada que ficou para depois da página (ver abaixo): roda uma vez, com o que sobrou do teto, antes de
  // fechar o ciclo por qualquer caminho.
  let heavyLater = false;
  const done = async (r: Omit<CycleResult, 'credits'>): Promise<CycleResult> => {
    if (heavyLater) {
      heavyLater = false;
      await heavyMaintenance(runId, steps);
    }
    const credits = creditsSpent();
    recordCredits(credits);
    const result = { ...r, credits };
    writePrSummary(result, runId);
    return result;
  };
  if (creditsToday() >= dailyCapFor()) return { status: 'DAILY_CAP', steps: [`teto diário de ${DAILY_CREDIT_CAP} créditos já atingido (ciclo automático)`], credits: 0 };

  // Antes de produzir: se os vereditos do editor mostram limites melhores, a revisão passa a usá-los.
  const cal = calibrate(loadVerdicts());
  if (applyCalibration(cal)) steps.push(`revisão recalibrada: enchimento ≤ ${cal.best.max_filler_ratio}, critérios ≥ ${cal.best.min_criteria} (${cal.best.agree}/${cal.labels} vereditos)`);

  // Manutenção leve primeiro (produtos, Search Console, ideias, links, domínios: poucos créditos). A pesada (imagens,
  // re-auditoria, busca de fonte para lacuna, enriquecimento, resumo) roda antes só quando não há pauta; com pauta na
  // fila, roda DEPOIS da página, com o que sobrar. 02–05/11: 12 ciclos seguidos sem página nova; em vários, a pesada
  // gastou primeiro (re-auditoria de 26 créditos às 22h de 04/11; enriquecimento + re-auditoria + lacuna = o ciclo
  // inteiro às 4h de 05/11) e a página ficou sem orçamento ou parou no meio da redação.
  modoManutencao = cicloSoManutencao();
  if (modoManutencao) steps.push('ciclo de manutenção (sem página nova): produtos para até 3 páginas, manutenção pesada e ajuste pelo GSC');
  const m1 = await maintainProducts(runId, steps);
  const m5 = await maintainGsc(steps);
  const m1g = await maintainGscAjuste(steps);
  // Título/descrição de página no topo do Google com pouco clique (< 1 crédito; 1 página por ciclo, 28 dias por página).
  const m5b = await maintainSnippet(runId, steps);
  const m6 = await maintainIdeas(steps);
  const m7 = await maintainLinks(steps);
  const m9 = await maintainDuplicates(steps);
  const m10 = await maintainDomains(steps);
  const pausa = pausaDePaginasNovas(pendentesNoAmbiente());
  if (pausa) steps.push(pausa);
  const escolha = !pausa && !modoManutencao && creditsLeft() >= PAGE_MIN_CREDITS ? proximaPauta() : { query: null, adiada: null };
  const pending = escolha.query;
  const heavyFirst = pending ? false : await heavyMaintenance(runId, steps);
  heavyLater = !!pending;
  const maintained = m1 || m1g || m5 || m5b || m6 || m7 || m9 || m10 || heavyFirst;

  // Página nova custa ~8–12 créditos com o Haiku (até ~25 se escalar para o Sonnet): sem isso sobrando, deixa para o próximo ciclo em vez de parar no
  // meio da redação (gasto perdido). A manutenção já feita sai normalmente.
  const escolha2 = pending || pausa || modoManutencao ? escolha : creditsLeft() >= PAGE_MIN_CREDITS ? proximaPauta() : { query: null, adiada: null };
  const query = escolha2.query;
  if (query && escolha2.adiada) steps.push(`pauta "${escolha2.adiada}" fica para depois: mesmo assunto da anterior (${ultimoAssunto().join(', ')}); vai "${query}"`);
  if (!query && !pausa && creditsLeft() < PAGE_MIN_CREDITS) steps.push(`página nova adiada para o próximo ciclo (restam ${creditsLeft().toFixed(0)} créditos no teto)`);
  if (!query) {
    const why = modoManutencao ? 'ciclo de manutenção: sem página nova por regra' : pausa ? 'página nova em pausa: ramos esperando você' : creditsLeft() < PAGE_MIN_CREDITS ? 'sem orçamento para página nova neste ciclo' : 'fila sem pauta pendente';
    if (maintained) return done({ status: 'MAINTENANCE', slug: 'manutencao', steps: [...steps, why] });
    recordCredits(creditsSpent()); // tentativa de produtos sem resultado também gasta
    return { status: 'NOTHING_TO_DO', steps: [...steps, 'fila vazia ou todas as pautas resolvidas/esgotadas'], credits: creditsSpent() };
  }

  // Falha no planejamento (ex.: saída inválida do modelo) não derruba o ciclo: a pauta sai da vez após 2.
  let planned: Awaited<ReturnType<typeof planTopic>>;
  registrarPautaIniciada(query, loadTopics().find((t) => t.slug === slugOf(query))?.product_kinds);
  try {
    planned = await planTopic(query);
  } catch (e) {
    const fails = readState<Record<string, number>>('plan-failures.json', {});
    fails[query] = (fails[query] ?? 0) + 1;
    writeState('plan-failures.json', fails);
    steps.push(`planejamento de "${query}" falhou (${(e as Error).message.slice(0, 120)})${fails[query]! >= 2 ? '; pauta sai da vez' : ''}`);
    recordCredits(creditsSpent());
    return { status: 'NOTHING_TO_DO', steps, credits: creditsSpent() };
  }
  steps.push(planned.created ? `pauta nova: "${query}" (${planned.topic.questions.length} perguntas)` : `pauta "${query}": nova tentativa (já existia)`);
  if (planned.added.length) steps.push(`pauta: pergunta do leitor acrescentada pela regra (${planned.added.join('; ')})`);
  // Evidência já verificada em pautas vizinhas entra antes da pesquisa nova (mais completa, mais barata).
  try {
    const re = await reuseEvidence(planned.topic.slug);
    if (re.reused) steps.push(`reuso: ${re.reused} evidência(s) já verificadas de ${re.sources} fonte(s) de pautas vizinhas`);
  } catch (e) {
    steps.push(`reuso: falhou (${(e as Error).message.slice(0, 80)})`);
  }
  const topic = loadTopics().find((t) => t.slug === planned.topic.slug) ?? planned.topic;

  // Cota de busca esgotada no meio da pauta (teto mensal ou plano do Tavily): para limpo, sem adiar a pauta nem
  // registrar "sem fonte" (seria aprendizado falso); a manutenção já feita sai normalmente.
  try {
    if (topic.researched_source_ids.length > 0 && topic.evidence_gaps.length > 0) {
      // Já tentada e reprovada: nova tentativa dirigida às lacunas.
      const r = await improveTopic(topic.slug, runId);
      steps.push(`improve: ${r.status === 'DONE' ? `página ${r.page} (+${r.new_sources} fontes, +${r.new_claims} evidências)` : r.reason}`);
      if (r.status === 'DONE' && r.page === 'NOT_PUBLISHABLE') await autoCorrect(topic.slug, runId, steps);
    } else {
      // Pesquisa já paga num ciclo que parou antes da redação (teto de créditos): retoma na redação. Refazer
      // discover e research gastaria de novo pelo mesmo acervo — 29/10, toalha de banho: 64 evidências prontas.
      // `!planned.created` é o que separa "pesquisa paga num ciclo anterior" de "pauta nova que acabou de
      // receber evidência emprestada". 29/10, 16:05, colchão de látex: o reuso trouxe 29 evidências de 24
      // fontes vizinhas e encheu researched_source_ids; a retomada entendeu que a pesquisa já estava feita e
      // pulou discover e research numa pauta criada no mesmo ciclo. A checagem antes da redação reprovou por
      // falta de informação de fabricante, e o ciclo gastou 35,7 créditos sem página. Reuso é vantagem inicial,
      // nunca substituto da pesquisa própria.
      const resume = !planned.created && topic.researched_source_ids.length > 0 && !loadPages().some((p) => p.slug === topic.slug);
      let r: { accepted: unknown[]; unanswered: string[] } = { accepted: [], unanswered: [] };
      if (resume) {
        // Retomar com pouco crédito repetiria o estouro no meio da redação a cada ciclo, gastando sem nunca
        // entregar. Melhor esperar um ciclo com manutenção mais leve: a pesquisa não se perde.
        if (creditsLeft() < PAGE_RESUME_MIN_CREDITS) return done({ status: 'STOPPED', slug: topic.slug, query, steps: [...steps, `redação de "${query}" adiada: a pesquisa está pronta, mas restam ${creditsLeft().toFixed(0)} créditos no teto do ciclo (precisa de ${PAGE_RESUME_MIN_CREDITS})`] });
        steps.push(`retomada de "${query}": pesquisa já feita (${topic.researched_source_ids.length} fonte(s) lidas); vai direto para a redação`);
      } else {
        const d = await discoverSources(topic.slug, runId);
        steps.push(`discover: ${d.added.length} fontes (${d.queries.length} buscas)`);
        // Sem fonte nova, ainda pode haver evidência reaproveitada suficiente: só para se não houver nenhuma fonte.
        if (d.added.length === 0 && loadTopics().find((t) => t.slug === topic.slug)!.source_ids.length === 0) return done({ status: 'STOPPED', slug: topic.slug, query, steps: [...steps, 'sem fontes aceitas'] });
        r = await research(topic.slug, runId);
        steps.push(`research: ${r.accepted.length} evidências, ${r.unanswered.length} perguntas sem resposta`);
        if (semEvidenciaPropria(r.accepted.length)) {
          const t0 = loadTopic(topic.slug);
          const gaps = t0.evidence_gaps.length ? t0.evidence_gaps : t0.questions.filter((q) => !r.unanswered.length || r.unanswered.includes(q.id)).map((q) => q.text).slice(0, 5);
          writeJson(join(DATA, 'topics', `${topic.slug}.json`), TopicBrief.parse({ ...t0, evidence_gaps: gaps }));
          writeState(DEFERRED_FILE, { ...readState<Record<string, string>>(DEFERRED_FILE, {}), [topic.slug]: new Date().toISOString() });
          return done({ status: 'STOPPED', slug: topic.slug, query, steps: [...steps, `pauta adiada antes da redação: a pesquisa própria não trouxe nenhuma evidência (${d.added.length} fonte(s) nova(s)); sem redação com evidência só emprestada. Volta em ${DEFER_DAYS} dias indo atrás das ${gaps.length} lacuna(s)`] });
        }
      }
      // Só escreve com regra de escolha sustentada; senão, uma busca dirigida ao que falta e nova checagem; ainda
      // sem regra, a pauta é adiada com o que falta como lacuna (sem gastar redação nem o tempo do editor).
      const gate = await readyOrResearch(topic.slug, runId, steps);
      if (!gate) return done({ status: 'STOPPED', slug: topic.slug, query, steps });
      const p = await buildPage(topic.slug, runId);
      steps.push(`page: ${p.status}${p.status === 'SAFE_STOP' ? ` (${p.reason})` : p.status === 'NOT_PUBLISHABLE' ? ` (${failureCause(p.review)})` : ''}`);
      // Parou sem página e sem lacuna registrada: as perguntas sem resposta viram lacunas, senão a fila trata
      // a pauta como esgotada e nunca volta a ela (cadeira de escritório, 21/10: 0 evidências, 0 lacunas).
      const t = loadTopic(topic.slug);
      if (p.status === 'SAFE_STOP' && t.evidence_gaps.length === 0 && r.unanswered.length) {
        writeJson(join(DATA, 'topics', `${topic.slug}.json`), TopicBrief.parse({ ...t, evidence_gaps: t.questions.filter((q) => r.unanswered.includes(q.id)).map((q) => q.text) }));
      } else if (p.status === 'SAFE_STOP' && /AUDIT_NOT_CONVERGED/.test(p.reason) && t.evidence_gaps.length === 0 && p.open_issues.length) {
        // Parou na auditoria com as perguntas respondidas (22/10, cadeira ergonômica ou gamer: 55 evidências): o
        // que o auditor não aceitou vira lacuna, e a próxima tentativa vai atrás só disso, sem refazer a pauta.
        writeJson(join(DATA, 'topics', `${topic.slug}.json`), TopicBrief.parse({ ...t, evidence_gaps: p.open_issues.slice(0, 5).map((x) => `Sustentar com fonte ou tirar: ${x.slice(0, 220)}`) }));
      }
      // Parou, não escreveu página e não registrou lacuna: do jeito que está, a pauta volta como "retomada" no
      // ciclo seguinte e repete a mesma tentativa, para sempre. É o caminho novo de 29/10 (retomada), e ele não
      // tem contador: o improve tem MAX_IMPROVE_ATTEMPTS, este não tinha nada. Sem ninguém olhando, um estouro
      // de teto que se repete custaria ~30 créditos por ciclo indefinidamente. Adia 3 dias, como a checagem
      // antes da redação já faz: a pauta volta sozinha, mas uma vez a cada 3 dias, não 4 vezes por dia.
      const depois = loadTopic(topic.slug);
      if (p.status === 'SAFE_STOP' && depois.evidence_gaps.length === 0 && !loadPages().some((x) => x.slug === topic.slug)) {
        writeState(DEFERRED_FILE, { ...readState<Record<string, string>>(DEFERRED_FILE, {}), [topic.slug]: new Date().toISOString() });
        steps.push(`pauta "${query}" adiada por ${DEFER_DAYS} dias: parou sem página e sem lacuna para perseguir (${p.reason.slice(0, 60)})`);
      }
      if (p.status === 'PASS') {
        const e = await editPage(p.page, runId);
        steps.push(`edit: ${e.status}`);
      }
      if (p.status === 'NOT_PUBLISHABLE') await autoCorrect(topic.slug, runId, steps);
    }
  } catch (e) {
    // Teto de créditos ou falha do provedor FORA do buildPage (que já converte isso em parada segura). De 29/10 a
    // 03/11, três ciclos caíram assim: teto na revisão do editPage depois de uma página APROVADA, teto na checagem
    // antes da redação, e as 3 leituras da coerência falhando juntas. Ciclo que cai sai antes do commit, e o
    // seguinte faz reset --hard: 163 créditos (22% do período) foram jogados fora, junto com uma página aprovada.
    // Parar aqui é seguro: cada etapa só grava o que terminou, então o que está em disco é aprendizado válido.
    if (e instanceof LlmError) {
      steps.push(`ciclo parou por ${e.code === 'BUDGET_EXCEEDED' ? 'teto de créditos' : 'falha do provedor'} (${e.message.slice(0, 100)}); o que já tinha sido feito fica guardado`);
      const pg = loadPages().find((p) => p.slug === topic.slug);
      return done({ status: pg ? (pg.status !== 'draft' ? 'PAGE_APPROVED' : 'PAGE_DRAFT') : 'STOPPED', slug: topic.slug, query, steps });
    }
    if (!(e instanceof SearchError) || e.code !== 'MONTHLY_CAP') throw e;
    steps.push(`cota de busca do Tavily esgotada: a pauta "${query}" espera a cota voltar (nada foi adiado). ${(e as Error).message.slice(0, 120)}`);
    return done(maintained ? { status: 'MAINTENANCE', slug: 'manutencao', steps } : { status: 'STOPPED', slug: topic.slug, query, steps });
  }
  const page = loadPages().find((p) => p.slug === topic.slug);
  // Sem página gravada não há rascunho: 06/11, o cobertor parou na redação e o PR dizia "deixa o rascunho em
  // Páginas: seu veredito", que não existia.
  const status = !page ? 'STOPPED' : page.status !== 'draft' ? 'PAGE_APPROVED' : 'PAGE_DRAFT';
  // Página aprovada neste ciclo já sai com exemplos à venda, se sobrar orçamento.
  if (status === 'PAGE_APPROVED') {
    await maintainProducts(runId, steps, topic.slug);
    await maintainImages(steps);
  }
  return done({ status, slug: topic.slug, query, steps });
}

// Correção automática (22/10, editor: "melhoria contínua"): rascunho que a revisão achou fraco recebe UMA vez a
// correção que o quadro sugeriria (regras "Se você…" das fontes + problemas apontados), sem pesquisa nova. O
// ajuste só grava se a revisão de leitor não piorar. O editor recebe a melhor versão e só decide.
export const AUTO_CORRECT_MIN_CREDITS = 8;
const COHERENCE_FIX_ROUNDS = 2;
export async function autoCorrect(slug: string, runId: string, steps: string[]): Promise<void> {
  try {
    if (creditsLeft() < AUTO_CORRECT_MIN_CREDITS) return;
    const page = loadPages().find((p) => p.slug === slug);
    if (!page || page.status !== 'draft') return;
    const f = join(DATA, 'runs', runId, 'page.json');
    const review = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).review : null;
    const { correctionText, rulesFromNotes } = await import('../board.ts');
    // Coerência (stages/coherence.ts) reprovou: conserta só os blocos apontados, com a frase que ela sugeriu (25/10: a
    // correção pelo texto geral reescreveu a resposta inteira e saiu pior ou caiu na regra de condição repetida).
    // Depois do conserto ela confere de novo; o mesmo erro costuma estar em outro bloco (26/10, nos dois rascunhos
    // de cadeira), então há uma segunda rodada. O cartão mostra o resultado da última conferência.
    const cohOf = (r: unknown) => (((r as { coherence?: { check?: string; ref: string; problem: string; fix: string }[] } | null)?.coherence ?? []).filter((f) => !f.ref.includes('.r')));
    const { adjustWithResearch } = await import('./requests.ts');
    let coh = cohOf(review);
    let msg = '';
    if (!coh.length) {
      const text = correctionText(review, rulesFromNotes(loadTopic(slug).editorial_notes));
      if (!text) return;
      msg = await adjustWithResearch(slug, text, newRunId(`${slug}-autocorrecao`), undefined, { research: false, learn: false });
    }
    for (let round = 0; coh.length && round < COHERENCE_FIX_ROUNDS; round++) {
      const fixRun = newRunId(`${slug}-autocorrecao`);
      const text = coh.map((f) => `No bloco ${f.ref}: ${f.problem.replace(/[.\s]+$/, '')}. Conserto: ${f.fix}`).join(' ');
      const m = await adjustWithResearch(slug, text, fixRun, undefined, { research: false, learn: false, refs: coh.map((f) => f.ref) });
      if (/NÃO salvo|^ajuste não aplicado/.test(m)) { if (!round) msg = m; break; }
      msg = m;
      const fixed = loadPages().find((p) => p.slug === slug);
      const pf = join(DATA, 'runs', fixRun, 'page.json');
      if (!fixed || !existsSync(pf)) break;
      const { auditCoherence } = await import('./coherence.ts');
      const { buildIndex } = await import('../store.ts');
      const idx = buildIndex();
      const c = await auditCoherence(fixed, loadTopic(slug).primary_query, idx.claims, idx.sources);
      const st = JSON.parse(readFileSync(pf, 'utf8'));
      const rv = { ...st.review, coherence: c.findings, ...(c.findings.length ? { publishable: false, reader_problems: [...c.problems, ...(st.review?.reader_problems ?? [])] } : {}) };
      writeFileSync(pf, JSON.stringify({ ...st, review: rv }, null, 2) + '\n');
      steps.push(`coerência depois da correção ${round + 1}: ${c.findings.length ? `ainda ${c.findings.length} problema(s)` : 'limpa'}`);
      // Sem avanço (os mesmos problemas nos mesmos blocos): outra rodada repetiria o conserto que não pegou (26/10,
      // cadeira de tela: a fonte só fala de um modelo; o que resolve é tirar o bloco, decisão do editor).
      const key = (f: { check?: string; ref: string }) => `${f.check}|${f.ref}`;
      const prev = new Set(coh.map(key));
      coh = cohOf(rv);
      if (coh.every((f) => prev.has(key(f)))) break;
    }
    if (!msg) return;
    const note = /^ajuste não aplicado/.test(msg) ? 'não aplicada (a versão corrigida ficou pior; o rascunho original fica)' : /NÃO salvo/.test(msg) ? `não salva (${msg.slice(0, 120)})` : `aplicada${/nota ([\d.]+) de 4; antes ([\d.]+)/.exec(msg) ? ` (nota de leitor ${/nota ([\d.]+) de 4; antes ([\d.]+)/.exec(msg)![2]} → ${/nota ([\d.]+) de 4/.exec(msg)![1]} de 4)` : ''}`;
    steps.push(`correção automática do rascunho: ${note}`);
  } catch (e) {
    steps.push(`correção automática do rascunho: falhou (${(e as Error).message.slice(0, 80)})`);
  }
}

// Checagem do dado que decide antes da redação (readiness.ts). true = pode escrever (regras gravadas como nota
// da pauta para o redator); false = pauta adiada, com o que falta registrado como lacuna.
// Devolve as regras sustentadas (a nova tentativa confere se alguma usa evidência nova) ou false.
export async function readyOrResearch(slug: string, runId: string, steps: string[]): Promise<false | Readiness['rules']> {
  let r = await decisionReadiness(slug, loadTopic(slug));
  logReadiness(runId, 0, r);
  if (!r.ready) {
    steps.push(`checagem antes de escrever: falta ${r.missing[0] ? corte(r.missing[0], 140) : 'regra de escolha'}; busca dirigida`);
    const t = loadTopic(slug);
    writeJson(join(DATA, 'topics', `${slug}.json`), TopicBrief.parse({ ...t, evidence_gaps: [...new Set([...r.missing, ...r.queries])].slice(0, 5) }));
    // Busca dirigida mais larga antes de desistir: mais fabricantes do tipo, um a um (23/10: "pena ou fibra" foi
    // adiada depois de buscar em 2 dos 18 fabricantes de travesseiro cadastrados).
    // 12/11 (auditoria): com o MESMO runId, discover.json/research.json da primeira passada eram sobrescritos e o cartão
    // dizia "0 fontes, 0 evidências" quando a busca dirigida tinha trazido 8 fontes e 26 evidências. Agora relatório
    // próprio e uma linha com a contagem.
    const d = await discoverSources(slug, `${runId}-dirigida`, { maxSearches: 5, maxSources: 8, makerSearches: 6 });
    const rd = d.added.length ? await research(slug, `${runId}-dirigida`) : null;
    steps.push(`busca dirigida: +${d.added.length} fonte(s), +${rd?.accepted.length ?? 0} evidência(s)`);
    r = await decisionReadiness(slug, loadTopic(slug));
    logReadiness(runId, 1, r);
    if (!r.ready) {
      const t2 = loadTopic(slug);
      writeJson(join(DATA, 'topics', `${slug}.json`), TopicBrief.parse({ ...t2, evidence_gaps: r.missing.length ? r.missing : t2.evidence_gaps }));
      steps.push(`pauta adiada antes da redação: as evidências não dizem o que escolher (${r.missing[0] ? corte(r.missing[0], 140) : 'sem regra de escolha'})`);
      writeState(DEFERRED_FILE, { ...readState<Record<string, string>>(DEFERRED_FILE, {}), [slug]: new Date().toISOString() });
      return false;
    }
  }
  // Lados da decisão (stages/lados.ts, 13/11): "A ou B" com um lado sem nenhuma evidência da pauta não vai ao redator.
  // As regras acima podem passar com um produto fazendo o papel do lado que falta (pillow top da Luuna como "topper").
  {
    const { ladosSemEvidencia } = await import('./lados.ts');
    const { buildIndex } = await import('../store.ts');
    const { claimsForTopic } = await import('./draft-schema.ts');
    const t = loadTopic(slug);
    const falta = ladosSemEvidencia(t.primary_query, claimsForTopic(t, buildIndex().claims.values()).map((c) => c.quote));
    if (falta.length) {
      const lacunas = falta.map((l) => `Evidência primária sobre "${l}" (o lado da comparação que nenhuma fonte da pauta menciona): o que é, como se usa e o que a ficha declara.`);
      writeJson(join(DATA, 'topics', `${slug}.json`), TopicBrief.parse({ ...t, evidence_gaps: [...new Set([...lacunas, ...t.evidence_gaps])].slice(0, 5) }));
      writeState(DEFERRED_FILE, { ...readState<Record<string, string>>(DEFERRED_FILE, {}), [slug]: new Date().toISOString() });
      steps.push(`pauta adiada antes da redação: nenhuma evidência da pauta fala de ${falta.map((l) => `"${l}"`).join(' e ')}; escrever agora seria comparar um lado só`);
      return false;
    }
  }
  saveRules(slug, loadTopic(slug), r.rules);
  steps.push(`checagem antes de escrever: ${r.rules.length} regras de escolha sustentadas`);
  return r.rules;
}

// Resumo que o script de ciclo usa como título e corpo do PR.
function writePrSummary(r: CycleResult, runId: string): void {
  const dir = join(ROOT, '.pr');
  mkdirSync(dir, { recursive: true });
  const noPage = r.status === 'STOPPED';
  const title = r.status === 'MAINTENANCE' ? 'Manutenção: produtos, imagens e re-auditoria' : r.status === 'PAGE_APPROVED' ? `Página nova: ${r.query}` : noPage ? `Tentativa sem página: ${r.query ?? r.slug}` : `Tentativa (rascunho): ${r.query}`;
  const body = [
    `**Pauta:** ${r.query ?? '— (manutenção)'}`,
    // 28/10: dizia "não será publicada; o merge só guarda o aprendizado", e não é verdade — o rascunho entra em
    // "Páginas: seu veredito" e o editor pode aprová-lo (foi o que aconteceu com os dois travesseiros, hoje no
    // ar). O painel já dizia certo; o texto do commit tinha ficado para trás e contradizia a tela.
    // 06/11: sem página gravada (STOPPED), não há rascunho para veredito; o merge guarda só o aprendizado.
    `**Resultado:** ${r.status === 'MAINTENANCE' ? '🔧 manutenção: produtos (disponibilidade, exemplos novos), imagens e correções da re-auditoria em páginas no ar; veja a prévia antes de aceitar' : r.status === 'PAGE_APPROVED' ? '✅ aprovada pela auditoria e pela revisão editorial: o merge publica' : noPage ? `⛔ ${plainOutcome(r.steps) ?? 'não virou página'}. Não há rascunho para veredito: o merge guarda só o aprendizado (fontes, evidências, lacunas)` : '📝 rascunho: não vai ao ar com o merge. Ele guarda o aprendizado (fontes, evidências, lacunas) e deixa o rascunho em "Páginas: seu veredito", onde você aprova, pede correção ou recusa'}`,
    '',
    '**Etapas:**',
    ...r.steps.map((s) => `- ${s}`),
    '',
    `**Custo do ciclo:** ~${r.credits.toFixed(1)} créditos de IA · hoje: ~${creditsToday().toFixed(1)} de ${DAILY_CREDIT_CAP} · Tavily no mês: ${creditsThisMonth()}`,
    `**Execução:** \`${runId}\` (detalhes em data/runs/)`,
  ].join('\n');
  writeFileSync(join(dir, 'title.txt'), title);
  writeFileSync(join(dir, 'body.md'), body);
  writeFileSync(join(dir, 'slug.txt'), r.slug ?? 'ciclo');
}
