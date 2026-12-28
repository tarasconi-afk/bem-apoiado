import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Source } from '@bem-apoiado/core';

const root = mkdtempSync(join(tmpdir(), 'bem-refresh-'));
process.env.BEM_ROOT = root;
process.env.BEM_STATE_DIR = join(root, 'state');
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'bem-apoiado' }));
mkdirSync(join(root, 'data'), { recursive: true });
copyFileSync(join(import.meta.dirname, '../../../data/niche.json'), join(root, 'data/niche.json'));

const { refreshProducts } = await import('../src/stages/refresh.ts');
const { pagesNeedingProducts } = await import('../src/stages/autopilot.ts');
const { SEARCH_INDEX_NOTE } = await import('../src/snapshot.ts');

const NOW = new Date('2026-11-10T12:00:00.000Z');
const QUOTE = 'Colchão Casal Emma Original 25 cm - 138x188 cm, Espuma Viscoelástica 3 Camadas';
// Com preço: anúncio sem nenhum preço é anúncio sem caixa de compra (listing-stock.ts).
const LISTING = (extra = '') => `#### Imagem não disponível\n${QUOTE}\nR$ 1.299,00\nAções disponíveis\nR$ 99,90 · R$ 49,90\n${extra}\n` + 'texto do anúncio '.repeat(20);

let seq = 0;
function source(asin: string, text: string, note?: string): Source {
  const id = `src_${(++seq).toString(16).padStart(12, '0')}`;
  const url = `https://www.amazon.com.br/dp/${asin}`;
  const s = {
    id, url, final_url: url, fetched_at: NOW.toISOString(), http_status: 200, content_type: 'text/plain', sha256: 'a'.repeat(64),
    raw_file: 'raw.txt', text_file: 'text.txt', text_chars: text.length, extractor_version: 2, title: null, publisher: 'Amazon.com.br',
    source_class: 'retailer_listing', ...(note ? { note } : {}),
  } as Source;
  mkdirSync(join(root, 'data/sources', id), { recursive: true });
  writeFileSync(join(root, 'data/sources', id, 'meta.json'), JSON.stringify(s));
  writeFileSync(join(root, 'data/sources', id, 'text.txt'), text);
  writeFileSync(join(root, 'data/sources', id, 'raw.txt'), text);
  return s;
}

function product(asin: string, capturedDaysAgo: number) {
  const s = source(asin, LISTING());
  const claimId = `clm_${asin.toLowerCase().slice(0, 10).padEnd(12, '0')}`;
  mkdirSync(join(root, 'data/claims'), { recursive: true });
  mkdirSync(join(root, 'data/products'), { recursive: true });
  writeFileSync(join(root, 'data/claims', `${claimId}.json`), JSON.stringify({
    id: claimId, source_id: s.id, quote: QUOTE, claim_type: 'availability', statement: 'Anúncio de Emma Original na Amazon.com.br.',
    captured_at: new Date(NOW.getTime() - capturedDaysAgo * 86_400_000).toISOString(), question_ids: [],
  }));
  writeFileSync(join(root, 'data/products', `${asin}.json`), JSON.stringify({
    asin, label: 'Emma Original', brand: 'Emma', kind: 'espuma', evidence: 'listing', spec_claim_ids: [], availability_claim_id: claimId, added_at: '2026-10-20',
  }));
}

const productFile = (asin: string) => join(root, 'data/products', `${asin}.json`);
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

describe('renovação da disponibilidade', () => {
  it('renova quando o trecho continua; retira quando mudou, quando não há oferta, ou quando a prova venceu sem recaptura', async () => {
    product('B000000001', 2); // recente: nem tenta
    product('B000000002', 10); // trecho continua → renova
    product('B000000003', 10); // trecho mudou → retira
    product('B000000004', 10); // sem oferta → retira
    product('B000000005', 10); // captura falha, prova ainda válida → mantém
    product('B000000006', 31); // captura falha, prova vencida → retira
    const calls: string[] = [];
    const capture = async (asin: string) => {
      calls.push(asin);
      if (asin === 'B000000002') return source(asin, LISTING());
      if (asin === 'B000000003') return source(asin, 'Colchão Emma Original outra descrição\n' + 'x '.repeat(200));
      if (asin === 'B000000004') return source(asin, LISTING('Nenhuma oferta em destaque disponível'));
      return 'anúncio não capturado: vazio';
    };
    const r = await refreshProducts('run_teste', { now: NOW }, capture);
    expect(calls).not.toContain('B000000001');
    expect(r.refreshed.map((x) => x.asin)).toEqual(['B000000002']);
    expect(r.retired.map((x) => x.asin).sort()).toEqual(['B000000003', 'B000000004', 'B000000006']);
    expect(r.kept.map((x) => x.asin)).toEqual(['B000000005']);

    const p2 = read(productFile('B000000002'));
    const c2 = read(join(root, 'data/claims', `${p2.availability_claim_id}.json`));
    expect(c2.captured_at).toBe(NOW.toISOString());
    expect(c2.quote).toBe(QUOTE);
    for (const a of ['B000000003', 'B000000004', 'B000000006']) {
      expect(existsSync(productFile(a))).toBe(false);
      expect(read(join(root, 'data/products-retired', `${a}.json`)).reason).toBeTruthy();
    }
    expect(existsSync(productFile('B000000005'))).toBe(true);

    // Mesma semana: o que falhou não é recapturado de novo (o ramo ainda não foi aceito).
    calls.length = 0;
    await refreshProducts('run_teste2', { now: new Date(NOW.getTime() + 86_400_000) }, capture);
    expect(calls).not.toContain('B000000005');
  });
});

describe('escolha do editor perto de vencer', () => {
  const pick = (asin: string, checkedAt: string) => {
    mkdirSync(join(root, 'data/products'), { recursive: true });
    writeFileSync(productFile(asin), JSON.stringify({ asin, label: 'Emma Original 25', brand: 'Emma', kind: 'espuma', evidence: 'editor', spec_claim_ids: [], editor: { checked_at: checkedAt }, added_at: '2026-10-20' }));
  };
  const texto = (l: string, extra = '') => `# ${l}\nR$ 1.299,00\nR$ 99,90 · R$ 49,90\n${extra}\n` + 'texto do anúncio '.repeat(20);
  it('o motor assume a renovação quando o anúncio comprova; senão mantém a escolha e a data do editor', async () => {
    pick('B0000000E1', '2026-10-01'); // comprova → só anúncio
    pick('B0000000E2', '2026-10-01'); // sem estoque → fica como estava
    pick('B0000000E3', '2026-10-01'); // página genérica → fica como estava
    pick('B0000000E4', '2026-11-01'); // conferido há 9 dias: nem lê
    pick('B0000000E5', '2026-10-01'); // outro tipo de produto no anúncio → fica como estava
    const calls: string[] = [];
    const capture = async (asin: string) => {
      calls.push(asin);
      if (asin === 'B0000000E1') return source(asin, texto('Colchão de Espuma Emma Original 25 cm Casal'));
      if (asin === 'B0000000E2') return source(asin, texto('Colchão de Espuma Emma Original 25 cm Casal', 'Nenhuma oferta em destaque disponível'));
      if (asin === 'B0000000E5') return source(asin, texto('Travesseiro Emma Original 25 cm'));
      return source(asin, 'política de devolução '.repeat(20));
    };
    const r = await refreshProducts('run_editor', { now: NOW }, capture, async () => null);
    expect(calls).not.toContain('B0000000E4');
    expect(r.refreshed.map((x) => x.asin)).toEqual(['B0000000E1']);
    expect(read(productFile('B0000000E1'))).toMatchObject({ evidence: 'listing', label: 'Emma Original 25', added_at: '2026-10-20' });
    expect(read(productFile('B0000000E1')).editor).toBeUndefined();
    for (const a of ['B0000000E2', 'B0000000E3', 'B0000000E5']) expect(read(productFile(a))).toMatchObject({ evidence: 'editor', editor: { checked_at: '2026-10-01' } });
    calls.length = 0;
    await refreshProducts('run_editor2', { now: new Date(NOW.getTime() + 86_400_000) }, capture, async () => null);
    expect(calls).not.toContain('B0000000E2');
  });
  it('conferência vencida avisa e não trava; o resto continua travando', async () => {
    const { separarVencidos } = await import('@bem-apoiado/core');
    const v = (code: string) => ({ code, where: 'product:x', detail: '' });
    const r = separarVencidos([v('PRODUCT_EDITOR_STALE'), v('PRODUCT_AVAILABILITY_STALE'), v('PRODUCT_PROMO_LABEL')]);
    expect(r.warnings).toHaveLength(2);
    expect(r.blocking.map((x) => x.code)).toEqual(['PRODUCT_PROMO_LABEL']);
  });
});

describe('renovação com a página do anúncio bloqueada', () => {
  it('leitura falha mas o anúncio está no índice de busca: renova pelo índice em vez de retirar', async () => {
    product('B000000007', 31); // prova vencida, leitura bloqueada
    product('B000000008', 31); // prova vencida, nem leitura nem índice
    const capture = async () => 'anúncio não capturado: extração vazia';
    const fromIndex = async (p: { asin: string }) => (p.asin === 'B000000007' ? source(p.asin, `${QUOTE}\nresumo do anúncio no índice de busca`, SEARCH_INDEX_NOTE) : null);
    const r = await refreshProducts('run_bloqueio', { now: NOW }, capture, fromIndex as never);
    expect(r.refreshed.map((x) => x.asin)).toContain('B000000007');
    expect(r.retired.map((x) => x.asin)).toContain('B000000008');
    expect(existsSync(productFile('B000000007'))).toBe(true);
  });
});

describe('produtos para páginas no ar', () => {
  const page = (slug: string, status: 'draft' | 'approved') => ({ slug, status }) as never;
  const topic = (slug: string, kinds: string[]) => ({ slug, product_kinds: kinds }) as never;
  const prod = (kind: string) => ({ kind }) as never;

  it('só página aprovada com menos de 3 exemplos dos seus tipos, uma tentativa por semana', () => {
    const pages = [page('a', 'approved'), page('b', 'draft'), page('c', 'approved'), page('d', 'approved')];
    const topics = [topic('a', ['espuma']), topic('b', ['espuma']), topic('c', ['travesseiro']), topic('d', [])];
    expect(pagesNeedingProducts(pages, topics, [prod('travesseiro')], {}, NOW)).toEqual(['a', 'c']);
    const three = [prod('travesseiro'), prod('travesseiro'), prod('travesseiro')];
    expect(pagesNeedingProducts(pages, topics, three, {}, NOW)).toEqual(['a']);
    const recent = { a: new Date(NOW.getTime() - 2 * 86_400_000).toISOString() };
    expect(pagesNeedingProducts(pages, topics, three, recent, NOW)).toEqual([]);
    const old = { a: new Date(NOW.getTime() - 8 * 86_400_000).toISOString() };
    expect(pagesNeedingProducts(pages, topics, three, old, NOW)).toEqual(['a']);
  });
});


describe('moldura da Amazon no trecho e página genérica (08/12)', async () => {
  const { tituloDoTrecho, trechoQueCasa, capturaSemAnuncio } = await import('../src/stages/refresh.ts');
  it('o título sem a imagem nem o sufixo identifica o produto; troca de produto não casa', () => {
    const img = '![Colchão Castor D45 Black e White AIR Double Face 27cm Queen 158](https://m.media-amazon.com/images/I/41V.jpg)';
    expect(tituloDoTrecho(img)).toBe('Colchão Castor D45 Black e White AIR Double Face 27cm Queen 158');
    expect(trechoQueCasa(img, 'Colchão Castor D45 Black e White AIR Double Face 27cm Queen 158 | Amazon.com.br\n' + 'x '.repeat(50))).toBe('Colchão Castor D45 Black e White AIR Double Face 27cm Queen 158');
    expect(trechoQueCasa('Colchão Highfoam Solteiro (88x188x28) - Ortobom | Amazon.com.br', 'Colchão Highfoam Solteiro (88x188x28) - Ortobom : Amazon.com.br: Casa')).toBe('Colchão Highfoam Solteiro (88x188x28) - Ortobom');
    expect(trechoQueCasa('Colchão Castor D33 Solteiro | Amazon.com.br', 'Colchão Castor D45 Queen | Amazon.com.br')).toBeNull();
  });
  it('página genérica sem a marca é falha de leitura', () => {
    expect(capturaSemAnuncio('#### Alimentos e Bebidas\nDevolução em até 7 dias', 'Herval')).toBe(true);
    expect(capturaSemAnuncio('Colchão Herval MH 1420 | Amazon.com.br', 'Herval')).toBe(false);
  });
});

describe('título cortado, título reescrito e reativação que não gasta tentativa (08/12, tarde)', async () => {
  const { trechoQueCasa, mesmoModelo, tituloCortado } = await import('../src/stages/refresh.ts');
  it('reticências saem; mesma marca e códigos do rótulo identificam; troca de código fica fora', () => {
    expect(trechoQueCasa('Colchão Castor D45 Black e White AIR Double Face 27cm ...', '# Colchão Castor D45 Black e White AIR Double Face 27cm Queen 158\n')).toBe('Colchão Castor D45 Black e White AIR Double Face 27cm');
    expect(mesmoModelo({ label: 'Castor D45', brand: 'Castor' }, '# Colchão de Molas Castor D45 Queen\n')).toBe('Colchão de Molas Castor D45 Queen');
    expect(mesmoModelo({ label: 'Castor D45', brand: 'Castor' }, '# Colchão Castor D33 Queen\n')).toBeNull();
    expect(mesmoModelo({ label: 'Emma Original', brand: 'Emma' }, '# Colchão Emma Original Casal\n')).toBeNull();
    expect(tituloCortado(QUOTE, 'Colchão Casal Emma Original 25 cm - 138x188 ...\nresumo')).toBe(true);
  });
  it('reativação: leitura falha não gasta a tentativa; a leitura seguinte reativa', async () => {
    const later = new Date('2026-12-09T12:00:00.000Z');
    const a = 'B000000099';
    product(a, 0);
    const p = read(productFile(a));
    mkdirSync(join(root, 'data/products-retired'), { recursive: true });
    writeFileSync(join(root, 'data/products-retired', `${a}.json`), JSON.stringify({ ...p, retired_at: '2026-12-08T01:00:00.000Z', reason: 'trecho do anúncio mudou' }));
    const { unlinkSync, existsSync } = await import('node:fs');
    unlinkSync(productFile(a));
    await refreshProducts('run_r1', { now: later }, async (asin: string) => source(asin, '#### Alimentos e Bebidas\nDevolução em até 7 dias\n' + 'política '.repeat(50)), async () => null);
    expect(existsSync(productFile(a))).toBe(false);
    const cedo = await refreshProducts('run_r2a', { now: new Date(later.getTime() + 3_600_000) }, async (asin: string) => source(asin, LISTING()), async () => null);
    expect(existsSync(productFile(a))).toBe(false);
    expect(cedo.kept.some((k) => k.asin === a)).toBe(false);
    const r = await refreshProducts('run_r2', { now: new Date(later.getTime() + 21 * 3_600_000) }, async (asin: string) => source(asin, LISTING()), async () => null);
    expect(existsSync(productFile(a))).toBe(true);
    expect(r.kept.some((k) => k.asin === a && /reativado/.test(k.reason))).toBe(true);
  });
});

describe('leitura do anúncio por outra URL (10/12)', async () => {
  const { paginaGenerica, urlsDoAnuncio } = await import('../src/stages/products.ts');
  it('página genérica é reconhecida; há URLs alternativas do mesmo ASIN', () => {
    expect(paginaGenerica('#### Alimentos e Bebidas\n\n##### Devolução em até 7 dias\n' + 'x'.repeat(1300))).toBe(true);
    expect(paginaGenerica('# Colchão Emma\n' + 'x'.repeat(40000))).toBe(false);
    expect(urlsDoAnuncio('B0X')[1]).toBe('https://www.amazon.com.br/gp/product/B0X');
  });
});

describe('ciclo de manutenção, ajuste pelo GSC e produtos por tráfego (10/12)', async () => {
  const { cicloSoManutencao, escolherAjusteGsc, pedidoAjusteGsc, pagesNeedingProducts: pnp } = await import('../src/stages/autopilot.ts');
  it('só o ciclo das 22h é de manutenção; manual nunca', () => {
    expect(cicloSoManutencao(new Date('2026-12-11T01:05:00Z'), undefined, '')).toBe(true);
    expect(cicloSoManutencao(new Date('2026-12-10T13:14:00Z'), undefined, '')).toBe(false);
    expect(cicloSoManutencao(new Date('2026-12-11T01:05:00Z'), undefined, '1')).toBe(false);
  });
  it('escolhe a página com mais impressões fora do topo e pede resposta às buscas sem mudar título', () => {
    const st = (impressions: number, position: number, qs: [string, number][]) => ({ impressions, position, queries: qs.map(([query, i]) => ({ query, impressions: i, position })) });
    const stats = new Map([['misto', st(300, 7, [['o que é colchão misto', 66], ['colchão misto o que é', 34]])], ['lencol', st(290, 2, [['a', 9], ['b', 5]])]]);
    const alvo = escolherAjusteGsc([{ slug: 'misto', status: 'approved' }, { slug: 'lencol', status: 'approved' }] as never, stats, {}, new Date('2026-12-10T12:00:00Z'));
    expect(alvo?.slug).toBe('misto');
    expect(pedidoAjusteGsc(alvo!.buscas)).toMatch(/"o que é colchão misto" \(66\).*Não mude o título/);
  });
  it('produtos: página com mais impressões primeiro', () => {
    const pages = [{ slug: 'a', status: 'approved' }, { slug: 'b', status: 'approved' }] as never;
    const topics = [{ slug: 'a', product_kinds: ['x'] }, { slug: 'b', product_kinds: ['y'] }] as never;
    expect(pnp(pages, topics, [], {}, new Date(), new Map([['b', 100], ['a', 5]]))).toEqual(['b', 'a']);
  });
});
