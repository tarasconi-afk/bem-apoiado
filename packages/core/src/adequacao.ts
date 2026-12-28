// 28/12 (auditoria página a página): PRODUTO CERTO NA PÁGINA CERTA. O casamento era só pelo TIPO da pauta, e a página de
// travesseiro de corpo mostrava seis travesseiros comuns, a de broca mostrava martelete, a de bateria mostrava uma
// parafusadeira com fio. Este módulo aplica a curadoria de data/adequacao.json: o que serve, o que não serve e o que
// procurar em cada página. Sem produto adequado, a página fica só com as buscas filtradas, que é melhor que o errado.
// Reversível: apagar o arquivo (ou a entrada da página) devolve a regra antiga, só por tipo.
import { z } from 'zod';
import { semMarkdown } from './ficha.ts';
import type { EvidenceIndex } from './integrity.ts';
import type { Product } from './schemas.ts';
import { normalizeForMatch } from './text.ts';

const PaginaAdequada = z.object({
  tipos: z.array(z.string()).optional(), // troca os tipos da pauta para fins de produto (ex.: só "broca")
  fora: z.array(z.string()).default([]), // ASINs que não servem a esta página
  exige: z.array(z.string()).default([]), // o nome ou o anúncio tem de trazer ao menos um destes termos
  nunca: z.array(z.string()).default([]), // nenhum destes termos
  buscar: z.array(z.object({ tipo: z.string(), q: z.string().min(4) })).default([]), // consultas que a busca de produtos faz primeiro
  nota: z.string().optional(),
});
export const Adequacao = z.object({
  _leia: z.string().optional(),
  // Produto especializado: o termo no nome ou no anúncio só serve nestas páginas (ex.: "drywall").
  so_em: z.array(z.object({ termo: z.string().min(3), paginas: z.array(z.string()) })).default([]),
  paginas: z.record(z.string(), PaginaAdequada).default({}),
});
export type Adequacao = z.infer<typeof Adequacao>;
export const ADEQUACAO_VAZIA: Adequacao = { so_em: [], paginas: {} };

const plano = (t: string) => ` ${normalizeForMatch(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9,.]+/g, ' ').trim()} `;
// Termo no começo de palavra: "cetim" não casa em "acetim", "fibra" casa em "fibras".
const tem = (texto: string, termo: string) => plano(texto).includes(` ${plano(termo).trim()}`);

export function tiposParaProduto(a: Adequacao, slug: string, daPauta: string[]): string[] {
  return a.paginas[slug]?.tipos ?? daPauta;
}

// Por que o produto não serve à página; null quando serve. `texto` = nome do produto + título do anúncio.
export function motivoInadequado(a: Adequacao, slug: string, p: { asin: string; texto: string }): string | null {
  for (const r of a.so_em) if (tem(p.texto, r.termo) && !r.paginas.includes(slug)) return `"${r.termo}" só serve em ${r.paginas.join(', ')}`;
  const r = a.paginas[slug];
  if (!r) return null;
  if (r.fora.includes(p.asin)) return r.nota ?? 'produto fora desta página pela curadoria';
  const ruim = r.nunca.find((t) => tem(p.texto, t));
  if (ruim) return `a página não serve a "${ruim}"`;
  if (r.exige.length && !r.exige.some((t) => tem(p.texto, t))) return `a página pede ${r.exige.join(' ou ')}`;
  return null;
}

// Nome do produto + título do anúncio: o texto em que a curadoria da página procura os termos.
export const textoDoProduto = (p: Product, idx: EvidenceIndex): string => `${p.label} ${semMarkdown(idx.claims.get(p.availability_claim_id ?? '')?.quote ?? '')}`;
