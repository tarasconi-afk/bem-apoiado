// 28/12 (auditoria página a página): FICHA DE OUTRO MODELO. O motor procurava a ficha oficial pela marca e pelo modelo e
// aceitava a primeira do mesmo tipo: um ar-condicionado de 30.000 BTU saiu com a ficha do de 12.000, um martelete de
// 710 W com a de 1.010 W, a serra DWS716 com a da DWS715. O número errado no cartão é erro de compra. Aqui o anúncio e a
// ficha têm de falar do mesmo modelo; havendo conflito, o produto fica no nível "só anúncio", sem especificação.
import { normalizeForMatch } from './text.ts';

export interface FichaLida { url: string; titulo?: string | null; textos: string[] }

const semAcento = (t: string) => normalizeForMatch(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const PREPOSICAO = new Set(['de', 'do', 'da', 'com', 'ate', 'para', 'em', 'por', 'tam', 'cm', 'mm', 'x']);
const plano = (t: string) => semAcento(t).replace(/[^a-z0-9]+/g, ' ').trim();
interface Codigo { base: string; sufixo: string; bruto: string }
// "GBH 2-24 D" → base gbh224, sufixo d. "DWS716" → dws716. "GDS 18V-350" → gds18v350.
function codigos(rotulo: string): Codigo[] {
  const re = /(?<![a-z0-9])([a-z]{1,5}) ?(\d{1,5}(?:v)?(?: \d{1,5}(?!\d| ?(?:v|w|mm|cm|kg|ah|btu|x)\b))?)((?: ?[a-z]{1,3})?)(?![a-z0-9])/g;
  const out: Codigo[] = [];
  for (const m of plano(rotulo).matchAll(re)) {
    const letras = m[1]!, digitos = m[2]!.replace(/ /g, '');
    if (PREPOSICAO.has(letras) || digitos.replace(/\D/g, '').length < (letras.length === 1 ? 4 : 3)) continue;
    const suf = (m[3] ?? '').trim();
    out.push({ base: letras + digitos, sufixo: PREPOSICAO.has(suf) ? '' : suf, bruto: m[0] });
  }
  return out;
}

const numeros = (t: string, unidade: RegExp): number[] => [...semAcento(t).matchAll(new RegExp(`(\\d{1,3}(?:\\.\\d{3})+|\\d+)(?:,\\d+)?\\s*(?:${unidade.source})`, 'g'))].map((m) => Number(m[1]!.replace(/\./g, '')));
const semPar = (a: number[], b: number[], tol = 0.03) => a.length > 0 && b.length > 0 && !a.some((x) => b.some((y) => Math.abs(x - y) <= tol * Math.max(x, y)));
// Altura do colchão: a última medida de "138x188x25cm" ou um "27cm" sozinho.
const alturas = (t: string): number[] => {
  const n = semAcento(t).replace(/,/g, '.');
  return [...n.matchAll(/\d+ ?x ?\d+ ?x ?(\d+(?:\.\d+)?)/g), ...n.matchAll(/(?<![x\d.] ?)\b(\d{1,2}(?:\.\d+)?) ?cm\b(?! ?x)/g)].map((m) => Number(m[1]));
};

// Tecido declarado: malha, percal (ou "200 fios"), piquet, felpudo etc. são produtos diferentes da mesma linha.
const TECIDOS: [string, RegExp][] = [['malha', /\bmalha\b/], ['percal', /\bpercal\b|\b\d{3} fios\b/], ['cetim', /\bcetim\b/], ['microfibra', /\bmicrofibra\b/], ['piquet', /\bpiquet\b/], ['felpudo', /\bfelpudo\b|\batoalhado\b/], ['favo', /\bfavo\b/]];
const tecidos = (t: string) => TECIDOS.filter(([, re]) => re.test(plano(t))).map(([k]) => k);
// Palavra do título da ficha que nomeia outra versão do produto (travesseiro Freeze numa oferta do comum).
const VARIANTE = ['freeze', 'infantil', 'cervical', 'extra alto'];

export function conflitoDeFicha(anuncio: string, rotulo: string, ficha: FichaLida, opts: { colchao?: boolean } = {}): string | null {
  const cabeca = `${ficha.titulo ?? ''} ${decodeURIComponent(ficha.url.replace(/%(?![0-9a-f]{2})/gi, ' '))}`;
  const texto = `${cabeca} ${ficha.textos.join(' ')}`;
  if (/\/kit/i.test(ficha.url) && !/\bkit\b/i.test(anuncio)) return 'a ficha é de um kit e o anúncio é do produto avulso';
  const daFicha = codigos(cabeca.replace(/[/.?=&_-]+/g, ' '));
  const colada = plano(texto).replace(/ /g, '');
  for (const c of codigos(rotulo)) {
    const irmaos = daFicha.filter((f) => f.base === c.base);
    if (irmaos.length) {
      if (c.sufixo && !irmaos.some((f) => !f.sufixo || f.sufixo === c.sufixo || f.sufixo.startsWith(c.sufixo) && c.sufixo.length > 1)) return `o anúncio é ${c.bruto.trim().toUpperCase()} e a ficha é ${irmaos[0]!.bruto.trim().toUpperCase()}`;
    } else if (!colada.includes(c.base)) return `o modelo ${c.bruto.trim().toUpperCase()} não aparece na ficha`;
  }
  for (const [nome, re] of [['W', /w(?:atts)?\b/], ['BTU', /btus?\b/]] as const) {
    const a = numeros(anuncio, re), f = numeros(texto, re);
    if (semPar(a, f)) return `o anúncio diz ${a.join('/')} ${nome} e a ficha ${f.join('/')} ${nome}`;
  }
  const alg = (t: string) => numeros(t, /% (?:de )?algodao/);
  if (semPar(alg(anuncio), alg(texto), 0)) return `o anúncio diz ${alg(anuncio).join('/')}% algodão e a ficha ${alg(texto).join('/')}%`;
  const ta = tecidos(anuncio), tf = tecidos(texto);
  if (ta.length && tf.length && !ta.some((x) => tf.includes(x))) return `o anúncio é de ${ta.join('/')} e a ficha é de ${tf.join('/')}`;
  const outra = VARIANTE.find((v) => ` ${plano(cabeca)} `.includes(` ${v} `) && !` ${plano(anuncio)} `.includes(` ${v} `));
  if (outra) return `a ficha é da versão "${outra}" e o anúncio não`;
  if (opts.colchao && semPar(alturas(anuncio), alturas(texto), 0.02)) return `o anúncio tem ${alturas(anuncio).join('/')} cm de altura e a ficha ${alturas(texto).join('/')} cm`;
  return null;
}

// Tensão que o anúncio declara. Duas versões do mesmo modelo (127 V e 220 V) são compras diferentes.
export function tensaoDoAnuncio(titulo: string): string {
  const t = semAcento(titulo);
  if (/\bbivolt\b/.test(t)) return 'bivolt';
  const v = [...t.matchAll(/\b(110|115|120|127|220|230)\s*v(?:olts?)?\b/g)].map((m) => Number(m[1]));
  const baixa = v.some((x) => x < 200), alta = v.some((x) => x >= 200);
  if (baixa && alta) return 'bivolt';
  return baixa ? `${v.find((x) => x < 200)} V` : alta ? '220 V' : '';
}

// Linha de tensão da ficha que contradiz o anúncio (o resto da ficha vale).
export function linhaDeOutraTensao(linha: string, anuncio: string): boolean {
  const a = tensaoDoAnuncio(anuncio), f = tensaoDoAnuncio(linha);
  if (!a || !f || a === 'bivolt' || f === 'bivolt') return false;
  return (parseInt(a, 10) < 200) !== (parseInt(f, 10) < 200);
}

// Título de anúncio capturado como imagem em markdown ("![texto](url)"): só o texto.
export const semMarkdown = (t: string): string => t.replace(/!?\[([^\]]*)\]\([^)]*\)?/g, '$1').replace(/^!?\[/, '').replace(/\\\*/g, '*').trim();
