// 28/12 (auditoria página a página): o que o cartão de produto mostra. O cartão listava até 5 trechos da ficha, com
// elogio de marca ("suavidade incomparável") antes do dado e o mesmo dado repetido. Aqui só se escolhe e se limpa a
// apresentação: o trecho literal completo continua no registro e na ficha ligada no cartão.
import { normalizeForMatch } from './text.ts';

export const SPECS_POR_CARTAO = 3;
// Palavras de elogio: sem número e sem material/medida, a linha não ajuda a decidir.
const ELOGIO = /\b(incompar|excepcion|excelent|sofisticad|delicad|elegan|aconcheg|maciez|macia|macio|suave|suavidade|aveludad|refrescante|alta performance|modern)/;

// Tabela da ficha chega colada ("Capacidade12.000 BTU", "Classificação EnergéticaA"): só devolve o espaço.
export const separarColado = (t: string): string => t
  .replace(/([a-zà-ú)])(\d)/gu, (m, a: string, b: string, i: number, s: string) => (/[a-zà-ú]{3}$|\)$/iu.test(s.slice(0, i + 1)) ? `${a} ${b}` : m))
  .replace(/([a-zà-ú]{3})([A-Z])(?=$|\s|-)/gu, '$1 $2');

export function specsDoCartao<T extends { statement: string }>(specs: T[], max = SPECS_POR_CARTAO): T[] {
  const norm = (s: T) => normalizeForMatch(s.statement);
  // Linha contida em outra mais completa sai ("100% algodão" quando há "tecido felpudo 100% algodão e gramatura de 450g/m²").
  const unicos = specs.filter((s, i) => !specs.some((o, j) => j !== i && norm(o).includes(norm(s)) && (norm(o) !== norm(s) || j < i)));
  const temDado = (s: T) => /\d/.test(s.statement);
  const uteis = unicos.filter((s) => temDado(s) || !ELOGIO.test(norm(s)));
  const base = uteis.length ? uteis : unicos;
  return [...base.filter(temDado), ...base.filter((s) => !temDado(s))].slice(0, max)
    .map((s) => { const t = separarColado(s.statement); return { ...s, statement: t.charAt(0).toUpperCase() + t.slice(1) }; });
}

// Título do anúncio como o leitor precisa: sem o sufixo da loja e sem passar de duas linhas no celular.
export function textoDoAnuncio(titulo: string, max = 110): string {
  const t = titulo.replace(/\s*\|\s*Amazon\.com\.br\s*$/i, '').trim();
  if (t.length <= max) return t;
  const corte = t.slice(0, max + 1);
  return `${corte.slice(0, Math.max(corte.lastIndexOf(' '), 1)).replace(/[\s,;|:(-]+$/, '')}…`;
}
