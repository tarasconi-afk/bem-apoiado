import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { affiliateUrl, amazonSearchUrl, checkProduct, citacaoSemAlegacao, hasListingItem, motivoInadequado, textoDoProduto, tiposParaProduto, DEFAULT_THEME, placeLinks, Theme, referencedClaimIds, type Claim, type PageSpec, type Product, type Source } from '@bem-apoiado/core';
import * as motor from '@bem-apoiado/engine';
import { citedSearchLinks, loadAdequacao, loadImageRegistry, loadNiche, ROOT, SEARCH_INDEX_NOTE } from '@bem-apoiado/engine';

// 28/12: cada página relia do disco todas as evidências, pautas e páginas, dezenas de vezes (9 a 17 s por página, ~15 min
// de publicação). Os dados não mudam durante a montagem, então cada leitura acontece uma vez. No modo dev, lê sempre.
const umaVez = <T>(ler: () => T): (() => T) => {
  let lido: { v: T } | undefined;
  return () => (import.meta.env.PROD ? (lido ??= { v: ler() }).v : ler());
};
const buildIndex = umaVez(motor.buildIndex);
const loadAnchors = umaVez(motor.loadAnchors);
const loadClaims = umaVez(motor.loadClaims);
const loadSearchLinks = umaVez(motor.loadSearchLinks);
const loadPages = umaVez(motor.loadPages);
const loadProducts = umaVez(motor.loadProducts);
const loadSources = umaVez(motor.loadSources);
export const loadTopics = umaVez(motor.loadTopics);

// Indexação só é liberada com SITE_INDEXABLE=true explícito no ambiente de deploy.
export const INDEXABLE = process.env.SITE_INDEXABLE === 'true';

// Marca, textos e vocabulário de produtos vêm do perfil de nicho (data/niche.json).
export const NICHE = loadNiche();
export const BRAND = NICHE.brand;

// Só páginas aprovadas e auditadas vão ao ar. Rascunhos aparecem apenas com SITE_SHOW_DRAFTS=true (preview).
export function publicPages(): PageSpec[] {
  const showDrafts = process.env.SITE_SHOW_DRAFTS === 'true';
  return loadPages().filter((p) => p.status !== 'draft' || showDrafts);
}

// Fontes agrupadas por documento: o número da citação aponta para a fonte, e cada fonte lista
// os trechos literais que a página usou dela.
export interface SourceNote {
  n: number;
  source: Source;
  claims: Claim[];
}

export interface Footnotes {
  notes: SourceNote[];
  numberFor: (claimIds: string[]) => number[];
}

export function footnotesFor(page: PageSpec): Footnotes {
  const claims = new Map(loadClaims().map((c) => [c.id, c]));
  const sources = new Map(loadSources().map((s) => [s.id, s]));
  const bySource = new Map<string, SourceNote>();
  for (const id of referencedClaimIds(page)) {
    const c = claims.get(id);
    const s = c ? sources.get(c.source_id) : undefined;
    if (!c || !s) continue;
    if (!bySource.has(s.id)) bySource.set(s.id, { n: bySource.size + 1, source: s, claims: [] });
    bySource.get(s.id)!.claims.push(c);
  }
  return {
    notes: [...bySource.values()],
    numberFor: (ids) =>
      [...new Set(ids.map((id) => bySource.get(claims.get(id)?.source_id ?? '')?.n).filter((n): n is number => !!n))].sort(
        (a, b) => a - b,
      ),
  };
}

export function readingMinutes(page: PageSpec): number {
  let words = page.verdict.text.split(/\s+/).length;
  for (const s of page.sections)
    for (const b of s.blocks)
      words += b.kind === 'table' ? b.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ').split(/\s+/).length / 2 : b.text.split(/\s+/).length;
  return Math.max(1, Math.round(words / 200));
}

export const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

// 28/12: no cartão, a data curta (o texto longo ocupava duas linhas no celular).
export const dataCurta = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' });

export const KIND_LABEL: Record<string, string> = Object.fromEntries(NICHE.product_kinds.map((k) => [k.id, k.label]));

export interface ProductCard {
  product: Product;
  url: string;
  specs: { statement: string; sourceUrl: string; publisher: string }[];
  // Nível "só anúncio": trecho literal do anúncio que descreve o tipo (quem afirma é o vendedor).
  listingQuote: string | null;
  checkedAt: string;
  checkedByEditor: boolean;
  // Prova só pelo índice de busca (página do anúncio bloqueada): o cartão não afirma disponibilidade.
  searchOnly: boolean;
  // Escolhido pelo editor (link colado no painel): o cartão diz isso e manda conferir preço e estoque.
  editorPick: boolean;
}

// Exemplos à venda: só tipos que a pauta explica, só produtos que passam no gate agora (ficha do
// fabricante + anúncio do mesmo ASIN capturado há menos de 30 dias). Sem ordem de preferência.
// O texto cita este produto pelo nome do modelo? Palavras do rótulo que não são a marca, nem o tipo, nem medida.
const GENERIC_WORDS = new Set(['colchao', 'casal', 'solteiro', 'solteirao', 'queen', 'king', 'viuva', 'cadeira', 'travesseiro', 'escritorio', 'ergonomica', 'ergonomico', 'gamer', 'giratoria', 'molas', 'ensacadas', 'espuma', 'base', 'cama', 'pillow', 'top', 'com', 'para', 'kit', 'altura', 'ajustavel', 'regulagem', 'design', 'couro', 'legitimo', 'branco', 'preto', 'cinza', 'marrom', 'off', 'white', 'series', 'toque', 'pluma', 'travesseiros', 'misto']);
export function namesModel(p: { brand: string; label: string }, pageText: string): boolean {
  const n = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const brand = new Set(n(p.brand).split(/\s+/));
  const words = n(p.label).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !brand.has(w) && !GENERIC_WORDS.has(w) && !/^\d/.test(w));
  const t = n(pageText);
  return words.length > 0 && words.every((w) => t.includes(w));
}

const produtosValidos = umaVez(() => { const idx = buildIndex(); return loadProducts().filter((p) => checkProduct(p, idx, new Date(), KIND_LABEL[p.kind], NICHE.forbidden_terms).length === 0); });
export function productsFor(page: PageSpec): ProductCard[] {
  const topic = loadTopics().find((t) => t.slug === page.slug);
  if (!topic || topic.product_kinds.length === 0) return [];
  const idx = buildIndex();
  const text = [page.verdict.text, ...page.sections.flatMap((x) => x.blocks.map((b) => (b.kind === 'table' ? [...b.columns, ...b.rows.flatMap((r) => r.cells.map((c) => c.text))].join(' ') : b.text)))].join(' ').toLowerCase();
  const cites = (brand: string) => text.includes(brand.toLowerCase());
  // Dúvida sobre um item (pillow top, baú): só anúncio que tem o item serve; sem nenhum, a seção não aparece.
  const norm = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const terms = loadAdequacao().paginas[page.slug]?.exige.length ? [] : (topic.listing_terms ?? []).map(norm);
  // 28/12: curadoria por página (data/adequacao.json). Sem produto que sirva, a página fica só com as buscas.
  const adq = loadAdequacao();
  const tipos = tiposParaProduto(adq, page.slug, topic.product_kinds);
  const doTipo = produtosValidos().filter((p) => tipos.includes(p.kind) && !motivoInadequado(adq, page.slug, { asin: p.asin, texto: textoDoProduto(p, idx) }));
  // 12/11 (auditoria): 10 páginas no ar sem nenhum exemplo porque o filtro pelo item da pauta ("tela/estofada",
  // "queen/king", "malha/algodão") zerava um catálogo que tinha o tipo. Sem nenhum produto que case o item, entram os
  // do tipo (o leitor vê exemplos do tipo e os botões de busca, em vez de nada).
  const comItem = doTipo.filter((p) => hasListingItem(p.label, KIND_LABEL[p.kind], terms));
  return (comItem.length || !terms.length ? comItem : doTipo)
    // Com ficha oficial antes de "só anúncio" e da escolha do editor.
    .sort((a, b) => (a.evidence === b.evidence ? 0 : a.evidence === 'manufacturer' ? -1 : b.evidence === 'manufacturer' ? 1 : 0))
    .sort((a, b) => tipos.indexOf(a.kind) - tipos.indexOf(b.kind) || a.label.localeCompare(b.label))
    // Marca que o texto da página cita vem primeiro: o leitor acha à venda o modelo que acabou de comparar.
    .sort((a, b) => Number(cites(b.brand)) - Number(cites(a.brand)))
    // E, antes de todos, o próprio modelo que o texto cita pelo nome (26/10: a página falava do Firmpedic e o card
    // mostrava outro colchão).
    .sort((a, b) => Number(namesModel(b, text)) - Number(namesModel(a, text)))
    .map((p) => ({
      product: p,
      url: affiliateUrl(p.asin),
      specs: p.spec_claim_ids.map((id) => {
        const c = idx.claims.get(id)!;
        const s = idx.sources.get(c.source_id)!;
        // 12/11: ficha do fabricante com alegação de saúde não vai para o cartão (regra do nicho vale também na citação).
        return { statement: citacaoSemAlegacao(c.quote, NICHE.forbidden_terms).texto, sourceUrl: s.final_url, publisher: s.publisher };
      }).filter((x) => x.statement),
      listingQuote: p.evidence === 'listing' ? idx.claims.get(p.availability_claim_id!)!.quote : null,
      checkedByEditor: p.evidence === 'editor' && !p.editor!.by,
      checkedAt: p.evidence === 'editor' ? p.editor!.checked_at : idx.claims.get(p.availability_claim_id!)!.captured_at,
      searchOnly: p.evidence !== 'editor' && idx.sources.get(idx.claims.get(p.availability_claim_id!)!.source_id)?.note === SEARCH_INDEX_NOTE,
      editorPick: p.evidence === 'editor',
    }));
}

// Tipos que a página explica (para as ilustrações). "outro" não tem desenho próprio.
// Página sobre um item específico (pauta com termos do anúncio, como "pillow top"): o topo mostra a capa própria
// da página, não a grade dos tipos de colchão (23/10: o pillow top abria com 4 ilustrações de colchão).
export function itemFocus(page: PageSpec): boolean {
  return (loadTopics().find((t) => t.slug === page.slug)?.listing_terms ?? []).length > 0;
}

// A pergunta da página compara tipos de produto ("molas ou espuma", "misto ou espuma")? Só aí a grade de tipos ajuda
// no topo; nas outras (tamanho, densidade, firmeza), a capa própria da página faz mais sentido (23/10, editor).
const GENERIC = new Set(['colchao', 'cadeira', 'travesseiro', 'base', 'cama', 'mesa', 'suporte', 'trabalho', 'notebook']);
export function comparesKinds(page: PageSpec): boolean {
  const topic = loadTopics().find((t) => t.slug === page.slug);
  const n = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = n(`${topic?.primary_query ?? ''} ${page.title}`);
  const hit = kindsFor(page).filter((k) => n(KIND_LABEL[k] ?? k).split(/[^a-z]+/).some((w) => w.length >= 5 && !GENERIC.has(w) && q.includes(w)));
  return hit.length >= 2;
}

export function kindsFor(page: PageSpec): string[] {
  const topic = loadTopics().find((t) => t.slug === page.slug);
  return (topic?.product_kinds ?? []).filter((k) => k !== 'outro');
}

// Imagem de cada cartão da home: a capa própria da página (gerada no ciclo) ou, enquanto ela não
// existe, o primeiro tipo da página que nenhum cartão anterior usou. A home nunca repete imagem.
export function homeIllustrations(pages: PageSpec[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const p of pages) {
    const cover = `pagina-${p.slug}`;
    const k = IMAGES.some((r) => r.id === cover) ? cover : (kindsFor(p).find((x) => !used.has(x)) ?? kindsFor(p)[0] ?? 'outro');
    used.add(k);
    out.set(p.slug, k);
  }
  return out;
}

export const sourcesCount = (page: PageSpec) => footnotesFor(page).notes.length;

// Imagens ilustrativas (IA) registradas em data/images/registry.json, por id ou tipo de produto.
const IMAGES = loadImageRegistry(ROOT);
export const imageFor = (idOrKind: string) => IMAGES.find((r) => r.id === idOrKind) ?? IMAGES.find((r) => r.kind === idOrKind);

// Links internos respeitam o caminho-base do build (a prévia de ramo no painel vive em /previa/<ramo>/, em admin.bemapoiado.com).
export const href = (path: string) => `${import.meta.env.BASE_URL.replace(/\/$/, '')}${path}`;

// Ordem dos guias na home: a do Search Console (data/home-order.json, gravada pelo ciclo) quando existe;
// páginas fora dela vêm depois, das mais novas para as mais antigas.
export function homeSorted(pages: PageSpec[]): PageSpec[] {
  const f = join(ROOT, 'data/home-order.json');
  const order: string[] = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).order : [];
  const rank = (s: string) => (order.includes(s) ? order.indexOf(s) : order.length);
  return [...pages].sort((a, b) => rank(a.slug) - rank(b.slug) || b.updated_at.localeCompare(a.updated_at));
}

// Categoria de cada página: a primeira categoria do nicho que contém um dos tipos da pauta.
export const CATEGORIES = NICHE.categories;
export function categoryOf(page: PageSpec): (typeof CATEGORIES)[number] | undefined {
  const kinds = loadTopics().find((t) => t.slug === page.slug)?.product_kinds ?? [];
  return CATEGORIES.find((c) => c.kinds.some((k) => kinds.includes(k)));
}

// Guias relacionados: mesma categoria primeiro (mais tipos em comum antes), depois os demais; nunca a própria.
// 14/12: escolhidos para o site inteiro de uma vez. As max-1 primeiras vagas vão para as mais parecidas (empate desfeito
// por um embaralhamento fixo por par); a última vai para a relacionada que tem MENOS links até ali. Antes valia só a
// pontuação e a ordem da lista, e páginas inteiras ficavam sem nenhum link interno (FC: esmerilhadeira-qual-a-melhor,
// 1ª em impressões; BA: 17 de 77, entre elas lençol que não faz bolinha, 1ª em cliques).
const relacionadosCache = new Map<number, Map<string, PageSpec[]>>();
export function relatedPages(page: PageSpec, max = 4): PageSpec[] {
  if (!relacionadosCache.has(max)) relacionadosCache.set(max, montarRelacionados(max));
  return relacionadosCache.get(max)!.get(page.slug) ?? candidatosRelacionados(page, publicPages()).slice(0, max).map((x) => x.p);
}
function pontuacaoRelacionada(page: PageSpec): (p: PageSpec) => number {
  const kinds = new Set(loadTopics().find((t) => t.slug === page.slug)?.product_kinds ?? []);
  const cat = categoryOf(page);
  return (p: PageSpec) => {
    const k = loadTopics().find((t) => t.slug === p.slug)?.product_kinds ?? [];
    return (categoryOf(p)?.id === cat?.id ? 10 : 0) + k.filter((x) => kinds.has(x)).length;
  };
}
function candidatosRelacionados(page: PageSpec, todas: PageSpec[]): { p: PageSpec; s: number; t: number }[] {
  const score = pontuacaoRelacionada(page);
  return todas.filter((p) => p.slug !== page.slug && p.status !== 'draft').map((p) => ({ p, s: score(p), t: desempate(page.slug, p.slug) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.t - b.t);
}
export function montarRelacionados(max: number, todas: PageSpec[] = publicPages()): Map<string, PageSpec[]> {
  const origem = todas.filter((p) => p.status !== 'draft').sort((a, b) => a.slug.localeCompare(b.slug));
  const cand = new Map(origem.map((p) => [p.slug, candidatosRelacionados(p, todas)]));
  const out = new Map<string, PageSpec[]>();
  const entrada = new Map<string, number>();
  for (const p of origem) {
    const fixos = cand.get(p.slug)!.slice(0, Math.max(0, max - 1)).map((x) => x.p);
    out.set(p.slug, fixos);
    for (const f of fixos) entrada.set(f.slug, (entrada.get(f.slug) ?? 0) + 1);
  }
  if (max > 0) for (const p of origem) {
    const ja = new Set(out.get(p.slug)!.map((x) => x.slug));
    const resto = cand.get(p.slug)!.filter((x) => !ja.has(x.p.slug));
    if (!resto.length) continue;
    resto.sort((a, b) => (entrada.get(a.p.slug) ?? 0) - (entrada.get(b.p.slug) ?? 0) || b.s - a.s || a.t - b.t);
    out.get(p.slug)!.push(resto[0]!.p);
    entrada.set(resto[0]!.p.slug, (entrada.get(resto[0]!.p.slug) ?? 0) + 1);
  }
  return out;
}

// FNV-1a do par (origem, destino): número fixo para cada par, sem relação com a ordem dos arquivos.
export function desempate(de: string, para: string): number {
  let h = 0x811c9dc5;
  for (const c of `${de}>${para}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return h;
}

// Buscas na Amazon da página (data/search-links.json): rótulo para o leitor + link de busca com a nossa tag.
export function searchLinksFor(page: PageSpec): { label: string; url: string }[] {
  return (loadSearchLinks().pages[page.slug]?.links ?? []).map((l) => ({ label: l.label, url: amazonSearchUrl(l.query) }));
}

// Modelos que o texto cita pelo nome e que não têm anúncio aceito no catálogo: busca pelo nome (26/10).
export function citedLinksFor(page: PageSpec): { label: string; url: string }[] {
  return citedSearchLinks(page.slug, loadProducts()).map((l) => ({ label: l.label, url: amazonSearchUrl(l.query) }));
}

// Links internos no texto: primeira ocorrência das âncoras de outras páginas no ar (data/link-anchors.json),
// só da mesma categoria ("densidades de espuma" num travesseiro não leva à página de colchão D28 ou D33).
export function inlineLinks(page: PageSpec): Map<string, { start: number; end: number; href: string }> {
  const anchors = loadAnchors().pages;
  const cat = categoryOf(page)?.id;
  const targets = publicPages().filter((p) => p.status !== 'draft' && anchors[p.slug] && categoryOf(p)?.id === cat).map((p) => ({ slug: p.slug, anchors: anchors[p.slug]!.anchors }));
  return new Map([...placeLinks(page, targets)].map(([ref, l]) => [ref, { start: l.start, end: l.end, href: href(`/${l.slug}/`) }]));
}

// Tema (data/theme.json, mudado pelo chat do painel com aceite): valores validados, padrão quando ausente.
export const THEME: Theme = existsSync(join(ROOT, 'data/theme.json')) ? Theme.parse(JSON.parse(readFileSync(join(ROOT, 'data/theme.json'), 'utf8'))) : DEFAULT_THEME;
