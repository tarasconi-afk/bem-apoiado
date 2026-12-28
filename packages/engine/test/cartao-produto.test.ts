import { describe, expect, it } from 'vitest';
import { separarColado, specsDoCartao, textoDoAnuncio } from '@bem-apoiado/core';

const s = (...t: string[]) => t.map((statement) => ({ statement }));
const txt = (l: { statement: string }[]) => l.map((x) => x.statement);

describe('cartão de produto: só o dado que ajuda a decidir', () => {
  it('dado antes de elogio, e elogio sem número sai quando há dado', () => {
    expect(txt(specsDoCartao(s('se destaca pela suavidade incomparável, alta durabilidade, elegância', 'Percal 200 Fios, 100% algodão', '1 Lençol com Elástico')))).toEqual(['Percal 200 Fios, 100% algodão', '1 Lençol com Elástico']);
  });
  it('linha contida em outra mais completa não se repete', () => {
    expect(txt(specsDoCartao(s('100% Algodão', 'gramatura de 450g/m²', 'tecido felpudo 100% algodão e gramatura de 450g/m²', 'Resistente à lavagem industrial e ao cloro')))).toEqual(['Tecido felpudo 100% algodão e gramatura de 450g/m²', 'Resistente à lavagem industrial e ao cloro']);
    expect(txt(specsDoCartao(s('100% algodão', '100% Algodão')))).toEqual(['100% algodão']);
  });
  it('no máximo três linhas; material sem número continua valendo', () => {
    expect(specsDoCartao(s('A 1', 'B 2', 'C 3', 'D 4'))).toHaveLength(3);
    expect(txt(specsDoCartao(s('Espuma viscoelástica NASA', 'Capa Malha 100% algodão')))).toEqual(['Capa Malha 100% algodão', 'Espuma viscoelástica NASA']);
  });
  it('só elogio: mostra o que a ficha tem, em vez de cartão vazio', () => {
    expect(txt(specsDoCartao(s('maciez com sustentação, maior ventilação e frescor')))).toEqual(['Maciez com sustentação, maior ventilação e frescor']);
  });
  it('tabela colada ganha o espaço, e código de modelo ou unidade não muda', () => {
    expect(separarColado('Capacidade12.000 BTU')).toBe('Capacidade 12.000 BTU');
    expect(separarColado('Classificação EnergéticaA')).toBe('Classificação Energética A');
    expect(separarColado('Vazão de ar (m³/h)826')).toBe('Vazão de ar (m³/h) 826');
    expect(separarColado('Consumo de Energia kWh/ano415,2')).toBe('Consumo de Energia kWh/ano 415,2');
    for (const t of ['espuma de densidade D45', 'Tecido 195g/m²', 'PHILCO PAC30FC', 'Gás ecológico R-410a', 'Larg. x Alt. 415x715x350', 'Malha Aria 3D']) expect(separarColado(t)).toBe(t);
  });
});

describe('título do anúncio no cartão', () => {
  it('sai o sufixo da loja', () => {
    expect(textoDoAnuncio('Suporte Regulável para Notebook Multilaser Preto - AC377 | Amazon.com.br')).toBe('Suporte Regulável para Notebook Multilaser Preto - AC377');
  });
  it('título longo termina em palavra inteira', () => {
    const t = textoDoAnuncio('LGYKUMEG Cobertor de vison coreano 140 cm × 199 cm, sedoso macio e quente - Cobertor Raschel reversível de 2 camadas, 2 kg, bege e marrom');
    expect(t.length).toBeLessThanOrEqual(111);
    expect(t).toMatch(/[a-zà-ú0-9]…$/iu);
  });
});
