import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  HybridStatementParser,
  ParserPdfBanco,
  PARSERS_PDF,
  StrategyInfo,
  textoRecusa,
  CODIGO_PDF_SEM_TEXTO,
} from "../src/adapters/parsers/hybrid";
import { PAGBANK_PARSER_ID } from "../src/adapters/parsers/pagbankPdf";
import { gruposPorData, provarLeitura, ItemPorData } from "../src/adapters/parsers/statementProof";
import { RawStatement, StatementParser } from "../src/application/ports";
import { Transaction } from "../src/domain/transaction";
import { Money } from "../src/domain/money";
import { PlainDate } from "../src/domain/dateptbr";
import { accountRefFor, shortInstitution } from "../src/domain/accountRef";

/**
 * ROTEAMENTO DOS PDFs POR ASSINATURA (UC-04, passo 3; RN-07).
 *
 * Duas partes. Primeiro, o registro recebe parsers FALSOS, com assinatura e
 * prova sinteticas, para provar a regra do roteador: uma assinatura → o parser
 * le e a prova decide; mais de uma → ERR-23; nenhuma → IA (FA-06). Depois, o
 * registro padrao (`PARSERS_PDF`) le as 4 fixtures reais anonimizadas (T1) e
 * prova AC-21 a AC-32 pelo roteador, com IA falsa.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pagbankPages: string[] = JSON.parse(
  readFileSync(join(here, "fixtures", "pagbank_pages.json"), "utf-8"),
);

const pdfRaw: RawStatement = {
  fileName: "extrato.pdf",
  bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
};

const extractor = (p: string[]) => ({ extractPages: async () => p });
const silencioso = () => ({ log: vi.fn(), warn: vi.fn() }) as never;

function fakeAi(txs: Transaction[] = []): StatementParser & { chamadas: number } {
  const p = {
    id: "ai",
    chamadas: 0,
    canParse: () => true,
    parse: async () => {
      p.chamadas++;
      return txs;
    },
  };
  return p;
}

const d = (day: number): PlainDate => ({ year: 2026, month: 8, day });

/**
 * Parser falso: reconhece pela marca `marca` na 1a pagina e le linhas
 * `dd valor` (lancamento) e `dd saldo valor` (saldo do dia), em centavos.
 */
function parserFalso(id: string, banco: string, marca: string): ParserPdfBanco & { leu: number } {
  const p = {
    id,
    banco,
    leu: 0,
    reconhece: (pages: string[]) => (pages[0] ?? "").split("\n").includes(marca),
    ler: (pages: string[]) => {
      p.leu++;
      const itens: ItemPorData[] = [];
      const transactions: Transaction[] = [];
      const naoLidas: { pagina: number; texto: string }[] = [];
      pages.forEach((pg, pagina) => {
        for (const linha of pg.split("\n")) {
          if (linha === marca) continue;
          const s = linha.match(/^(\d+) saldo (-?\d+)$/);
          const l = linha.match(/^(\d+) (-?\d+)$/);
          if (s) itens.push({ tipo: "saldo", data: d(+s[1]), saldoCentavos: +s[2] });
          else if (l) {
            const v = +l[2];
            itens.push({ tipo: "lancamento", data: d(+l[1]), valorCentavos: v });
            transactions.push({
              date: d(+l[1]),
              description: `lancamento ${linha}`,
              direction: v < 0 ? "debit" : "credit",
              amount: Money.fromCents(Math.abs(v)),
              account: { id: `${id}-1`, label: banco },
              sourceOrder: transactions.length,
              rawLine: linha,
            });
          } else naoLidas.push({ pagina, texto: linha });
        }
      });
      const prova = provarLeitura({ grupos: gruposPorData(itens), linhasNaoLidas: naoLidas });
      return { transactions, prova };
    },
  };
  return p;
}

// saldo do dia 1 abre a cadeia; dia 2: +500 -200 = 1300; dia 3: -100 = 1200
const extratoBom = ["BANCO ALFA", "1 1000", "1 saldo 1000", "2 500", "2 -200", "2 saldo 1300", "3 -100", "3 saldo 1200"];

function roteador(parsersPdf: readonly ParserPdfBanco[], pages: string[], ai = fakeAi()) {
  let info: StrategyInfo | undefined;
  const h = new HybridStatementParser({
    ai,
    pdfText: extractor(pages),
    parsersPdf,
    onStrategy: (i) => (info = i),
    validacaoIa: { ativa: false },
    logger: silencioso(),
  });
  return { h, ai, info: () => info };
}

describe("registro de assinaturas — uma casa, o parser le e a prova decide", () => {
  it("assinatura unica e prova fechada: leitura direta do banco, sem IA", async () => {
    const alfa = parserFalso("alfa-pdf", "Alfa", "BANCO ALFA");
    const beta = parserFalso("beta-pdf", "Beta", "BANCO BETA");
    const { h, ai, info } = roteador([alfa, beta], [extratoBom.join("\n")]);
    const txs = await h.parse(pdfRaw);
    expect(txs.length).toBe(4);
    expect(ai.chamadas).toBe(0);
    expect(alfa.leu).toBe(1);
    expect(beta.leu).toBe(0); // so le quem casou
    expect(info()?.kind).toBe("deterministic");
    expect(info()?.parserId).toBe("alfa-pdf");
    expect(info()?.label).toBe("Leitura direta (Alfa · PDF)");
    expect(info()?.nivel).toBe("provada");
    expect(info()?.reason).toBeUndefined();
    expect(info()?.evidencia?.join(" ")).toMatch(/2 elo\(s\)/);
    // sem saldo inicial declarado: o limite aparece na evidencia
    expect(info()?.evidencia?.join(" ")).toMatch(/não declara saldo inicial/);
  });

  it("a ordem do registro nao muda o resultado", async () => {
    const a = roteador(
      [parserFalso("alfa-pdf", "Alfa", "BANCO ALFA"), parserFalso("beta-pdf", "Beta", "BANCO BETA")],
      [extratoBom.join("\n")],
    );
    const b = roteador(
      [parserFalso("beta-pdf", "Beta", "BANCO BETA"), parserFalso("alfa-pdf", "Alfa", "BANCO ALFA")],
      [extratoBom.join("\n")],
    );
    expect(await a.h.parse(pdfRaw)).toEqual(await b.h.parse(pdfRaw));
    expect(a.info()?.parserId).toBe(b.info()?.parserId);
  });
});

describe("FA-06 — nenhuma assinatura casa", () => {
  it("a IA le o arquivo inteiro, sem motivo de recusa (AC-25)", async () => {
    const alfa = parserFalso("alfa-pdf", "Alfa", "BANCO ALFA");
    const ai = fakeAi([]);
    const { h, info } = roteador([alfa], ["OUTRO BANCO\n1 100\n1 saldo 100"], ai);
    await h.parse(pdfRaw);
    expect(ai.chamadas).toBe(1);
    expect(alfa.leu).toBe(0);
    expect(info()?.kind).toBe("ai");
    expect(info()?.reason).toBeUndefined();
  });
});

describe("FA-08 — mais de uma assinatura casa (ERR-23)", () => {
  it("nenhum parser le; a IA le; o motivo traz o codigo e os bancos", async () => {
    const alfa = parserFalso("alfa-pdf", "Alfa", "BANCO ALFA");
    const beta = parserFalso("beta-pdf", "Beta", "BANCO BETA");
    const ai = fakeAi([]);
    const { h, info } = roteador([alfa, beta], [["BANCO BETA", ...extratoBom].join("\n")], ai);
    await h.parse(pdfRaw);
    expect(alfa.leu + beta.leu).toBe(0);
    expect(ai.chamadas).toBe(1);
    expect(info()?.kind).toBe("ai");
    expect(info()?.reason).toBe(
      "LEITURA_ASSINATURA_AMBIGUA: O extrato parece de mais de um banco (Alfa, Beta). A IA leu o arquivo.",
    );
  });
});

describe("FA-07 — a prova nao fecha: o motivo comeca pelo codigo do catalogo", () => {
  const casos: [string, string[], RegExp][] = [
    ["lancamento removido (ERR-16)", extratoBom.filter((l) => l !== "2 -200"), /^LEITURA_CADEIA_DIVERGENTE: /],
    ["linha estranha na tabela (ERR-17)", [...extratoBom, "linha que ninguem entende"], /^LEITURA_LINHA_NAO_LIDA: .*ninguem entende/],
    ["sem saldo nenhum (ERR-20)", extratoBom.filter((l) => !l.includes("saldo")), /^LEITURA_SEM_SALDO_PARA_CONFERIR: /],
    ["sem lancamento (ERR-21)", ["BANCO ALFA", "1 saldo 1000", "2 saldo 1000"], /^LEITURA_SEM_LANCAMENTO: /],
  ];
  for (const [nome, linhas, motivo] of casos) {
    it(nome, async () => {
      const ai = fakeAi([]);
      const { h, info } = roteador([parserFalso("alfa-pdf", "Alfa", "BANCO ALFA")], [linhas.join("\n")], ai);
      const txs = await h.parse(pdfRaw);
      expect(txs).toEqual([]); // nenhuma transacao do parser entra no resultado
      expect(ai.chamadas).toBe(1);
      expect(info()?.kind).toBe("ai");
      expect(info()?.reason).toMatch(motivo);
    });
  }
});

describe("FA-10 — PDF sem camada de texto (ERR-15)", () => {
  it("texto vazio: a IA le, e o motivo traz LEITURA_PDF_SEM_TEXTO (AC-30)", async () => {
    const ai = fakeAi([]);
    const { h, info } = roteador(PARSERS_PDF, ["", "  "], ai);
    await h.parse(pdfRaw);
    expect(ai.chamadas).toBe(1);
    expect(info()?.kind).toBe("ai");
    expect(info()?.reason).toMatch(new RegExp(`^${CODIGO_PDF_SEM_TEXTO}: `));
  });

  it("extrator que falha conta como PDF sem texto", async () => {
    const ai = fakeAi([]);
    let info: StrategyInfo | undefined;
    const h = new HybridStatementParser({
      ai,
      pdfText: { extractPages: async () => Promise.reject(new Error("sem texto")) },
      onStrategy: (i) => (info = i),
      logger: silencioso(),
    });
    await h.parse(pdfRaw);
    expect(ai.chamadas).toBe(1);
    expect(info?.reason).toBe(
      textoRecusa({
        codigo: CODIGO_PDF_SEM_TEXTO,
        mensagem: "O PDF não tem texto legível. A IA leu o arquivo como imagem.",
      }),
    );
  });
});

describe("registro padrao (PARSERS_PDF)", () => {
  it("traz o PagBank; os ids sao unicos", () => {
    const ids = PARSERS_PDF.map((p) => p.id);
    expect(ids).toContain(PAGBANK_PARSER_ID);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("o PagBank real casa so com a assinatura dele e e provado", async () => {
    const casaram = PARSERS_PDF.filter((p) => p.reconhece(pagbankPages)).map((p) => p.id);
    expect(casaram).toEqual([PAGBANK_PARSER_ID]);
    const { h, info } = roteador(PARSERS_PDF, pagbankPages);
    expect((await h.parse(pdfRaw)).length).toBe(22);
    expect(info()?.label).toBe("Leitura direta (PagBank · PDF)");
    expect(info()?.nivel).toBe("provada");
  });

  it("AC-29 (sintetico): 'PAGSEGURO INTERNET' na contraparte da Stone e 'PagSeguro' na descricao do iFood nao caem no PagBank", async () => {
    const stone = [
      "Extrato de conta corrente",
      "Dados da conta",
      "Stone Instituição de Pagamento S.A.",
      "DATA TIPO DESCRIÇÃO VALOR SALDO CONTRAPARTE",
      "05/08/26 Entrada Pix recebido R$ 10,00 R$ 10,00",
      "PAGSEGURO INTERNET",
    ].join("\n");
    const ifood = [
      "Extrato da Conta Digital iFood",
      "Data Movimentação Descrição da movimentação Valor",
      "05/08/2026 Transferência Pix recebido PagSeguro Internet R$ 10,00",
    ].join("\n");
    for (const texto of [stone, ifood]) {
      const casaram = PARSERS_PDF.filter((p) => p.reconhece([texto])).map((p) => p.id);
      expect(casaram).not.toContain(PAGBANK_PARSER_ID);
      expect(casaram.length).toBeLessThanOrEqual(1);
      const { h, info } = roteador(PARSERS_PDF, [texto], fakeAi([]));
      await h.parse(pdfRaw);
      expect(info()?.parserId).not.toBe(PAGBANK_PARSER_ID);
    }
  });

  it("AC-31 (PagBank): duas leituras iguais e a leitura provada vence com a IA fora do ar", async () => {
    const aiQuebrada: StatementParser = {
      id: "ai",
      canParse: () => true,
      parse: async () => {
        throw new Error("provedor fora do ar");
      },
    };
    const ler = async () => {
      let info: StrategyInfo | undefined;
      const h = new HybridStatementParser({
        ai: aiQuebrada,
        pdfText: extractor(pagbankPages),
        onStrategy: (i) => (info = i),
        logger: silencioso(),
      });
      return { txs: await h.parse(pdfRaw), info: info! };
    };
    const a = await ler();
    const b = await ler();
    expect(a.txs).toEqual(b.txs);
    expect(a.info.evidencia).toEqual(b.info.evidencia);
    expect(a.info.kind).toBe("deterministic");
    expect(a.txs.length).toBe(22);
  });
});

describe("conta do extrato — o mesmo banco com ou sem acento (accountRef)", () => {
  it("'Itaú' e 'Itau' dao o mesmo prefixo; iFood entra na lista", () => {
    expect(shortInstitution("Itaú Unibanco S.A.")).toBe("itau");
    expect(shortInstitution("ITAÚ")).toBe("itau");
    expect(shortInstitution("Itau Unibanco")).toBe("itau");
    expect(shortInstitution("iFood Pago Instituição de Pagamento")).toBe("ifood");
    expect(shortInstitution("Conta Digital iFood")).toBe("ifood");
    expect(accountRefFor("Itaú Unibanco", "12345-6").id).toBe("itau-123456");
  });

  it("os prefixos que ja existiam nao mudam", () => {
    expect(shortInstitution("PagSeguro Internet S/A")).toBe("pagseguro");
    expect(shortInstitution("Stone Instituição de Pagamento S.A.")).toBe("stone");
    expect(shortInstitution("")).toBe("conta");
  });
});

/* ── AC-21 a AC-32 pelo roteador, com as 4 fixtures reais (T1) ─────────── */

const fixture = (nome: string): string[] =>
  JSON.parse(readFileSync(join(here, "fixtures", `${nome}_pages.json`), "utf-8"));

const FIXTURES = {
  pagbank7: { id: "pagbank-pdf", banco: "PagBank", paginas: 7, lancamentos: 130 },
  ifood: { id: "ifood-pdf", banco: "iFood", paginas: 4, lancamentos: 57 },
  stone: { id: "stone-pdf", banco: "Stone", paginas: 65, lancamentos: 898 },
  itau: { id: "itau-pdf", banco: "Itaú", paginas: 8, lancamentos: 218 },
} as const;
type NomeFixture = keyof typeof FIXTURES;

/** A prova que o parser do registro devolve para estas paginas. */
function provaDoRegistro(pages: string[]) {
  const casaram = PARSERS_PDF.filter((p) => p.reconhece(pages));
  expect(casaram).toHaveLength(1);
  return casaram[0].ler(pages).prova;
}

/** Uma transacao sentinela da IA: prova que o resultado veio dela, inteiro. */
const txIa: Transaction = {
  date: d(1),
  description: "lido pela IA",
  direction: "credit",
  amount: Money.fromCents(100),
  account: { id: "ia-1", label: "IA" },
  sourceOrder: 0,
  rawLine: "lido pela IA",
};

/** Le pelo roteador padrao com IA falsa. Prova fechada → sem IA. */
async function lerPeloRoteador(pages: string[]) {
  const ai = fakeAi([txIa]);
  const { h, info } = roteador(PARSERS_PDF, pages, ai);
  const txs = await h.parse(pdfRaw);
  return { txs, ai, info: info()! };
}

/** Espera a leitura direta provada do banco, sem chamada a IA. */
async function esperaProvada(nome: NomeFixture) {
  const f = FIXTURES[nome];
  const pages = fixture(nome);
  expect(pages).toHaveLength(f.paginas);
  const r = await lerPeloRoteador(pages);
  expect(r.ai.chamadas).toBe(0);
  expect(r.info.kind).toBe("deterministic");
  expect(r.info.parserId).toBe(f.id);
  expect(r.info.label).toBe(`Leitura direta (${f.banco} · PDF)`);
  expect(r.info.nivel).toBe("provada");
  expect(r.info.reason).toBeUndefined();
  expect(r.txs).toHaveLength(f.lancamentos);
  expect(r.txs).not.toContainEqual(txIa);
  const prova = provaDoRegistro(pages);
  expect(prova.prova.status).toBe("fechada");
  expect(prova.prova.divergencias).toBe(0);
  expect(prova.prova.linhasNaoLidas).toBe(0);
  expect(prova.prova.foraDoPeriodo).toBe(0);
  expect(prova.prova.somaLancamentos).toBe(prova.prova.saldoFinalCalculado - prova.prova.saldoInicialCalculado);
  expect(r.info.evidencia?.join(" ")).toContain(`${prova.prova.elosConferidos} elo(s)`);
  return { ...r, pages, prova };
}

/** Espera a recusa da leitura direta: a IA le o arquivo inteiro. */
async function esperaRecusa(pages: string[], codigo: string) {
  const r = await lerPeloRoteador(pages);
  expect(r.ai.chamadas).toBe(1);
  expect(r.info.kind).toBe("ai");
  expect(r.txs).toEqual([txIa]); // nenhuma transacao do parser entra no resultado
  expect(r.info.reason?.startsWith(`${codigo}: `)).toBe(true);
  return r;
}

function semLinhas(pages: string[], tira: (l: string) => boolean): string[] {
  let tirou = 0;
  const out = pages.map((p) =>
    p
      .split("\n")
      .filter((l) => {
        if (tira(l)) {
          tirou++;
          return false;
        }
        return true;
      })
      .join("\n"),
  );
  expect(tirou).toBeGreaterThan(0);
  return out;
}

describe("UC-04 fluxo principal pelo roteador (AC-21 a AC-24)", () => {
  it("cada fixture casa com uma assinatura so, a do proprio banco", () => {
    for (const nome of [...Object.keys(FIXTURES), "pagbank"]) {
      const casaram = PARSERS_PDF.filter((p) => p.reconhece(fixture(nome))).map((p) => p.id);
      const esperado = nome === "pagbank" ? PAGBANK_PARSER_ID : FIXTURES[nome as NomeFixture].id;
      expect(casaram, nome).toEqual([esperado]);
    }
  });

  it("AC-21: PagBank de 7 paginas — 130 lancamentos, 74 dias conferidos", async () => {
    const { prova } = await esperaProvada("pagbank7");
    expect(prova.ordem).toBe("crescente");
    expect(prova.quantidadeLancamentos).toBe(130);
    expect(prova.prova.elosConferidos).toBe(74);
  });

  it("AC-22: iFood — 57 lancamentos, 25 elos, saldo final R$ 253,54 = declarado", async () => {
    const { prova } = await esperaProvada("ifood");
    expect(prova.ordem).toBe("decrescente");
    expect(prova.prova.elosConferidos).toBe(25);
    expect(prova.prova.saldoFinalCalculado).toBe(25354);
    expect(prova.prova.saldoFinalDeclarado).toBe(25354);
    expect(prova.prova.saldoInicialCalculado).toBe(0);
    expect(prova.prova.somaLancamentos).toBe(25354);
    expect(prova.prova.declaradoConfere).toBe(true);
  });

  it("AC-23: Stone — 898 lancamentos em 850 grupos, soma -R$ 119,99, descricao das linhas vizinhas", async () => {
    const { prova, txs } = await esperaProvada("stone");
    expect(prova.ordem).toBe("decrescente");
    expect(prova.prova.elosConferidos).toBe(849); // 850 grupos → 849 elos, 0 rupturas
    expect(prova.prova.somaLancamentos).toBe(-11999);
    expect(txs.every((t) => t.description.trim().length > 0)).toBe(true);
    // ano com 2 digitos vira 20aa
    expect(txs.every((t) => t.date.year >= 2000)).toBe(true);
  });

  it("AC-24: Itau — 218 lancamentos, 52 elos, saldo anterior R$ 0,00 e final R$ 377,03 = declarados", async () => {
    const { prova } = await esperaProvada("itau");
    expect(prova.ordem).toBe("decrescente");
    expect(prova.prova.elosConferidos).toBe(52);
    expect(prova.prova.saldoInicialDeclarado).toBe(0);
    expect(prova.prova.saldoFinalDeclarado).toBe(37703);
    expect(prova.prova.saldoFinalCalculado).toBe(37703);
    expect(prova.prova.declaradoConfere).toBe(true);
  });
});

describe("UC-04 fluxos alternativos pelo roteador (AC-25 a AC-32)", () => {
  it("AC-25: layout sem parser — a IA le, kind ai, sem motivo", async () => {
    const r = await lerPeloRoteador(["Banco Desconhecido S.A.\nExtrato mensal\n01/08/2026 Pix R$ 10,00"]);
    expect(r.ai.chamadas).toBe(1);
    expect(r.info.kind).toBe("ai");
    expect(r.info.reason).toBeUndefined();
    expect(r.txs).toEqual([txIa]);
  });

  it("AC-26: Itau sem uma linha de lancamento — ERR-16 com o dia", async () => {
    const pages = semLinhas(fixture("itau"), (l) => l.includes("-900,00"));
    const r = await esperaRecusa(pages, "LEITURA_CADEIA_DIVERGENTE");
    expect(r.info.reason).toContain("23/11/2026");
    expect(provaDoRegistro(pages).prova.status).toBe("aberta");
  });

  it("AC-27: Stone com linha desconhecida na tabela — ERR-17 com a linha", async () => {
    const estranha = "LINHA DESCONHECIDA NO MEIO DA TABELA";
    const pages = fixture("stone").map((p, i) => {
      if (i !== 0) return p;
      const ls = p.split("\n");
      const k = ls.findIndex((l) => l.includes("29/11/26 Saída - R$ 100,00 R$ 197,32"));
      expect(k).toBeGreaterThanOrEqual(0);
      return [...ls.slice(0, k + 1), estranha, ...ls.slice(k + 1)].join("\n");
    });
    const r = await esperaRecusa(pages, "LEITURA_LINHA_NAO_LIDA");
    expect(r.info.reason).toContain(estranha);
  });

  it("AC-28: iFood com saldo final do cabecalho trocado — ERR-19 com calculado e declarado", async () => {
    const pages = fixture("ifood").map((p) =>
      p.replace(
        "Saldo disponível no final do período selecionado: R$ 253,54",
        "Saldo disponível no final do período selecionado: R$ 263,54",
      ),
    );
    const r = await esperaRecusa(pages, "LEITURA_SALDO_DECLARADO_DIVERGENTE");
    expect(r.info.reason).toContain("R$ 253,54");
    expect(r.info.reason).toContain("R$ 263,54");
  });

  it("AC-29 (a): Stone com 'PAGSEGURO INTERNET' na contraparte e reconhecida como Stone e provada", async () => {
    const pages = fixture("stone");
    expect(pages.join("\n")).toContain("PAGSEGURO INTERNET");
    const { info } = await esperaProvada("stone");
    expect(info.parserId).not.toBe(PAGBANK_PARSER_ID);
  });

  it("AC-29 (b): iFood com 'PagSeguro' numa descricao e reconhecido como iFood e provado", async () => {
    const pages = fixture("ifood").map((p) =>
      p.replace("13/11/2026 Pix Pix enviado -R$ 170,00", "13/11/2026 Pix Pix enviado PagSeguro Internet -R$ 170,00"),
    );
    expect(pages.join("\n")).toContain("PagSeguro Internet");
    expect(PARSERS_PDF.filter((p) => p.reconhece(pages)).map((p) => p.id)).toEqual(["ifood-pdf"]);
    const r = await lerPeloRoteador(pages);
    expect(r.ai.chamadas).toBe(0);
    expect(r.info.parserId).toBe("ifood-pdf");
    expect(r.info.nivel).toBe("provada");
    expect(r.txs).toHaveLength(57);
    expect(r.txs.some((t) => t.description.includes("PagSeguro"))).toBe(true);
  });

  it("AC-29: texto com duas assinaturas de cabecalho reais — ERR-23", async () => {
    const ifood = fixture("ifood");
    const stone = fixture("stone");
    const pages = [`${ifood[0]}\n${stone[0]}`, ...ifood.slice(1), ...stone.slice(1)];
    const casaram = PARSERS_PDF.filter((p) => p.reconhece(pages)).map((p) => p.banco);
    expect(casaram.length).toBeGreaterThan(1);
    const r = await esperaRecusa(pages, "LEITURA_ASSINATURA_AMBIGUA");
    for (const banco of casaram) expect(r.info.reason).toContain(banco);
  });

  it("AC-30: PDF sem camada de texto — ERR-15, a IA le o PDF", async () => {
    const r = await lerPeloRoteador(["", "   "]);
    expect(r.ai.chamadas).toBe(1);
    expect(r.info.kind).toBe("ai");
    expect(r.info.reason).toBe(
      "LEITURA_PDF_SEM_TEXTO: O PDF não tem texto legível. A IA leu o arquivo como imagem.",
    );
  });

  it("AC-31: cada fixture lida duas vezes da o mesmo resultado, e a provada vence com a IA fora do ar", async () => {
    const aiQuebrada: StatementParser = {
      id: "ai",
      canParse: () => true,
      parse: async () => {
        throw new Error("provedor fora do ar");
      },
    };
    for (const nome of Object.keys(FIXTURES) as NomeFixture[]) {
      const pages = fixture(nome);
      const ler = async () => {
        let info: StrategyInfo | undefined;
        const h = new HybridStatementParser({
          ai: aiQuebrada,
          pdfText: extractor(pages),
          onStrategy: (i) => (info = i),
          logger: silencioso(),
        });
        return { txs: await h.parse(pdfRaw), info: info! };
      };
      const a = await ler();
      const b = await ler();
      expect(a.txs, nome).toEqual(b.txs);
      expect(a.info.evidencia, nome).toEqual(b.info.evidencia);
      expect(provaDoRegistro(pages)).toEqual(provaDoRegistro(pages));
      expect(a.info.kind, nome).toBe("deterministic");
      expect(a.info.parserId, nome).toBe(FIXTURES[nome].id);
      expect(a.txs, nome).toHaveLength(FIXTURES[nome].lancamentos);
    }
  });

  it("AC-32: PagBank sem nenhuma linha 'Saldo do dia' — ERR-20, a IA le", async () => {
    const pages = semLinhas(fixture("pagbank7"), (l) => /saldo do dia/i.test(l));
    await esperaRecusa(pages, "LEITURA_SEM_SALDO_PARA_CONFERIR");
  });
});
