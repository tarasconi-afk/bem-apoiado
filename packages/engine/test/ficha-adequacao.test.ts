import { describe, expect, it } from 'vitest';
import { Adequacao, conflitoDeFicha, linhaDeOutraTensao, motivoInadequado, semMarkdown, tensaoDoAnuncio, tiposParaProduto } from '@bem-apoiado/core';

const f = (url: string, titulo: string, ...textos: string[]) => ({ url, titulo, textos });

describe('ficha de outro modelo (auditoria de 28/12)', () => {
  it.each([
    ['Ar Condicionado Split Philco 30.000 BTU/h PAC30FC 220V', 'PHILCO PAC30FC', f('https://sac.philco.com.br/catalogophilco_arcon.pdf', '', 'Capacidade de refrigeração 12000 BTU/h')],
    ['Ar Condicionado Midea AI AirVolution 18.000 Btus', 'Midea AI AirVolution Inverter', f('https://www.midea.com.br/ar-condicionado-split-12000-btus/p', 'Midea AI AirVolution 12.000 BTUs', 'Capacidade12.000 BTU')],
    ['MAKITA MARTELETE ROTATIVO 22MM 710W 127V M8700B', 'Makita M8700B', f('https://www.makita.com.br/catalogoF2.asp?codParam2=170', '- Makita', 'Potência: 1.010W')],
    ['DEWALT Serra de esquadria (DWS716)', 'DEWALT DWS716', f('https://www.dewalt.com.br/pt-br/produto/dws715-b2/serra', 'Serra de meia Esquadria 12"', 'Potência: 1.600W')],
    ['Bosch Martelete Gbh 2-24 D 820W 220V', 'Bosch GBH 2-24 D', f('https://www.bosch-professional.com/ao/pt/products/gbh-2-24-dre-06112721K0', 'PRO GBH 2-24 DRE Martelo', 'Energia de impacto 2,7 J')],
    ['Bosch Esmerilhadeira GWS 12-125 S 1200W', 'Bosch GWS 12-125 S', f('https://x.com/gws-12-125-p-06013A6220', 'PRO GWS 12-125 P Angle Grinder', '1200 W')],
    ['Colchão Physical Resist Viúva(128x188x12)', 'Ortobom Physical Resist', f('https://www.ortobom.com.br/KitP/61539', '', 'espuma 26 kg/m³')],
    ['Lençol Solteiro Malha Algodão', 'Altenburg Lençol Malha', f('https://a.com/lencol-lux-200-fios/p', 'Lençol Lux 200 Fios', '100% algodão')],
    ['Travesseiro Nasa Cervical, 85% Algodão, 15% Poliéster', 'Duoflex Nasa Cervical', f('https://d.com/nasa-x-cervical/', 'NASA X CERVICAL', 'Capa Malha 100% algodão')],
    ['Travesseiro Nasa-X Alto Duoflex', 'Duoflex Nasa-X Alto', f('https://d.com/nasa-freeze-alto/', 'NASA FREEZE ALTO', 'Espuma viscoelástica')],
  ])('recusa: %s', (anuncio, rotulo, ficha) => expect(conflitoDeFicha(anuncio, rotulo, ficha)).toBeTruthy());

  it('altura do colchão só conta em colchão', () => {
    const ficha = f('https://c.com/red-white-d45-138x188x23cm', 'Colchão Red & White D45 138x188x23cm', '23cm de espessura');
    expect(conflitoDeFicha('Colchão Castor D45 Black e White 27cm Queen 158', 'Castor D45 Black e White', ficha, { colchao: true })).toMatch(/27 cm/);
    expect(conflitoDeFicha('Toalha 27cm', 'X', ficha)).toBeNull();
  });

  it.each([
    ['Serra Mármore Bosch GDC 150 TITAN 1500W 220V', 'Bosch GDC 150 TITAN', f('https://b.com/gdc-150-06015486A1', 'PRO GDC 150 Serra mármore', 'Potência nominal absorvida 1500 W')],
    ['Chave GDS 18V-350 350Nm Sem Bateria Bosch', 'Bosch GDS 18V-350', f('https://b.com/gds-18v-350-06019M5021', 'PRO GDS 18V-350', '350 Nm')],
    ['Furadeira Gsb 550 Re 550W 127V Com 3 Brocas', 'Bosch GSB 550 RE', f('https://b.com/gsb-550-06011B60G0', 'PRO GSB 550 Taladro', '550 W')],
    ['ELG Suporte para Notebook 10 a 17,3 Polegadas NTB8520B', 'ELG NTB8520B', f('https://elg.com.br/suporte-ntb8520b/', 'Suporte Portátil', '21,4x22 cm')],
    ['Colchão Vitagel Max 138x188x25cm', 'Castor Vitagel Max', f('https://c.com/vitagel-queen-158x198x25cm', 'Vitagel Queen 158x198x25cm', 'molas Pocket')],
    ['Jogo de cama Lux 200 fios Casal', 'Altenburg Algodão Lux 200 fios', f('https://a.com/lux-200-fios--branco/p', 'Lux 200 Fios Branco', 'Percal 200 Fios 100% algodão')],
  ])('aceita a ficha do mesmo modelo: %s', (anuncio, rotulo, ficha) => expect(conflitoDeFicha(anuncio, rotulo, ficha, { colchao: true })).toBeNull());

  it('tensão do anúncio e linha de outra tensão', () => {
    expect(tensaoDoAnuncio('Bosch Gbh 2-24D 820W 127V')).toBe('127 V');
    expect(tensaoDoAnuncio('Esmerilhadeira 220v')).toBe('220 V');
    expect(tensaoDoAnuncio('Carregador 110V/220V')).toBe('bivolt');
    expect(tensaoDoAnuncio('Parafusadeira 18V')).toBe('');
    expect(linhaDeOutraTensao('Tensão, elétrica 220 V', 'GBH 127V')).toBe(true);
    expect(linhaDeOutraTensao('Tensão 110 V', 'Furadeira 127V')).toBe(false);
    expect(linhaDeOutraTensao('Potência 820 W', 'GBH 127V')).toBe(false);
  });

  it('título capturado como imagem vira texto', () => expect(semMarkdown('![Serra HS7010 127V](https://m.media-amazon.com/x.jpg)')).toBe('Serra HS7010 127V'));
});

describe('produto certo na página certa (data/adequacao.json)', () => {
  const a = Adequacao.parse({
    so_em: [{ termo: 'drywall', paginas: ['drywall'] }],
    paginas: { corpo: { exige: ['corpo'] }, broca: { tipos: ['broca'], fora: ['B000000001'], nota: '25 mm' }, portatil: { exige: ['12.000', 'portátil'], nunca: ['janela'] } },
  });
  it('sem entrada, vale a regra antiga', () => {
    expect(motivoInadequado(a, 'outra', { asin: 'B1', texto: 'Travesseiro' })).toBeNull();
    expect(tiposParaProduto(a, 'outra', ['x'])).toEqual(['x']);
  });
  it('exige, nunca, fora, tipos e termo especializado', () => {
    expect(motivoInadequado(a, 'corpo', { asin: 'B1', texto: 'Travesseiro Nasa' })).toMatch(/corpo/);
    expect(motivoInadequado(a, 'corpo', { asin: 'B1', texto: 'Travesseiro de Corpo 1,40m' })).toBeNull();
    expect(motivoInadequado(a, 'broca', { asin: 'B000000001', texto: 'Broca' })).toBe('25 mm');
    expect(tiposParaProduto(a, 'broca', ['broca', 'martelete'])).toEqual(['broca']);
    expect(motivoInadequado(a, 'portatil', { asin: 'B1', texto: 'Ar 12.000 BTUs de janela' })).toMatch(/janela/);
    expect(motivoInadequado(a, 'mandril', { asin: 'B1', texto: 'Parafusadeira Drywall GTB 650' })).toMatch(/drywall/);
    expect(motivoInadequado(a, 'drywall', { asin: 'B1', texto: 'Parafusadeira Drywall GTB 650' })).toBeNull();
  });
});
