import { describe, it, expect } from "vitest";
import {
  gruposPorData,
  gruposPorSaldo,
  provarLeitura,
  provaFechada,
  leituraAceita,
  motivoRecusa,
  recusaAssinaturaAmbigua,
  recusaCadeiaDivergente,
  recusaSomaTotalDivergente,
  CODIGOS_RECUSA,
  EntradaProva,
  ItemPorData,
  LinhaComSaldo,
} from "../src/adapters/parsers/statementProof";
import { PlainDate } from "../src/domain/dateptbr";

/**
 * Modulo comum da prova (ENT-04). Os extratos aqui sao sinteticos: tres dias,
 * com "Saldo do dia" (por data) ou saldo por linha (por grupo, Stone).
 */

const d = (day: number, month = 8, year = 2026): PlainDate => ({ year, month, day });
const lanc = (day: number, valorCentavos: number): ItemPorData => ({
  tipo: "lancamento",
  data: d(day),
  valorCentavos,
});
const saldo = (day: number, saldoCentavos: number): ItemPorData => ({
  tipo: "saldo",
  data: d(day),
  saldoCentavos,
});

// saldo anterior 100,00; dia 01: +50,00 -20,00 = 130,00; dia 02: -30,00 = 100,00;
// dia 03: +10,00 +5,00 = 115,00
const crescente: ItemPorData[] = [
  lanc(1, 5000),
  lanc(1, -2000),
  saldo(1, 13000),
  lanc(2, -3000),
  saldo(2, 10000),
  lanc(3, 1000),
  lanc(3, 500),
  saldo(3, 11500),
];

/** Mesma sequencia no layout decrescente (iFood, Itau): o saldo abre o dia. */
const decrescente: ItemPorData[] = [
  saldo(3, 11500),
  lanc(3, 500),
  lanc(3, 1000),
  saldo(2, 10000),
  lanc(2, -3000),
  saldo(1, 13000),
  lanc(1, -2000),
  lanc(1, 5000),
];

const entrada = (itens: ItemPorData[], extra: Partial<EntradaProva> = {}): EntradaProva => ({
  grupos: gruposPorData(itens),
  linhasNaoLidas: [],
  ...extra,
});

const ids = (e: EntradaProva) => provarLeitura(e).recusas.map((r) => r.id);

describe("aceite (ENT-04)", () => {
  it("fecha com saldo inicial declarado: todos os elos conferidos", () => {
    const r = provarLeitura(
      entrada(crescente, { saldoInicialDeclarado: 10000, saldoFinalDeclarado: 11500 }),
    );
    expect(r.recusas).toEqual([]);
    expect(leituraAceita(r)).toBe(true);
    expect(r.ordem).toBe("crescente");
    expect(r.quantidadeLancamentos).toBe(5);
    expect(r.prova).toMatchObject({
      elosConferidos: 3,
      divergencias: 0,
      linhasNaoLidas: 0,
      foraDoPeriodo: 0,
      saldoInicialCalculado: 10000,
      saldoFinalCalculado: 11500,
      somaLancamentos: 1500,
      declaradoConfere: true,
      primeiroEloSemSaldoAnterior: false,
      status: "fechada",
    });
  });

  it("sem saldo inicial declarado (PagBank, Stone): aceita o primeiro elo sem prova de valor e marca", () => {
    const r = provarLeitura(entrada(crescente));
    expect(leituraAceita(r)).toBe(true);
    expect(r.prova.elosConferidos).toBe(2);
    expect(r.prova.primeiroEloSemSaldoAnterior).toBe(true);
    expect(r.prova.saldoInicialCalculado).toBe(10000);
    expect(r.prova.declaradoConfere).toBe(true);
  });

  it("exige as seis condicoes juntas", () => {
    const base = provarLeitura(entrada(crescente)).prova;
    expect(provaFechada(base)).toBe(true);
    expect(provaFechada({ ...base, elosConferidos: 0 })).toBe(false);
    expect(provaFechada({ ...base, divergencias: 1 })).toBe(false);
    expect(provaFechada({ ...base, linhasNaoLidas: 1 })).toBe(false);
    expect(provaFechada({ ...base, foraDoPeriodo: 1 })).toBe(false);
    expect(provaFechada({ ...base, declaradoConfere: false })).toBe(false);
    expect(provaFechada({ ...base, somaLancamentos: base.somaLancamentos + 1 })).toBe(false);
  });

  it("dia sem saldo junta o movimento no proximo saldo", () => {
    const itens = [saldo(1, 10000), lanc(2, 700), lanc(3, -200), saldo(3, 10500)];
    const r = provarLeitura(entrada(itens));
    expect(leituraAceita(r)).toBe(true);
    expect(r.prova.elosConferidos).toBe(1);
  });

  it("e deterministica: duas execucoes dao a mesma prova (RNF-04)", () => {
    expect(provarLeitura(entrada(crescente))).toEqual(provarLeitura(entrada(crescente)));
  });
});

describe("ordem pelo saldo (RN-09)", () => {
  it("a mesma sequencia em ordem crescente e decrescente da a mesma prova", () => {
    const extra = { saldoInicialDeclarado: 10000, saldoFinalDeclarado: 11500 };
    const a = provarLeitura(entrada(crescente, extra));
    const b = provarLeitura(entrada(decrescente, extra));
    expect(a.ordem).toBe("crescente");
    expect(b.ordem).toBe("decrescente");
    expect(b.prova).toEqual(a.prova);
    expect(b.prova.status).toBe("fechada");
  });

  it("sem saldo inicial, as duas ordens tambem dao a mesma prova", () => {
    const a = provarLeitura(entrada(crescente));
    const b = provarLeitura(entrada(decrescente));
    expect(b.prova).toEqual(a.prova);
  });

  it("com uma divergencia, as duas ordens dao a mesma prova recusada", () => {
    const semUma = crescente.filter((_, i) => i !== 3); // tira o -30,00 do dia 02
    const semUmaDecr = decrescente.filter((_, i) => i !== 4);
    const a = provarLeitura(entrada(semUma));
    const b = provarLeitura(entrada(semUmaDecr));
    expect(a.prova.status).toBe("aberta");
    expect(b.prova).toEqual(a.prova);
    expect(a.ordem).toBe("crescente");
    expect(b.ordem).toBe("decrescente");
  });

  it("ordem pelo saldo, nao pelas datas: grupos Stone de mesma data", () => {
    // tudo no mesmo dia: so o saldo diz a ordem
    const linhas: LinhaComSaldo[] = [
      { data: d(5), valorCentavos: 1000, saldoCentavos: 6000 },
      { data: d(5), valorCentavos: -300, saldoCentavos: 5700 },
      { data: d(5), valorCentavos: 2000, saldoCentavos: 7700 },
    ];
    const a = provarLeitura({ grupos: gruposPorSaldo(linhas), linhasNaoLidas: [] });
    const b = provarLeitura({ grupos: gruposPorSaldo([...linhas].reverse()), linhasNaoLidas: [] });
    expect(a.ordem).toBe("crescente");
    expect(b.ordem).toBe("decrescente");
    expect(b.prova).toEqual(a.prova);
    expect(leituraAceita(a)).toBe(true);
  });
});

describe("grupos por saldo (Stone)", () => {
  it("tarifa com a venda: mesma data e mesmo saldo formam um grupo", () => {
    // decrescente, como no extrato: saldo final 80,00
    const linhas: LinhaComSaldo[] = [
      { data: d(3), valorCentavos: 2000, saldoCentavos: 8000 },
      { data: d(3), valorCentavos: -100, saldoCentavos: 8000 }, // tarifa da venda acima
      { data: d(2), valorCentavos: -1500, saldoCentavos: 6100 },
      { data: d(1), valorCentavos: 7600, saldoCentavos: 7600 },
    ];
    const grupos = gruposPorSaldo(linhas);
    expect(grupos).toHaveLength(3);
    expect(grupos[0].lancamentos).toHaveLength(2);
    const r = provarLeitura({ grupos, linhasNaoLidas: [] });
    expect(r.ordem).toBe("decrescente");
    expect(leituraAceita(r)).toBe(true);
    expect(r.prova.elosConferidos).toBe(2);
    expect(r.prova.saldoInicialCalculado).toBe(0);
    expect(r.prova.saldoFinalCalculado).toBe(8000);
    expect(r.prova.somaLancamentos).toBe(8000);
    expect(r.prova.primeiroEloSemSaldoAnterior).toBe(true);
  });
});

describe("cada condicao de recusa devolve o seu codigo", () => {
  it("ERR-16: elo divergente (linha removida)", () => {
    const semUma = crescente.filter((_, i) => i !== 3);
    const r = provarLeitura(entrada(semUma));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-16"]);
    expect(r.prova.divergencias).toBe(1);
    expect(motivoRecusa(r)?.codigo).toBe("LEITURA_CADEIA_DIVERGENTE");
    expect(motivoRecusa(r)?.mensagem).toContain("02/08/2026");
    expect(motivoRecusa(r)?.mensagem).toBe(
      `A leitura direta não fechou o saldo em 1 elo(s), ex.: ${r.prova.detalhes[0].replace(/\.$/, "")}. ` +
        "A IA leu o arquivo.",
    );
  });

  it("ERR-16: a mensagem conta elos e segue o modelo do contrato", () => {
    expect(recusaCadeiaDivergente(2, "02/08/2026: saldo R$ 1,00 não confere com R$ 2,00.")).toEqual({
      id: "ERR-16",
      codigo: "LEITURA_CADEIA_DIVERGENTE",
      mensagem:
        "A leitura direta não fechou o saldo em 2 elo(s), ex.: 02/08/2026: saldo R$ 1,00 não " +
        "confere com R$ 2,00. A IA leu o arquivo.",
    });
  });

  it("ERR-16: soma total diferente usa a mensagem propria do contrato (M-07)", () => {
    expect(recusaSomaTotalDivergente(1000, 1200)).toEqual({
      id: "ERR-16",
      codigo: "LEITURA_CADEIA_DIVERGENTE",
      mensagem:
        "A soma dos lançamentos (R$ 10,00) não fecha com o saldo final − inicial (R$ 12,00). " +
        "A IA leu o arquivo.",
    });
    expect(recusaSomaTotalDivergente(-123456, 0).mensagem).not.toContain("elo(s)");
    expect(recusaSomaTotalDivergente(-123456, 0).mensagem).toContain("(-R$ 1.234,56)");
  });

  it("ERR-16: linha duplicada", () => {
    const dup = [...crescente.slice(0, 4), lanc(2, -3000), ...crescente.slice(4)];
    expect(ids(entrada(dup))).toEqual(["ERR-16"]);
  });

  it("ERR-16: lancamento depois do ultimo saldo, sem conferencia", () => {
    const r = provarLeitura(entrada([...crescente, lanc(4, 900)]));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-16"]);
    expect(r.prova.somaLancamentos).not.toBe(
      r.prova.saldoFinalCalculado - r.prova.saldoInicialCalculado,
    );
  });

  it("ERR-16: dois saldos diferentes na mesma data", () => {
    const r = provarLeitura(entrada([...crescente, saldo(3, 11600)]));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-16"]);
    expect(r.prova.detalhes[0]).toContain("dois saldos");
  });

  it("ERR-17: linha nao lida", () => {
    const r = provarLeitura(
      entrada(crescente, { linhasNaoLidas: [{ pagina: 0, texto: "TEXTO ESTRANHO 12,34" }] }),
    );
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-17"]);
    expect(r.prova.linhasNaoLidas).toBe(1);
    expect(r.recusas[0].mensagem).toContain('"TEXTO ESTRANHO 12,34"');
  });

  it("ERR-18: lancamento fora do periodo", () => {
    const r = provarLeitura(entrada(crescente, { periodoInicio: d(2), periodoFim: d(31) }));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-18"]);
    expect(r.prova.foraDoPeriodo).toBe(2);
  });

  it("ERR-19: saldo final declarado trocado", () => {
    const r = provarLeitura(
      entrada(crescente, { saldoInicialDeclarado: 10000, saldoFinalDeclarado: 11600 }),
    );
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-19"]);
    expect(r.prova.declaradoConfere).toBe(false);
    expect(r.recusas[0].mensagem).toContain("saldo final calculado (R$ 115,00)");
  });

  it("ERR-19: saldo inicial declarado diferente do calculado", () => {
    // sem saldo final declarado e com o inicial errado: o primeiro elo diverge
    // (ERR-16) e o inicial calculado nao bate (ERR-19)
    expect(ids(entrada(crescente, { saldoInicialDeclarado: 9000 }))).toEqual([
      "ERR-16",
      "ERR-19",
    ]);
  });

  it("ERR-20: nenhum elo conferido", () => {
    const r = provarLeitura(entrada([lanc(1, 5000), saldo(1, 5000)]));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-20"]);
    expect(r.prova.elosConferidos).toBe(0);
  });

  it("ERR-21: nenhum lancamento", () => {
    const r = provarLeitura(entrada([saldo(1, 100), saldo(2, 100)]));
    expect(r.recusas.map((x) => x.id)).toEqual(["ERR-21"]);
    expect(r.prova.status).toBe("aberta");
  });

  it("ERR-22: o saldo nao define a ordem", () => {
    // mesma data, saldos que fecham igual mal nos dois sentidos
    const linhas: LinhaComSaldo[] = [
      { data: d(5), valorCentavos: 100, saldoCentavos: 1000 },
      { data: d(5), valorCentavos: 100, saldoCentavos: 2000 },
      { data: d(5), valorCentavos: 100, saldoCentavos: 1500 },
    ];
    const r = provarLeitura({ grupos: gruposPorSaldo(linhas), linhasNaoLidas: [] });
    expect(r.ordem).toBeNull();
    expect(r.recusas.map((x) => x.id)).toContain("ERR-22");
    expect(r.prova.status).toBe("aberta");
  });

  it("ERR-23: assinatura ambigua (frase para o roteador)", () => {
    const r = recusaAssinaturaAmbigua(["PagBank", "Stone"]);
    expect(r).toEqual({
      id: "ERR-23",
      codigo: "LEITURA_ASSINATURA_AMBIGUA",
      mensagem: "O extrato parece de mais de um banco (PagBank, Stone). A IA leu o arquivo.",
    });
  });

  it("os codigos sao os do catalogo 05-erros.md", () => {
    expect(CODIGOS_RECUSA).toEqual({
      "ERR-16": "LEITURA_CADEIA_DIVERGENTE",
      "ERR-17": "LEITURA_LINHA_NAO_LIDA",
      "ERR-18": "LEITURA_FORA_DO_PERIODO",
      "ERR-19": "LEITURA_SALDO_DECLARADO_DIVERGENTE",
      "ERR-20": "LEITURA_SEM_SALDO_PARA_CONFERIR",
      "ERR-21": "LEITURA_SEM_LANCAMENTO",
      "ERR-22": "LEITURA_ORDEM_INDEFINIDA",
      "ERR-23": "LEITURA_ASSINATURA_AMBIGUA",
    });
  });
});
