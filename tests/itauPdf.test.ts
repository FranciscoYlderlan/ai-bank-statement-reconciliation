import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ITAU_PARSER_ID,
  ITAU_PDF_PARSER,
  isItauStatement,
  isTrustworthy,
  parseItauPages,
  readHeader,
  rejectionReason,
} from "../src/adapters/parsers/itauPdf";
import { motivoRecusa } from "../src/adapters/parsers/statementProof";

/**
 * Extrato Itaú Empresas "Lançamentos do período" — leitura DETERMINISTICA,
 * conferida pelo saldo anterior, pelo saldo de cada dia e pelo saldo em conta.
 * A fixture e o texto por pagina do pdf.js (8 paginas, ordem decrescente,
 * valor sem "R$"), anonimizado (T1).
 */

const here = dirname(fileURLToPath(import.meta.url));
const carregar = (nome: string): string[] =>
  JSON.parse(readFileSync(join(here, "fixtures", nome), "utf-8"));
const pages = carregar("itau_pages.json");

/** Copia das paginas sem a 1a linha que satisfaz `alvo`. */
function semLinha(ps: string[], alvo: (l: string) => boolean): string[] {
  let feito = false;
  return ps.map((p) =>
    p
      .split("\n")
      .filter((l) => {
        if (!feito && alvo(l)) {
          feito = true;
          return false;
        }
        return true;
      })
      .join("\n"),
  );
}

/** Copia das paginas com `nova` logo depois da 1a linha que satisfaz `alvo`. */
function comLinhaDepois(ps: string[], alvo: (l: string) => boolean, nova: string): string[] {
  let feito = false;
  return ps.map((p) =>
    p
      .split("\n")
      .flatMap((l) => {
        if (!feito && alvo(l)) {
          feito = true;
          return [l, nova];
        }
        return [l];
      })
      .join("\n"),
  );
}

describe("reconhecimento do layout Itaú", () => {
  it("reconhece a fixture do Itaú", () => {
    expect(isItauStatement(pages)).toBe(true);
    expect(ITAU_PDF_PARSER.reconhece(pages)).toBe(true);
  });

  it("nao reconhece os outros extratos", () => {
    for (const f of ["ifood_pages.json", "stone_pages.json", "pagbank7_pages.json", "pagbank_pages.json"]) {
      expect(isItauStatement(carregar(f)), f).toBe(false);
    }
  });

  it("exige o cabecalho das colunas depois de 'Lançamentos do período:'", () => {
    const semCabecalho = semLinha(pages, (l) => l.startsWith("Data Lançamentos"));
    expect(isItauStatement(semCabecalho)).toBe(false);
    const semPeriodo = semLinha(pages, (l) => l.startsWith("Lançamentos do período"));
    expect(isItauStatement(semPeriodo)).toBe(false);
  });
});

describe("cabecalho", () => {
  it("le conta, periodo e saldo total", () => {
    const h = readHeader(pages[0]);
    expect(h.agencia).toBe("3093");
    expect(h.conta).toBe("2382701-0");
    expect(h.periodoInicio).toEqual({ year: 2026, month: 8, day: 1 });
    expect(h.periodoFim).toEqual({ year: 2026, month: 11, day: 30 });
    expect(h.saldoTotalCentavos).toBe(37703);
  });
});

describe("AC-24: leitura itau-pdf provada da fixture", () => {
  const r = parseItauPages(pages);

  it("0 perdas: 218 lancamentos, 52 elos sem divergencia, 0 linhas nao lidas", () => {
    expect(r.transactions).toHaveLength(218);
    expect(r.prova.quantidadeLancamentos).toBe(218);
    expect(r.prova.prova.elosConferidos).toBe(52);
    expect(r.prova.prova.divergencias).toBe(0);
    expect(r.prova.prova.linhasNaoLidas).toBe(0);
    expect(r.unread).toEqual([]);
    expect(r.prova.prova.foraDoPeriodo).toBe(0);
    expect(r.prova.ordem).toBe("decrescente");
  });

  it("soma = saldo final − inicial (R$ 377,03 − R$ 0,00), e os dois batem com o declarado", () => {
    const p = r.prova.prova;
    expect(p.saldoInicialDeclarado).toBe(0);
    expect(p.saldoFinalDeclarado).toBe(37703);
    expect(p.saldoInicialCalculado).toBe(0);
    expect(p.saldoFinalCalculado).toBe(37703);
    expect(p.somaLancamentos).toBe(37703);
    expect(p.declaradoConfere).toBe(true);
    expect(p.primeiroEloSemSaldoAnterior).toBe(false);
  });

  it("a prova fecha e a leitura e aceita", () => {
    expect(r.prova.prova.status).toBe("fechada");
    expect(r.prova.recusas).toEqual([]);
    expect(isTrustworthy(r)).toBe(true);
    expect(rejectionReason(r)).toBeNull();
  });

  it("linha de saldo nunca vira transacao", () => {
    expect(r.transactions.some((t) => /SALDO/.test(t.description))).toBe(false);
  });

  it("valor sem R$: sinal vira direcao, valor sempre positivo", () => {
    const debitos = r.transactions.filter((t) => t.direction === "debit");
    expect(debitos.length).toBeGreaterThan(0);
    const pix = r.transactions.find((t) => t.rawLine.includes("-1.552,00"));
    expect(pix?.direction).toBe("debit");
    expect(pix?.amount.cents).toBe(155200);
    expect(r.transactions.every((t) => t.amount.cents > 0)).toBe(true);
  });

  it("monta a descricao do bloco com a data no meio", () => {
    const [primeira] = r.transactions;
    expect(primeira.date).toEqual({ year: 2026, month: 11, day: 30 });
    expect(primeira.description).toBe("RECEBIMENTO REDE MAST REDECARD 14.830.264/6910-72 AT0108908798");
    // bloco de 1 linha
    const enviado = r.transactions.find((t) => t.rawLine.includes("-900,00"));
    expect(enviado?.description).toBe("PIX ENVIADO UCHOA YASMIN LACERDA HUGO 101.165.625-34");
    // ancora so com o valor
    const rend = r.transactions.find((t) => t.rawLine.startsWith("RENDIMENTOS") && t.date.day === 23);
    expect(rend?.description).toBe("RENDIMENTOS REND PAGO APLIC AUT MAIS");
    // bloco cortado pela virada de pagina (pagina 2 -> 3)
    const virada = r.transactions.find((t) => t.rawLine.includes("BIS14/11"));
    expect(virada?.description).toBe(
      "PIX QR CODE RECEBIDO DANTAS BIS14/11 DANTAS LACERDA Tramontana DIAS 666.530.674-27",
    );
    const seguinte = r.transactions.find((t) => t.rawLine.includes("223.026.185-79 35,00") && t.date.day === 16);
    expect(seguinte?.description).toBe(
      "PIX QR CODE RECEBIDO Primavera Primavera WANDA JUNQUEIRA Delta 223.026.185-79 EDUA14/11",
    );
  });

  it("conta igual a do resto do sistema e ordem no arquivo", () => {
    expect(r.transactions[0].account.id).toBe("itau-23827010");
    expect(r.transactions.map((t) => t.sourceOrder)).toEqual(r.transactions.map((_, i) => i));
  });

  it("registro: id, banco e ler() com transacoes e prova", () => {
    expect(ITAU_PDF_PARSER.id).toBe(ITAU_PARSER_ID);
    expect(ITAU_PARSER_ID).toBe("itau-pdf");
    expect(ITAU_PDF_PARSER.banco).toBe("Itaú");
    const l = ITAU_PDF_PARSER.ler(pages);
    expect(l.transactions).toHaveLength(218);
    expect(l.prova.prova.status).toBe("fechada");
  });

  it("e deterministica: duas leituras iguais", () => {
    const a = parseItauPages(pages);
    const b = parseItauPages(pages);
    expect(b.prova).toEqual(a.prova);
    expect(b.transactions).toEqual(a.transactions);
  });
});

describe("recusas", () => {
  it("AC-26: sem uma linha de lancamento → ERR-16 com o dia", () => {
    const ps = semLinha(pages, (l) => l.includes("-900,00"));
    const r = parseItauPages(ps);
    expect(r.prova.prova.status).toBe("aberta");
    expect(isTrustworthy(r)).toBe(false);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-16");
    expect(rejectionReason(r)).toMatch(/^LEITURA_CADEIA_DIVERGENTE: /);
    expect(rejectionReason(r)).toContain("23/11/2026");
    expect(r.transactions).toHaveLength(217);
  });

  it("sem a ancora de um bloco de 3 linhas → ERR-16 primeiro", () => {
    const ps = semLinha(pages, (l) => l.startsWith("30/11/2026 REDECARD") && l.endsWith("98,50"));
    const r = parseItauPages(ps);
    expect(r.prova.prova.status).toBe("aberta");
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-16");
  });

  it("linha duplicada → ERR-16", () => {
    const dup = "23/11/2026 PIX ENVIADO UCHOA YASMIN LACERDA HUGO 101.165.625-34 -900,00";
    const ps = comLinhaDepois(pages, (l) => l === dup, dup);
    const r = parseItauPages(ps);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-16");
  });

  it("linha estranha dentro da tabela → ERR-17", () => {
    const ps = comLinhaDepois(
      pages,
      (l) => l.startsWith("27/11/2026 SALDO TOTAL"),
      "LINHA QUE NAO E DO LAYOUT 12,34",
    );
    const r = parseItauPages(ps);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-17");
    expect(rejectionReason(r)).toContain("LINHA QUE NAO E DO LAYOUT");
  });

  it("linha de saldo desconhecida nao vira lancamento → ERR-17", () => {
    const ps = comLinhaDepois(
      pages,
      (l) => l.startsWith("27/11/2026 SALDO TOTAL"),
      "27/11/2026 SALDO BLOQUEADO 10,00",
    );
    const r = parseItauPages(ps);
    expect(r.transactions).toHaveLength(218);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-17");
  });

  it("lancamento depois do SALDO ANTERIOR → recusado", () => {
    const ps = comLinhaDepois(
      pages,
      (l) => l.startsWith("31/07/2026 SALDO ANTERIOR"),
      "31/07/2026 PIX RECEBIDO ESCONDIDO 10,00",
    );
    const r = parseItauPages(ps);
    expect(isTrustworthy(r)).toBe(false);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-17");
  });

  it("saldo total do cabecalho trocado → ERR-19", () => {
    const ps = [...pages];
    ps[0] = ps[0].replace("R$ 377,03 R$ 0,00", "R$ 477,03 R$ 0,00");
    const r = parseItauPages(ps);
    expect(motivoRecusa(r.prova)?.id).toBe("ERR-19");
    expect(rejectionReason(r)).toContain("R$ 477,03");
  });

  /** Pagina 2 com o cabecalho da pagina 1 repetido, com o saldo total dado. */
  function comCabecalhoRepetido(saldoTotal: string): string[] {
    const ps = [...pages];
    const linhas = ps[0].split("\n");
    const iCab = linhas.findIndex((l) => l.startsWith("Data Lançamentos"));
    const cabecalho = linhas
      .slice(0, iCab + 1)
      .map((l) => (l.startsWith("R$ 377,03 ") ? l.replace("R$ 377,03", saldoTotal) : l));
    ps[1] = [...cabecalho, ps[1]].join("\n");
    return ps;
  }

  it("cabecalho repetido com o mesmo saldo total: a leitura segue aceita", () => {
    const r = parseItauPages(comCabecalhoRepetido("R$ 377,03"));
    expect(r.unread).toEqual([]);
    expect(isTrustworthy(r)).toBe(true);
  });

  it("paginas com saldos totais declarados diferentes → ERR-19 (M-06)", () => {
    const r = parseItauPages(comCabecalhoRepetido("R$ 1,00"));
    expect(isTrustworthy(r)).toBe(false);
    expect(r.unread).toEqual([]);
    expect(r.prova.recusas.map((x) => x.id)).toEqual(["ERR-19"]);
    expect(motivoRecusa(r.prova)?.mensagem).toBe(
      "O saldo final calculado (R$ 377,03) não bate com o declarado (R$ 1,00). A IA leu o arquivo.",
    );
  });

  it("saldo anterior trocado → ERR-16 ou ERR-19, nunca aceita", () => {
    const ps = [...pages];
    ps[7] = ps[7].replace("31/07/2026 SALDO ANTERIOR 0,00", "31/07/2026 SALDO ANTERIOR 5,00");
    const r = parseItauPages(ps);
    expect(isTrustworthy(r)).toBe(false);
    expect(["ERR-16", "ERR-19"]).toContain(motivoRecusa(r.prova)?.id);
  });
});
