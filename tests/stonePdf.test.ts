import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  STONE_PARSER_ID,
  STONE_PDF_PARSER,
  isStoneStatement,
  isTrustworthy,
  parseStonePages,
  readHeader,
  rejectionReason,
} from "../src/adapters/parsers/stonePdf";
import { gruposPorSaldo } from "../src/adapters/parsers/statementProof";
import { toIso } from "../src/domain/dateptbr";

/**
 * Extrato de conta corrente Stone (PDF) — leitura DETERMINISTICA (UC-04, T4).
 * A fixture e o texto por pagina do pdf.js, anonimizado (T1): 65 paginas, ordem
 * decrescente, ano com 2 digitos, saldo em cada linha.
 */

const here = dirname(fileURLToPath(import.meta.url));
const carregar = (nome: string): string[] =>
  JSON.parse(readFileSync(join(here, "fixtures", nome), "utf-8"));

const pages = carregar("stone_pages.json");

/** Copia das paginas com `linha` inserida depois da linha que casa com `depoisDe`. */
function inserir(pagina: number, depoisDe: string, linha: string): string[] {
  return pages.map((p, i) => {
    if (i !== pagina) return p;
    const ls = p.split("\n");
    const k = ls.findIndex((l) => l.includes(depoisDe));
    expect(k).toBeGreaterThanOrEqual(0);
    return [...ls.slice(0, k + 1), linha, ...ls.slice(k + 1)].join("\n");
  });
}

/** Copia das paginas com a linha `alvo` trocada por `nova`. */
function trocar(pagina: number, alvo: string, nova: string): string[] {
  return pages.map((p, i) => (i === pagina ? p.replace(alvo, nova) : p));
}

describe("Stone PDF — reconhecimento (RN-07, AC-29)", () => {
  it("reconhece a fixture da Stone", () => {
    expect(isStoneStatement(pages)).toBe(true);
    expect(isStoneStatement(pages.join("\n"))).toBe(true);
    expect(STONE_PDF_PARSER.reconhece(pages)).toBe(true);
  });

  it("nao reconhece os extratos dos outros bancos", () => {
    for (const nome of ["pagbank7_pages.json", "ifood_pages.json", "itau_pages.json"]) {
      expect(isStoneStatement(carregar(nome))).toBe(false);
    }
  });

  it("a assinatura nao depende de 'PAGSEGURO INTERNET', que so aparece na contraparte", () => {
    const texto = pages.join("\n");
    expect(texto).toContain("PAGSEGURO INTERNET");
    // antes da tabela da 1a pagina nao ha nome de outro banco
    const antesDaTabela = pages[0].split("DATA TIPO DESCRIÇÃO VALOR SALDO CONTRAPARTE")[0];
    expect(antesDaTabela.toLowerCase()).not.toMatch(/pagseguro|pagbank/);
    // sem nenhuma linha de PagSeguro, a Stone segue reconhecida
    const semPagSeguro = pages.map((p) => p.replace(/PAGSEGURO INTERNET/g, "OUTRO BANCO"));
    expect(isStoneStatement(semPagSeguro)).toBe(true);
  });

  it("nome da Stone solto no texto nao reconhece o layout", () => {
    // a Stone como contraparte dentro da tabela de outro extrato
    const pagbank = carregar("pagbank7_pages.json");
    const comStone = [
      `${pagbank[0]}\nExtrato de conta corrente\nDados da conta\nStone Instituição de Pagamento S.A. 0001 1-1`,
      ...pagbank.slice(1),
    ];
    expect(isStoneStatement(comStone)).toBe(false);
    // sem o bloco "Dados da conta" antes da tabela
    expect(isStoneStatement([pages[0].replace("Dados da conta", "Dados")])).toBe(false);
    // sem a instituicao da conta
    expect(
      isStoneStatement([pages[0].replace("Stone Instituição de Pagamento S.A. 0001", "Outro Banco S.A. 0001")]),
    ).toBe(false);
    // sem o cabecalho das colunas
    expect(
      isStoneStatement([pages[0].replace("DATA TIPO DESCRIÇÃO VALOR SALDO CONTRAPARTE", "DATA TIPO")]),
    ).toBe(false);
  });
});

describe("Stone PDF — cabecalho", () => {
  it("le instituicao, agencia, conta e periodo", () => {
    const h = readHeader(pages);
    expect(h.instituicao).toBe("Stone Instituição de Pagamento S.A.");
    expect(h.agencia).toBe("0001");
    expect(h.conta).toBe("55443322-1");
    expect(toIso(h.periodoInicio!)).toBe("2026-08-01");
    expect(toIso(h.periodoFim!)).toBe("2026-11-30");
  });
});

describe("Stone PDF — leitura da fixture (AC-23)", () => {
  const r = parseStonePages(pages);

  it("le os 898 lancamentos, sem linha nao lida", () => {
    expect(r.transactions).toHaveLength(898);
    expect(r.lancamentos).toHaveLength(898);
    expect(r.unread).toEqual([]);
    expect(r.prova.quantidadeLancamentos).toBe(898);
  });

  it("850 grupos de saldo, 48 com tarifa, 0 rupturas", () => {
    const grupos = gruposPorSaldo(
      r.lancamentos.map((l) => ({ data: l.data, valorCentavos: l.valorCentavos, saldoCentavos: l.saldoCentavos })),
    );
    expect(grupos).toHaveLength(850);
    const comMaisDeUm = grupos.filter((g) => g.lancamentos.length > 1);
    expect(comMaisDeUm).toHaveLength(48);
    expect(r.lancamentos.filter((l) => l.meio === "Tarifa")).toHaveLength(48);
    // os 48 grupos sao os da tarifa: cada um tem exatamente uma tarifa
    let i = 0;
    for (const g of grupos) {
      const doGrupo = r.lancamentos.slice(i, i + g.lancamentos.length);
      i += g.lancamentos.length;
      if (g.lancamentos.length > 1) {
        expect(g.lancamentos).toHaveLength(2);
        expect(doGrupo.filter((l) => l.meio === "Tarifa")).toHaveLength(1);
      }
    }
    // o primeiro grupo so abre a cadeia (sem saldo inicial declarado)
    expect(r.prova.prova.elosConferidos).toBe(849);
    expect(r.prova.prova.divergencias).toBe(0);
  });

  it("prova fechada: soma = saldo final - inicial calculado (-R$ 119,99)", () => {
    const p = r.prova.prova;
    expect(p.status).toBe("fechada");
    expect(r.prova.ordem).toBe("decrescente");
    expect(p.linhasNaoLidas).toBe(0);
    expect(p.foraDoPeriodo).toBe(0);
    expect(p.saldoInicialDeclarado).toBeNull();
    expect(p.saldoFinalDeclarado).toBeNull();
    expect(p.declaradoConfere).toBe(true);
    expect(p.primeiroEloSemSaldoAnterior).toBe(true);
    expect(p.saldoFinalCalculado).toBe(19732);
    expect(p.saldoInicialCalculado).toBe(31731);
    expect(p.somaLancamentos).toBe(-11999);
    expect(p.somaLancamentos).toBe(p.saldoFinalCalculado - p.saldoInicialCalculado);
    expect(r.prova.recusas).toEqual([]);
    expect(isTrustworthy(r)).toBe(true);
    expect(rejectionReason(r)).toBeNull();
  });

  it("ano de 2 digitos vira 20aa", () => {
    expect(toIso(r.transactions[0].date)).toBe("2026-11-29");
    expect(toIso(r.transactions[897].date)).toBe("2026-08-01");
    expect(r.transactions.every((t) => t.date.year === 2026)).toBe(true);
  });

  it("tipo 'Saída' bate com o sinal e com a direcao", () => {
    for (let i = 0; i < r.lancamentos.length; i++) {
      const l = r.lancamentos[i];
      const t = r.transactions[i];
      expect(l.tipo === "Saída").toBe(l.valorCentavos < 0);
      expect(t.direction).toBe(l.tipo === "Saída" ? "debit" : "credit");
      expect(t.amount.cents).toBe(Math.abs(l.valorCentavos));
    }
  });

  it("cada lancamento tem descricao e contraparte das linhas vizinhas", () => {
    for (const l of r.lancamentos) {
      expect(l.descricao).not.toBe("");
      expect(l.meio).not.toBe("");
      // recebimento de cartao nao traz contraparte no extrato
      if (!/Débito|Crédito/.test(l.meio) || /Antecipação/.test(l.meio)) {
        expect(l.contraparte).not.toBe("");
      }
    }
    const [primeiro] = r.lancamentos;
    expect(primeiro.descricao).toBe("Primavera da Dias Hugo Transferência | Pix");
    expect(primeiro.meio).toBe("Transferência | Pix");
    expect(primeiro.contraparte).toBe("NU PAGAMENTOS S.A. - INSTITUIÇÃO DE PAGAMENTO");
    expect(r.transactions[0].description).toBe("Pix - Primavera da Dias Hugo");

    // descricao e contraparte em linhas acima, na ancora e abaixo
    const giovana = r.lancamentos[2];
    expect(giovana.descricao).toBe("Jatoba Vertente OTAVIO GIOVANA Transferência | Pix");
    expect(giovana.contraparte).toBe("STONE INSTITUIÇÃO DE PAGAMENTO S.A.");

    // PAGSEGURO INTERNET e contraparte, nao descricao
    const pagseguro = r.lancamentos.filter((l) => l.contraparte.includes("PAGSEGURO INTERNET"));
    expect(pagseguro.length).toBeGreaterThan(0);
    expect(pagseguro.every((l) => !l.descricao.includes("PAGSEGURO"))).toBe(true);
    expect(pagseguro.some((l) => l.contraparte === "PAGSEGURO INTERNET INSTITUIÇÃO DE PAGAMENTO S.A.")).toBe(true);

    // tarifa: descricao propria, contraparte da linha
    const tarifa = r.lancamentos.find((l) => l.meio === "Tarifa")!;
    expect(tarifa.descricao).toBe("Tarifa");
    expect(tarifa.tipo).toBe("Saída");
    const i = r.lancamentos.indexOf(tarifa);
    expect(r.transactions[i].description).toBe("Tarifa");
  });

  it("a conta vem do cabecalho", () => {
    expect(r.transactions[0].account.id).toBe("stone-554433221");
    expect(new Set(r.transactions.map((t) => t.account.id)).size).toBe(1);
  });

  it("le igual duas vezes (RNF-04)", () => {
    const outra = parseStonePages(pages);
    expect(outra.transactions).toEqual(r.transactions);
    expect(outra.prova).toEqual(r.prova);
  });

  it("tem a forma de ParserPdfBanco para o registro do roteador", () => {
    expect(STONE_PDF_PARSER.id).toBe(STONE_PARSER_ID);
    expect(STONE_PARSER_ID).toBe("stone-pdf");
    expect(STONE_PDF_PARSER.banco).toBe("Stone");
    const lido = STONE_PDF_PARSER.ler(pages);
    expect(lido.transactions).toHaveLength(898);
    expect(lido.prova.prova.status).toBe("fechada");
  });
});

describe("Stone PDF — recusas (AC-27, FA-07)", () => {
  const ERR17 = "LEITURA_LINHA_NAO_LIDA";

  it("linha desconhecida dentro da tabela: ERR-17 com a linha", () => {
    const estranha = "LINHA DESCONHECIDA NO MEIO DA TABELA";
    const r = parseStonePages(inserir(0, "29/11/26 Saída - R$ 100,00 R$ 197,32", estranha));
    expect(isTrustworthy(r)).toBe(false);
    expect(r.prova.prova.status).toBe("aberta");
    expect(r.prova.recusas[0].id).toBe("ERR-17");
    expect(r.unread).toEqual([{ page: 0, text: estranha }]);
    expect(rejectionReason(r)).toBe(
      `${ERR17}: A leitura direta não entendeu 1 linha(s), ex.: "${estranha}". A IA leu o arquivo.`,
    );
  });

  it("linha solta entre dois lancamentos: ERR-17", () => {
    const r = parseStonePages(inserir(30, "Transferência | Pix", "Texto Solto Qualquer"));
    expect(isTrustworthy(r)).toBe(false);
    expect(r.prova.recusas.map((x) => x.id)).toContain("ERR-17");
  });

  it("linha com valor ou data fora da ancora: ERR-17 com a linha", () => {
    const comValor = "Ajuste manual R$ 10,00";
    const r = parseStonePages(inserir(10, "Transferência | Pix", comValor));
    expect(r.prova.recusas.map((x) => x.id)).toContain("ERR-17");
    expect(r.unread.map((u) => u.text)).toContain(comValor);

    const comData = "15/09/26 lançamento sem tipo";
    const r2 = parseStonePages(inserir(20, "Transferência | Pix", comData));
    expect(r2.unread.map((u) => u.text)).toContain(comData);
    expect(isTrustworthy(r2)).toBe(false);
  });

  it("'Saída' sem sinal e 'Entrada' com sinal nao viram lancamento", () => {
    const saida = parseStonePages(trocar(0, "29/11/26 Saída - R$ 100,00 R$ 197,32", "29/11/26 Saída R$ 100,00 R$ 197,32"));
    expect(saida.transactions).toHaveLength(897);
    expect(isTrustworthy(saida)).toBe(false);
    expect(saida.prova.recusas.map((x) => x.id)).toContain("ERR-17");

    const entrada = parseStonePages(trocar(0, "29/11/26 Entrada R$ 35,00 R$ 281,32", "29/11/26 Entrada - R$ 35,00 R$ 281,32"));
    expect(isTrustworthy(entrada)).toBe(false);
    expect(entrada.prova.recusas.map((x) => x.id)).toContain("ERR-17");
  });

  it("valor trocado numa linha: ERR-16", () => {
    const r = parseStonePages(trocar(5, "R$ 25,00 R$", "R$ 26,00 R$"));
    expect(r.unread).toEqual([]);
    expect(isTrustworthy(r)).toBe(false);
    expect(r.prova.recusas[0].id).toBe("ERR-16");
  });

  it("lancamento removido: a leitura e recusada", () => {
    const semLinha = pages.map((p, i) =>
      i === 0 ? p.replace("29/11/26 Saída - R$ 17,00 R$ 297,32\n", "") : p,
    );
    const r = parseStonePages(semLinha);
    expect(r.transactions.length).toBeLessThan(898);
    expect(isTrustworthy(r)).toBe(false);
  });

  it("sem tabela: ERR-21", () => {
    const r = parseStonePages([pages[0].split("DATA TIPO")[0]]);
    expect(r.transactions).toHaveLength(0);
    expect(r.prova.recusas[0].id).toBe("ERR-21");
    expect(isTrustworthy(r)).toBe(false);
  });
});
