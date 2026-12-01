import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  IFOOD_PARSER_ID,
  IFOOD_PDF_PARSER,
  isIfoodStatement,
  isTrustworthy,
  parseIfoodPages,
  rejectionReason,
} from "../src/adapters/parsers/ifoodPdf";
import { motivoRecusa } from "../src/adapters/parsers/statementProof";

/**
 * Parser do iFood (T3, UC-04). A fixture e o texto por pagina do pdf.js,
 * anonimizado (T1): 4 paginas, ordem decrescente, valor as vezes na linha
 * seguinte, "Saldo do dia" com o valor na mesma linha ou na seguinte.
 */

const fixture = (nome: string): string[] =>
  JSON.parse(readFileSync(join(__dirname, "fixtures", nome), "utf8")) as string[];

const ifood = () => fixture("ifood_pages.json");

/** Troca uma linha exata (a primeira que casar) em qualquer pagina. */
function trocarLinha(pages: string[], de: string, para: string[]): string[] {
  let feito = false;
  return pages.map((p) => {
    if (feito) return p;
    const linhas = p.split("\n");
    const i = linhas.indexOf(de);
    if (i < 0) return p;
    feito = true;
    linhas.splice(i, 1, ...para);
    return linhas.join("\n");
  });
}

describe("reconhecimento (RN-07)", () => {
  it("reconhece a fixture do iFood", () => {
    expect(isIfoodStatement(ifood())).toBe(true);
    expect(IFOOD_PDF_PARSER.reconhece(ifood())).toBe(true);
  });

  it("nao reconhece os outros bancos", () => {
    for (const nome of ["pagbank7_pages.json", "stone_pages.json", "itau_pages.json"]) {
      expect(isIfoodStatement(fixture(nome))).toBe(false);
    }
  });

  it("exige a 1a linha e o cabecalho das colunas", () => {
    const [p0, ...resto] = ifood();
    const semTitulo = p0.split("\n").slice(1).join("\n");
    expect(isIfoodStatement([semTitulo, ...resto])).toBe(false);
    const semColunas = p0.replace("Data Movimentação Descrição da movimentação Valor\n", "");
    expect(isIfoodStatement([semColunas, ...resto])).toBe(false);
    // "iFood" no meio do texto nao basta
    expect(isIfoodStatement(["Extrato\nRepasse iFood Antecipação semanal R$ 1,00"])).toBe(false);
  });

  it("'PagSeguro' numa descricao nao muda o reconhecimento nem a prova (AC-29 b)", () => {
    const pages = trocarLinha(ifood(), "13/11/2026 Pix Pix enviado -R$ 170,00", [
      "13/11/2026 Pix Pix enviado PAGSEGURO INTERNET -R$ 170,00",
    ]);
    expect(isIfoodStatement(pages)).toBe(true);
    const r = parseIfoodPages(pages);
    expect(isTrustworthy(r)).toBe(true);
    expect(r.transactions.some((t) => t.description.includes("PAGSEGURO"))).toBe(true);
  });
});

describe("leitura da fixture (AC-22)", () => {
  const r = parseIfoodPages(ifood());

  it("0 perdas: 57 lancamentos, 25 elos sem divergencia, 0 linhas nao lidas", () => {
    expect(r.unread).toEqual([]);
    expect(r.transactions).toHaveLength(57);
    expect(r.prova.quantidadeLancamentos).toBe(57);
    expect(r.prova.prova.elosConferidos).toBe(25);
    expect(r.prova.prova.divergencias).toBe(0);
    expect(r.prova.prova.linhasNaoLidas).toBe(0);
    expect(r.prova.prova.foraDoPeriodo).toBe(0);
  });

  it("soma = saldo final - inicial (253,54 - 0,00) e o final calculado = declarado", () => {
    const p = r.prova.prova;
    expect(p.saldoInicialDeclarado).toBeNull();
    expect(p.saldoInicialCalculado).toBe(0);
    expect(p.saldoFinalCalculado).toBe(25354);
    expect(p.saldoFinalDeclarado).toBe(25354);
    expect(p.somaLancamentos).toBe(25354);
    expect(p.declaradoConfere).toBe(true);
    expect(p.primeiroEloSemSaldoAnterior).toBe(true);
  });

  it("detecta a ordem decrescente pelo saldo e fecha a prova", () => {
    expect(r.prova.ordem).toBe("decrescente");
    expect(r.prova.prova.status).toBe("fechada");
    expect(r.prova.recusas).toEqual([]);
    expect(isTrustworthy(r)).toBe(true);
    expect(rejectionReason(r)).toBeNull();
  });

  it("junta a linha de data com o valor da linha seguinte", () => {
    const t0 = r.transactions[0];
    expect(t0.date).toEqual({ year: 2026, month: 11, day: 27 });
    expect(t0.description).toBe("Pix Pix enviado");
    expect(t0.direction).toBe("debit");
    expect(t0.amount.cents).toBe(9000);
    expect(t0.rawLine).toBe("27/11/2026 Pix Pix enviado -R$ 90,00");
    const pix = r.transactions.find((t) => t.amount.cents === 120000);
    expect(pix?.direction).toBe("debit");
    const repasse = r.transactions.find((t) => t.amount.cents === 38865);
    expect(repasse?.direction).toBe("credit");
    expect(repasse?.description).toBe("Repasse iFood Antecipação semanal");
  });

  it("le a conta do cabecalho e ignora o periodo vazio", () => {
    expect(r.cabecalho.conta).toBe("665098905-3");
    expect(r.cabecalho.periodoInicio).toBeNull();
    expect(r.cabecalho.periodoFim).toBeNull();
    expect(r.transactions[0].account.id).toBe("ifood-6650989053");
    expect(r.transactions.every((t, i) => t.sourceOrder === i)).toBe(true);
  });

  it("o objeto do registro usa o id ifood-pdf e devolve transacoes e prova", () => {
    expect(IFOOD_PDF_PARSER.id).toBe(IFOOD_PARSER_ID);
    expect(IFOOD_PARSER_ID).toBe("ifood-pdf");
    expect(IFOOD_PDF_PARSER.banco).toBe("iFood");
    const leitura = IFOOD_PDF_PARSER.ler(ifood());
    expect(leitura.transactions).toHaveLength(57);
    expect(leitura.prova.prova.status).toBe("fechada");
  });

  it("a mesma fixture lida duas vezes da a mesma leitura (RNF-05)", () => {
    const a = parseIfoodPages(ifood());
    const b = parseIfoodPages(ifood());
    expect(a.prova).toEqual(b.prova);
    expect(a.transactions.map((t) => t.rawLine)).toEqual(b.transactions.map((t) => t.rawLine));
  });
});

describe("recusas com o codigo certo", () => {
  const codigo = (pages: string[]) => motivoRecusa(parseIfoodPages(pages).prova)?.codigo;

  it("linha removida -> ERR-16", () => {
    const pages = trocarLinha(ifood(), "13/11/2026 Pix Pix enviado -R$ 170,00", []);
    const r = parseIfoodPages(pages);
    expect(r.transactions).toHaveLength(56);
    expect(isTrustworthy(r)).toBe(false);
    expect(codigo(pages)).toBe("LEITURA_CADEIA_DIVERGENTE");
    expect(rejectionReason(r)).toMatch(/^LEITURA_CADEIA_DIVERGENTE: .*13\/11\/2026/);
  });

  it("lancamento com valor na linha seguinte removido (as duas linhas) -> ERR-16", () => {
    const pages = trocarLinha(
      trocarLinha(ifood(), "20/11/2026 Pix Pix enviado", []),
      "-R$ 781,50",
      [],
    );
    expect(parseIfoodPages(pages).transactions).toHaveLength(56);
    expect(codigo(pages)).toBe("LEITURA_CADEIA_DIVERGENTE");
  });

  it("linha duplicada -> ERR-16", () => {
    const pages = trocarLinha(ifood(), "13/11/2026 Pix Pix enviado -R$ 170,00", [
      "13/11/2026 Pix Pix enviado -R$ 170,00",
      "13/11/2026 Pix Pix enviado -R$ 170,00",
    ]);
    expect(parseIfoodPages(pages).transactions).toHaveLength(58);
    expect(codigo(pages)).toBe("LEITURA_CADEIA_DIVERGENTE");
  });

  it("linha estranha dentro da tabela -> ERR-17", () => {
    const pages = trocarLinha(ifood(), "13/11/2026 Pix Pix enviado -R$ 170,00", [
      "13/11/2026 Pix Pix enviado -R$ 170,00",
      "Lançamento estornado pelo banco",
    ]);
    const r = parseIfoodPages(pages);
    expect(r.unread).toEqual([{ page: 0, text: "Lançamento estornado pelo banco" }]);
    expect(codigo(pages)).toBe("LEITURA_LINHA_NAO_LIDA");
    expect(rejectionReason(r)).toContain('"Lançamento estornado pelo banco"');
  });

  it("valor solto, sem linha de data antes -> ERR-17", () => {
    const pages = trocarLinha(ifood(), "Saldo do dia 13/11/2026", [
      "Saldo do dia 13/11/2026",
      "R$ 441,84",
      "R$ 5,00",
    ]);
    expect(codigo(pages)).toBe("LEITURA_LINHA_NAO_LIDA");
  });

  it("linha de data sem valor -> ERR-17", () => {
    const pages = trocarLinha(ifood(), "-R$ 781,50", []);
    const r = parseIfoodPages(pages);
    expect(r.unread.map((u) => u.text)).toEqual(["20/11/2026 Pix Pix enviado"]);
    expect(isTrustworthy(r)).toBe(false);
    expect(r.prova.recusas.map((x) => x.codigo)).toContain("LEITURA_LINHA_NAO_LIDA");
  });

  it("saldo final do cabecalho trocado -> ERR-19 com calculado e declarado (AC-28)", () => {
    const pages = ifood().map((p) =>
      p.replace(
        "Saldo disponível no final do período selecionado: R$ 253,54",
        "Saldo disponível no final do período selecionado: R$ 263,54",
      ),
    );
    const r = parseIfoodPages(pages);
    expect(r.prova.prova.declaradoConfere).toBe(false);
    expect(r.prova.prova.saldoFinalDeclarado).toBe(26354);
    expect(r.prova.prova.saldoFinalCalculado).toBe(25354);
    const recusa = motivoRecusa(r.prova);
    expect(recusa?.id).toBe("ERR-19");
    expect(recusa?.codigo).toBe("LEITURA_SALDO_DECLARADO_DIVERGENTE");
    expect(recusa?.mensagem).toContain("R$ 253,54");
    expect(recusa?.mensagem).toContain("R$ 263,54");
    expect(isTrustworthy(r)).toBe(false);
  });

  it("paginas com saldos finais declarados diferentes -> ERR-19, nao ERR-17 (M-06)", () => {
    const pages = ifood();
    pages[2] = pages[2].replace(
      "final do período selecionado: R$ 253,54",
      "final do período selecionado: R$ 1,00",
    );
    const r = parseIfoodPages(pages);
    expect(isTrustworthy(r)).toBe(false);
    expect(r.unread).toEqual([]);
    expect(r.prova.prova.declaradoConfere).toBe(false);
    expect(r.prova.recusas.map((x) => x.id)).toEqual(["ERR-19"]);
    const recusa = motivoRecusa(r.prova);
    expect(recusa?.codigo).toBe("LEITURA_SALDO_DECLARADO_DIVERGENTE");
    expect(recusa?.mensagem).toBe(
      "O saldo final calculado (R$ 253,54) não bate com o declarado (R$ 1,00). A IA leu o arquivo.",
    );
    expect(rejectionReason(r)).toMatch(/^LEITURA_SALDO_DECLARADO_DIVERGENTE: /);
  });

  it("saldo do dia trocado -> ERR-16", () => {
    const pages = trocarLinha(ifood(), "R$ 441,84", ["R$ 441,85"]);
    expect(codigo(pages)).toBe("LEITURA_CADEIA_DIVERGENTE");
  });

  it("sem nenhum lancamento -> ERR-21", () => {
    const pages = [ifood()[0].split("\n").slice(0, 6).join("\n")];
    expect(isIfoodStatement(pages)).toBe(true);
    expect(codigo(pages)).toBe("LEITURA_SEM_LANCAMENTO");
  });

  it("sem nenhum 'Saldo do dia' -> recusada", () => {
    const pages = ifood().map((p) =>
      p
        .split("\n")
        .filter(
          (l, i, ls) => !/^Saldo do dia/.test(l) && !/^Saldo do dia \S+$/.test(ls[i - 1] ?? ""),
        )
        .join("\n"),
    );
    const r = parseIfoodPages(pages);
    expect(r.transactions).toHaveLength(57);
    expect(r.prova.prova.elosConferidos).toBe(0);
    expect(r.prova.recusas.map((x) => x.codigo)).toContain("LEITURA_SEM_SALDO_PARA_CONFERIR");
    expect(isTrustworthy(r)).toBe(false);
  });
});
