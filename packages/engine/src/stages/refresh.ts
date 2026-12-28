import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AVAILABILITY_MAX_AGE_DAYS, Claim, checkProduct, normalizeForMatch, quoteAppearsIn, type Product, type Source } from '@bem-apoiado/core';
import { loadNiche } from '../niche.ts';
import { writeStage } from '../runs.ts';
import { haCotaTavily, webSearch } from '../search.ts';
import { snapshotFromSearch } from '../snapshot.ts';
import { loadRegistry } from './discover.ts';
import { buildIndex, CLAIMS_DIR, DATA, loadProducts, PRODUCTS_DIR, readState, sourceText, writeJson, writeState } from '../store.ts';
import { claimIdFor } from './research.ts';
import { brandProblem, captureListing, kindExcluded, registerListingOnly } from './products.ts';
import { semEstoque } from '../listing-stock.ts';

// Renovação da disponibilidade: cada produto tem o anúncio recapturado antes de a prova envelhecer
// (o gate recusa disponibilidade com mais de 30 dias). Só renova se o MESMO trecho literal continua
// no anúncio; se sumiu, se o anúncio diz que não há oferta, ou se a prova venceu sem recaptura, o produto
// sai do catálogo (vai para products-retired/ com o motivo). Cartão velho ou falso nunca chega ao site.

export const RETIRED_DIR = join(DATA, 'products-retired');
export const REFRESH_AFTER_DAYS = 7;


// 08/12/2026 (PM, mesma correção do FC 2fc84451): o trecho guardado traz a MOLDURA da Amazon, que muda sem o produto
// mudar: "![título](url-da-imagem)" (a URL da imagem troca) e o sufixo " | Amazon.com.br". Em 17 de 23 aposentados do BA
// o título do produto estava idêntico na página nova (Castor D45, Luuna Cooling, Ortobom Highfoam...). A identidade é o
// TÍTULO: casa o trecho inteiro ou o título sem a moldura (≥ 20 caracteres); a prova renovada guarda o que casou, que
// está literalmente na captura nova. Troca de produto no mesmo ASIN muda o título e continua fora.
// 08/12/2026 (tarde, do FC): prova antiga vinda do índice de busca guarda o título CORTADO ("… Com 1 ..."); sem as
// reticências o começo do título casa com a página completa.
const RETICENCIAS = /\s*(?:\.{3}|…)\s*$/;
export const tituloDoTrecho = (q: string) => (/^!\[(.+?)\]\(/.exec(q.trim())?.[1] ?? q).replace(/\s*[:|]\s*Amazon\.com\.br\b.*$/is, '').replace(RETICENCIAS, '').trim();
// Título da página capturada: o primeiro "# " que não é bloco da Amazon ("Sobre este item", link de resumo).
export const tituloDaCaptura = (text: string) =>
  text.split('\n').map((l) => /^#\s+(.+)$/.exec(l.trim())?.[1]?.trim()).find((t): t is string => !!t && t.length >= 10 && !t.startsWith('[') && !/^sobre este item/i.test(t)) ?? null;
// A Amazon reescreve títulos (FC: "Dremel 9929 Broca de gravador…" → "Ponta de Diamante para Gravador Dremel, 9929, Cinza").
// Mesmo produto = mesma marca + TODOS os códigos com número do rótulo no título da página. Rótulo sem código não usa
// esta saída; troca de modelo no ASIN continua fora.
export function mesmoModelo(p: Pick<Product, 'label' | 'brand'>, text: string): string | null {
  const t = tituloDaCaptura(text);
  if (!t) return null;
  const n = normalizeForMatch(t);
  const codigos = p.label.split(/\s+/).filter((w) => /\d/.test(w) && w.length >= 3).map(normalizeForMatch);
  return codigos.length && n.includes(normalizeForMatch(p.brand)) && codigos.every((c) => n.includes(c)) ? t : null;
}
export function trechoQueCasa(oldQuote: string, text: string, p?: Pick<Product, 'label' | 'brand'>): string | null {
  if (quoteAppearsIn(oldQuote, text)) return oldQuote;
  const t = tituloDoTrecho(oldQuote);
  if (t.length >= 20 && t !== oldQuote && quoteAppearsIn(t, text)) return t;
  return p ? mesmoModelo(p, text) : null;
}
// Resumo do índice de busca com o título cortado não prova nem desmente o anúncio: é falha de leitura.
export function tituloCortado(oldQuote: string, text: string): boolean {
  const t = normalizeForMatch(tituloDoTrecho(oldQuote));
  return text.split('\n').some((l) => {
    const m = /^(.{20,}?)\s*(?:\.{3}|…)\s*$/.exec(l.trim());
    return !!m && t.startsWith(normalizeForMatch(m[1]!)) && !quoteAppearsIn(tituloDoTrecho(oldQuote), text);
  });
}
// Captura sem a marca do produto (página genérica de ~1,4 KB, de política de devolução) é FALHA DE LEITURA, não
// "trecho mudou" nem "sem estoque" (Herval e Emma saíram assim em 02/12).
export const capturaSemAnuncio = (text: string, brand: string) => !normalizeForMatch(text).includes(normalizeForMatch(brand));

export interface RefreshReport {
  run_id: string;
  refreshed: { asin: string; claim_id: string }[];
  retired: { asin: string; reason: string }[];
  kept: { asin: string; reason: string }[];
}

type Capture = (asin: string) => Promise<Source | string>;

const ageDays = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / 86_400_000;

function retire(p: Product, reason: string, now: Date): void {
  writeJson(join(RETIRED_DIR, `${p.asin}.json`), { ...p, retired_at: now.toISOString(), reason });
  const f = join(PRODUCTS_DIR, `${p.asin}.json`);
  if (existsSync(f)) unlinkSync(f);
}

// Página do anúncio bloqueada (a Amazon devolve vazio à leitura automática desde 21/10): a prova vem do
// título e do resumo do próprio anúncio no índice de busca, só para marca do cadastro de fabricantes. O
// cartão passa a dizer "anúncio encontrado em". Sem isto, os cartões dos colchões sairiam do ar em 30 dias.
export type IndexLookup = (p: Product) => Promise<Source | null>;
export const lookupInSearchIndex: IndexLookup = async (p) => {
  const makers = loadRegistry().allow.filter((a) => a.source_class === 'manufacturer');
  const norm = (t: string) => normalizeForMatch(t);
  if (!makers.some((m) => [m.publisher, ...(m.aliases ?? [])].some((n) => norm(n) === norm(p.brand)))) return null;
  // Nome curto, título do anúncio (o trecho da prova anterior) e o código: o primeiro que trouxer o anúncio.
  const quote = buildIndex().claims.get(p.availability_claim_id ?? '')?.quote ?? '';
  const queries = [p.label, quote.split(/\s+/).slice(0, 8).join(' '), p.asin].filter((q, i, a) => q && a.indexOf(q) === i);
  let h: Awaited<ReturnType<typeof webSearch>>[number] | undefined;
  for (const q of queries) {
    h = (await webSearch(q, { maxResults: 8, includeDomains: ['amazon.com.br'] })).find((x) => x.url.includes(`/dp/${p.asin}`) || x.url.includes(`/gp/product/${p.asin}`));
    if (h) break;
  }
  if (!h) return null;
  return snapshotFromSearch({ url: `https://www.amazon.com.br/dp/${p.asin}`, text: `${h.title.replace(/\s*[:|-]\s*Amazon\.com\.br.*$/i, '')}\n${h.content}`, publisher: 'Amazon.com.br', sourceClass: 'retailer_listing' });
};

export async function refreshProducts(
  runId: string,
  opts: { maxAgeDays?: number; now?: Date } = {},
  capture: Capture = captureListing,
  fromIndex: IndexLookup = lookupInSearchIndex,
): Promise<RefreshReport> {
  const now = opts.now ?? new Date();
  const maxAge = opts.maxAgeDays ?? REFRESH_AFTER_DAYS;
  const niche = loadNiche();
  const labels = new Map(niche.product_kinds.map((k) => [k.id, k.label]));
  const idx = buildIndex();
  const report: RefreshReport = { run_id: runId, refreshed: [], retired: [], kept: [] };

  // Última tentativa por ASIN (fora do git): enquanto o ramo com a renovação não é aceito, o main
  // continua com a prova antiga; sem isto o ciclo recapturaria (e pagaria) todo dia.
  const tried = readState<Record<string, string>>('products-refresh.json', {});
  for (const p of loadProducts()) {
    if (p.evidence === 'editor') {
      await assumirEscolhaDoEditor(p, report, tried, now, runId, capture, idx, labels);
      continue;
    }
    const excluded = kindExcluded(p.label, p.kind);
    if (excluded) {
      const why = `subtipo de outro propósito ("${excluded}")`;
      retire(p, why, now);
      report.retired.push({ asin: p.asin, reason: why });
      continue;
    }
    const badBrand = brandProblem(p.brand, labels.get(p.kind) ?? p.kind);
    if (badBrand) {
      retire(p, badBrand, now);
      report.retired.push({ asin: p.asin, reason: badBrand });
      continue;
    }
    const old = idx.claims.get(p.availability_claim_id ?? '');
    const age = old ? ageDays(old.captured_at, now) : Infinity;
    if (age < maxAge) continue;
    const expiredNow = age > AVAILABILITY_MAX_AGE_DAYS;
    if (!expiredNow && tried[p.asin] && ageDays(tried[p.asin]!, now) < maxAge) continue;
    tried[p.asin] = now.toISOString();
    const expired = age > AVAILABILITY_MAX_AGE_DAYS;
    if (!old) {
      retire(p, 'prova de disponibilidade inexistente', now);
      report.retired.push({ asin: p.asin, reason: 'prova de disponibilidade inexistente' });
      continue;
    }
    if (!haCotaTavily()) {
      // Sem cota de busca: só tira do ar o que já venceu; o resto espera o próximo mês.
      if (expired) {
        retire(p, 'prova vencida e cota mensal do Tavily esgotada', now);
        report.retired.push({ asin: p.asin, reason: 'prova vencida; cota do Tavily esgotada' });
      } else report.kept.push({ asin: p.asin, reason: 'cota do Tavily esgotada' });
      continue;
    }
    let fresh: Source | string = await capture(p.asin);
    if (typeof fresh !== 'string' && capturaSemAnuncio(sourceText(fresh.id) ?? '', p.brand)) fresh = 'anúncio não capturado: página sem o anúncio';
    if (typeof fresh === 'string') fresh = (await fromIndex(p).catch(() => null)) ?? fresh;
    if (typeof fresh === 'string') {
      // Falha de captura pode ser passageira: só retira se a prova já venceu.
      if (expired) {
        retire(p, `prova vencida e ${fresh}`, now);
        report.retired.push({ asin: p.asin, reason: fresh });
      } else report.kept.push({ asin: p.asin, reason: fresh });
      continue;
    }
    const text = sourceText(fresh.id) ?? '';
    if (tituloCortado(old.quote, text)) {
      const why = 'anúncio não capturado: título cortado no índice de busca';
      if (expired) {
        retire(p, `prova vencida e ${why}`, now);
        report.retired.push({ asin: p.asin, reason: why });
      } else report.kept.push({ asin: p.asin, reason: why });
      continue;
    }
    const reason = semEstoque(text, fresh)
      ?? (!trechoQueCasa(old.quote, text, p)
        ? 'trecho do anúncio mudou'
        : null);
    if (reason) {
      retire(p, reason, now);
      report.retired.push({ asin: p.asin, reason });
      continue;
    }
    // Mesmo conteúdo do arquivo anterior: o snapshot é reaproveitado e a prova ganha só a data nova.
    const quote = trechoQueCasa(old.quote, text, p)!;
    const claim = Claim.parse({ ...old, quote, id: claimIdFor(fresh.id, quote), source_id: fresh.id, captured_at: now.toISOString(), run_id: runId });
    idx.claims.set(claim.id, claim);
    idx.sources.set(fresh.id, fresh);
    const updated: Product = { ...p, availability_claim_id: claim.id };
    const problems = checkProduct(updated, idx, now, labels.get(p.kind), niche.forbidden_terms);
    if (problems.length) {
      const why = problems.map((x) => x.code).join(',');
      retire(p, why, now);
      report.retired.push({ asin: p.asin, reason: why });
      continue;
    }
    writeJson(join(CLAIMS_DIR, `${claim.id}.json`), claim);
    writeJson(join(PRODUCTS_DIR, `${p.asin}.json`), updated);
    report.refreshed.push({ asin: p.asin, claim_id: claim.id });
  }
  await reativarAposentadosPorEngano(report, tried, now, runId, capture, idx, labels, niche.forbidden_terms);
  writeState('products-refresh.json', tried);
  writeStage(runId, 'refresh-products', report);
  return report;
}

// ESCOLHA DO EDITOR PERTO DE VENCER (28/12/2026, PM): 16 cartões venceram juntos porque só o editor reconferia. Depois de
// EDITOR_RELER_DIAS o motor lê o anúncio; com marca, modelo e tipo no texto e sem aviso de falta de estoque, o produto
// passa ao nível "só anúncio" e entra na renovação automática. A data do editor nunca é renovada pelo motor, e leitura
// que não comprova não retira nada: o cartão só some se vencer sem reconferência.
export const EDITOR_RELER_DIAS = 30;
async function assumirEscolhaDoEditor(p: Product, report: RefreshReport, tried: Record<string, string>, now: Date, runId: string, capture: Capture, idx: ReturnType<typeof buildIndex>, labels: Map<string, string>): Promise<void> {
  if (ageDays(p.editor?.checked_at ?? '1970-01-01', now) < EDITOR_RELER_DIAS) return;
  const key = `editor:${p.asin}`;
  if (tried[key] && ageDays(tried[key]!, now) < REFRESH_AFTER_DAYS) return;
  if (!haCotaTavily()) return;
  tried[key] = now.toISOString();
  const fresh = await capture(p.asin);
  const falha = typeof fresh === 'string' ? fresh : capturaSemAnuncio(sourceText(fresh.id) ?? '', p.brand) ? 'anúncio não capturado: página sem o anúncio' : null;
  if (falha || typeof fresh === 'string') {
    report.kept.push({ asin: p.asin, reason: `escolha do editor: ${falha}` });
    return;
  }
  const model = p.label.startsWith(p.brand) ? p.label.slice(p.brand.length).trim() : p.label;
  const r = await registerListingOnly({ brand: p.brand, model, kind: p.kind, asin: p.asin, listing: fresh, runId }, idx, labels.get(p.kind) ?? p.kind);
  if (!r.ok) {
    report.kept.push({ asin: p.asin, reason: `escolha do editor: ${r.reason}` });
    return;
  }
  writeJson(join(PRODUCTS_DIR, `${p.asin}.json`), { ...r.product, label: p.label, added_at: p.added_at });
  report.refreshed.push({ asin: p.asin, claim_id: r.product.availability_claim_id! });
}

// REATIVAÇÃO (08/12/2026, PM): aposentados desde 01/11 por "trecho mudou" ou "sem estoque" podem ter saído pela moldura
// do trecho ou por página genérica. Cada um é relido UMA vez (GET do anúncio, sem busca paga) e volta ao catálogo só se
// a página traz a marca, não está sem estoque (semEstoque) e tem o mesmo título da prova antiga. O que volta aparece no
// ramo de manutenção como qualquer renovação.
export const REATIVAR_DESDE = '2026-11-01';
const reativavel = (reason = '') => reason === 'trecho do anúncio mudou' || reason === 'anúncio sem oferta disponível' || reason.startsWith('sem estoque') || reason.startsWith('prova vencida e anúncio não capturado');
// 08/12 (tarde, do FC): só leitura CONCLUSIVA (página com a marca) gasta a tentativa; leitura falha conta em
// "reativar-falhas:" e desiste depois de REATIVAR_MAX_FALHAS. No FC a 1ª rodada perdeu a Makita DF333DZ assim.
// 10/12: no FC, 6 falhas em 1,5 dia esgotaram a reativação durante um bloqueio. Uma tentativa a cada 20 h, até 14.
const REATIVAR_MAX_FALHAS = 14;
const REATIVAR_INTERVALO_H = 20;
async function reativarAposentadosPorEngano(report: RefreshReport, tried: Record<string, string>, now: Date, runId: string, capture: Capture, idx: ReturnType<typeof buildIndex>, labels: Map<string, string>, forbidden: string[]): Promise<void> {
  if (!existsSync(RETIRED_DIR)) return;
  for (const n of readdirSync(RETIRED_DIR).filter((x) => x.endsWith('.json'))) {
    const f = join(RETIRED_DIR, n);
    const r = JSON.parse(readFileSync(f, 'utf8')) as Product & { retired_at?: string; reason?: string };
    const falhas = Number(tried[`reativar-falhas:${r.asin}`] ?? 0);
    if (!reativavel(r.reason) || (r.retired_at ?? '') < REATIVAR_DESDE || tried[`reativar:${r.asin}`] || falhas >= REATIVAR_MAX_FALHAS) continue;
    // Aposentado neste mesmo ciclo: acabou de ser lido; tenta no próximo.
    if ((r.retired_at ?? '') === now.toISOString()) continue;
    const ultima = tried[`reativar-ultima:${r.asin}`];
    if (ultima && ageDays(ultima, now) * 24 < REATIVAR_INTERVALO_H) continue;
    if (existsSync(join(PRODUCTS_DIR, `${r.asin}.json`))) continue;
    const old = idx.claims.get(r.availability_claim_id ?? '');
    if (!old) continue;
    const fresh = await capture(r.asin);
    const text = typeof fresh === 'string' ? '' : (sourceText(fresh.id) ?? '');
    if (typeof fresh === 'string' || capturaSemAnuncio(text, r.brand) || tituloCortado(old.quote, text)) {
      tried[`reativar-falhas:${r.asin}`] = String(falhas + 1);
      tried[`reativar-ultima:${r.asin}`] = now.toISOString();
      report.kept.push({ asin: r.asin, reason: `reativação adiada: leitura do anúncio falhou (${falhas + 1}/${REATIVAR_MAX_FALHAS})` });
      continue;
    }
    tried[`reativar:${r.asin}`] = now.toISOString();
    const quote = trechoQueCasa(old.quote, text, r);
    if (semEstoque(text, fresh) || !quote) continue;
    const { retired_at: _a, reason: _b, ...p } = r;
    const claim = Claim.parse({ ...old, quote, id: claimIdFor(fresh.id, quote), source_id: fresh.id, captured_at: now.toISOString(), run_id: runId });
    idx.claims.set(claim.id, claim);
    idx.sources.set(fresh.id, fresh);
    const updated = { ...p, availability_claim_id: claim.id } as Product;
    if (checkProduct(updated, idx, now, labels.get(p.kind), forbidden).length) continue;
    writeJson(join(CLAIMS_DIR, `${claim.id}.json`), claim);
    writeJson(join(PRODUCTS_DIR, `${p.asin}.json`), updated);
    unlinkSync(f);
    report.refreshed.push({ asin: p.asin, claim_id: claim.id });
    report.kept.push({ asin: p.asin, reason: `reativado: aposentado em ${(r.retired_at ?? '').slice(0, 10)} por "${r.reason}" e o anúncio continua à venda` });
  }
}
