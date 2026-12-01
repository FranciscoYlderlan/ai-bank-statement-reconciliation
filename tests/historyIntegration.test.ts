import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  HistoryHooks,
  ReconcileResult,
  commitHistory,
  prepareHistory,
  reconcile,
} from "../src/ui/engine";
import { MemoryLedger } from "../src/adapters/repo/memoryLedger";
import { StatementHistoryRepository } from "../src/application/ports";
import { HistoryConflict, HistoryDecision } from "../src/application/statementHistory";
import { HistoricoError } from "../src/domain/statementRecord";
import { accountRefFor } from "../src/domain/accountRef";
import { Money } from "../src/domain/money";
import { AccountRef, Transaction } from "../src/domain/transaction";
import { createHistoryOpener, historyPageLoader, agoraIsoComFuso } from "../src/ui/historyLedger";
import {
  HISTORICO_MENSAGENS,
  codigoDoHistorico,
  mensagemDoHistorico,
  podeTentarDeNovo,
} from "../src/ui/historyMessages";

/**
 * T7 — integracao do historico no motor (UC-02): o fluxo inteiro do
 * `reconcile`, com o CSV da Stone (leitura direta, sem IA) e o `MemoryLedger`
 * como historico.
 */

const CSV = new Uint8Array(readFileSync("tests/fixtures/stone_extrato.csv"));
/** o mesmo extrato sem o lancamento mais recente: mesma conta e mes, outro total. */
const CSV_MENOR = (() => {
  const linhas = new TextDecoder().decode(CSV).split("\n");
  linhas.splice(1, 1);
  return new TextEncoder().encode(linhas.join("\n"));
})();

const AGORA = "2026-09-02T10:00:00-03:00";

function hooks(
  repo: StatementHistoryRepository,
  over: Partial<HistoryHooks> = {},
): HistoryHooks & { decidir: ReturnType<typeof vi.fn>; informar: ReturnType<typeof vi.fn> } {
  const decidir = vi.fn(async (_c: HistoryConflict[]): Promise<HistoryDecision> => "substituir");
  const informar = vi.fn(async () => null);
  return {
    open: async () => repo,
    decidirReimportacao: decidir,
    informarContas: informar,
    agora: () => AGORA,
    ...over,
    decidir,
    informar,
  };
}

async function conciliar(bytes: Uint8Array, h: HistoryHooks, fileName = "stone_extrato.csv"): Promise<ReconcileResult> {
  return reconcile({
    fileBytes: bytes,
    fileName,
    xlsxBytes: null,
    aiConfig: { provider: "openai", model: "gpt-4o", supportsDocument: true },
    validarComIa: false,
    historico: h,
  });
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("reconcile com historico (UC-02)", () => {
  it("AC-05: historico vazio -> um registro com o hash e o selo 'registrado'", async () => {
    const repo = new MemoryLedger();
    const h = hooks(repo);
    const res = await conciliar(CSV, h);
    expect(res.kind).toBe("concluido");
    if (res.kind !== "concluido") return;
    expect(h.decidir).not.toHaveBeenCalled();
    expect(res.historico?.kind).toBe("registrado");
    const regs = await repo.listByCompetence("2026-08");
    expect(regs).toHaveLength(1);
    expect(regs[0].hashArquivo).toMatch(/^[0-9a-f]{64}$/);
    expect(regs[0].banco).toBe("stone");
    expect(regs[0].quantidadeLancamentos).toBe(res.parsedCount);
    expect(regs[0].importadoEm).toBe(AGORA);
    expect(regs[0].substituidoEm).toBeNull();
    if (res.historico?.kind === "registrado") {
      expect(res.historico.totais.map((t) => t.competencia)).toEqual(["2026-08"]);
      expect(res.historico.totais[0].totalEntradaCentavos).toBe(regs[0].totalEntradaCentavos);
    }
    // a planilha foi gerada
    expect((await res.serialize()).length).toBeGreaterThan(0);
  }, 60000);

  it("importStatement segue com um MemoryLedger proprio da execucao (dedup igual a hoje)", async () => {
    const repo = new MemoryLedger();
    // o historico nao pode receber o dedup de lancamentos
    repo.appendLedger = async () => {
      throw new Error("o historico nao e o ledger de dedup");
    };
    repo.knownHashes = async () => {
      throw new Error("o historico nao e o ledger de dedup");
    };
    const res = await conciliar(CSV, hooks(repo));
    expect(res.kind).toBe("concluido");
    if (res.kind === "concluido") expect(res.report.totals.novos).toBe(res.parsedCount);
  }, 60000);

  it("AC-08: mesmo arquivo -> para com o aviso, sem dialogo e sem gravar", async () => {
    const repo = new MemoryLedger();
    await conciliar(CSV, hooks(repo));
    const antes = await repo.listByCompetence("2026-08");
    const h = hooks(repo);
    const save = vi.spyOn(repo, "saveRecords");
    const res = await conciliar(CSV, h);
    expect(res.kind).toBe("mesmo-arquivo");
    if (res.kind === "mesmo-arquivo") {
      expect(res.aviso).toBe("Este arquivo já foi importado em 02/09/2026");
    }
    expect(h.decidir).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(await repo.listByCompetence("2026-08")).toEqual(antes);
  }, 60000);

  it("AC-06: outra versao do mes + 'Substituir' -> um registro so, valores novos e substituidoEm", async () => {
    const repo = new MemoryLedger();
    await conciliar(CSV, hooks(repo));
    const [antes] = await repo.listByCompetence("2026-08");
    const h = hooks(repo, { agora: () => "2026-09-03T11:00:00-03:00" });
    const res = await conciliar(CSV_MENOR, h);
    expect(h.decidir).toHaveBeenCalledTimes(1);
    const conflitos = h.decidir.mock.calls[0][0] as HistoryConflict[];
    expect(conflitos).toHaveLength(1);
    expect(conflitos[0].registrado.totalEntradaCentavos).toBe(antes.totalEntradaCentavos);
    expect(conflitos[0].novo.totalEntradaCentavos).toBe(antes.totalEntradaCentavos - 16100);
    expect(res.kind).toBe("concluido");
    if (res.kind === "concluido") expect(res.historico?.kind).toBe("substituido");
    const regs = await repo.listByCompetence("2026-08");
    expect(regs).toHaveLength(1);
    expect(regs[0].totalEntradaCentavos).toBe(antes.totalEntradaCentavos - 16100);
    expect(regs[0].substituidoEm).not.toBeNull();
  }, 60000);

  it("AC-07: 'Cancelar' -> nada gravado e nenhuma planilha", async () => {
    const repo = new MemoryLedger();
    await conciliar(CSV, hooks(repo));
    const antes = await repo.listByCompetence("2026-08");
    const save = vi.spyOn(repo, "saveRecords");
    const h = hooks(repo, { decidirReimportacao: async () => "cancelar" });
    const res = await conciliar(CSV_MENOR, h);
    expect(res).toEqual({ kind: "cancelado" });
    expect(save).not.toHaveBeenCalled();
    expect(await repo.listByCompetence("2026-08")).toEqual(antes);
  }, 60000);

  it("AC-09: ERR-07 -> planilha gerada, selo com 'Tentar de novo' que grava so o historico", async () => {
    const repo = new MemoryLedger();
    const real = repo.saveRecords.bind(repo);
    let falhar = true;
    const save = vi.spyOn(repo, "saveRecords").mockImplementation(async (r, o) => {
      if (falhar) throw new HistoricoError("HISTORICO_FALHA_GRAVAR", "disco cheio");
      return real(r, o);
    });
    const res = await conciliar(CSV, hooks(repo));
    expect(res.kind).toBe("concluido");
    if (res.kind !== "concluido") return;
    expect(res.historico).toEqual({
      kind: "erro",
      code: "HISTORICO_FALHA_GRAVAR",
      message: HISTORICO_MENSAGENS.HISTORICO_FALHA_GRAVAR,
      podeTentarDeNovo: true,
    });
    expect(await repo.listCompetences()).toEqual([]);
    expect((await res.serialize()).length).toBeGreaterThan(0);

    // o retry nao consulta de novo nem gera a planilha: so grava
    const find = vi.spyOn(repo, "findRecords");
    const byHash = vi.spyOn(repo, "findByFileHash");
    falhar = false;
    const novo = await res.retryHistorico!();
    expect(novo.kind).toBe("registrado");
    expect(save).toHaveBeenCalledTimes(2);
    expect(find).not.toHaveBeenCalled();
    expect(byHash).not.toHaveBeenCalled();
    expect(await repo.listCompetences()).toEqual(["2026-08"]);
  }, 60000);

  it("AC-11: historico nao abre -> ERR-09 sobe e nada e gravado", async () => {
    const h = hooks(new MemoryLedger(), {
      open: async () => {
        throw new HistoricoError("HISTORICO_INDISPONIVEL", "nao abriu");
      },
    });
    const err = await conciliar(CSV, h).catch((e) => e);
    expect(err).toBeInstanceOf(HistoricoError);
    expect(mensagemDoHistorico(err)).toBe(HISTORICO_MENSAGENS.HISTORICO_INDISPONIVEL);
  }, 60000);

  it("sem historico na execucao, o selo fica vazio (como antes)", async () => {
    const res = await reconcile({
      fileBytes: CSV,
      fileName: "stone_extrato.csv",
      xlsxBytes: null,
      aiConfig: { provider: "openai", model: "gpt-4o", supportsDocument: true },
      validarComIa: false,
    });
    expect(res.kind).toBe("concluido");
    if (res.kind === "concluido") {
      expect(res.historico).toBeNull();
      expect(res.retryHistorico).toBeNull();
    }
  }, 60000);
});

/* ── prepareHistory e commitHistory, sem o motor ───────────────────────── */

let ordem = 0;
function tx(date: string, direction: "credit" | "debit", cents: number, account: AccountRef): Transaction {
  const [y, m, d] = date.split("-").map(Number);
  return {
    date: { year: y, month: m, day: d },
    description: `lancamento ${ordem}`,
    direction,
    amount: Money.fromCents(cents),
    account,
    sourceOrder: ordem++,
    rawLine: "",
  };
}

const SEM_CONTA = accountRefFor("", "");
const BYTES = new TextEncoder().encode("extrato sem conta");

describe("FA-11: extrato sem conta (ERR-08)", () => {
  it("AC-10: pede banco e conta com a mensagem de ERR-08 e grava com a conta digitada", async () => {
    const repo = new MemoryLedger();
    const informar = vi.fn(async (_p: unknown, _m: string) => ({
      [SEM_CONTA.id]: { banco: "pagbank", conta: "123" },
    }));
    const h = hooks(repo, { informarContas: informar });
    const prep = await prepareHistory(h, {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, SEM_CONTA)],
    });
    expect(informar).toHaveBeenCalledTimes(1);
    expect(informar.mock.calls[0][1]).toBe(HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA);
    expect(prep.kind).toBe("seguir");
    if (prep.kind !== "seguir") return;
    const out = await commitHistory(h.open, prep.plan, prep.decisao);
    expect(out.kind).toBe("registrado");
    const [r] = await repo.listByCompetence("2026-07");
    expect([r.banco, r.conta]).toEqual(["pagbank", "123"]);
  });

  it("banco digitado fora do formato: pergunta de novo", async () => {
    const informar = vi
      .fn()
      .mockResolvedValueOnce({ [SEM_CONTA.id]: { banco: "Pag Bank!", conta: "123" } })
      .mockResolvedValueOnce({ [SEM_CONTA.id]: { banco: "pagbank", conta: "123" } });
    const prep = await prepareHistory(hooks(new MemoryLedger(), { informarContas: informar }), {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, SEM_CONTA)],
    });
    expect(informar).toHaveBeenCalledTimes(2);
    expect(informar.mock.calls[1][0][0].accountId).toBe(SEM_CONTA.id);
    expect(prep.kind).toBe("seguir");
  });

  it("B2: conta de 31 algarismos abre o pedido; cancelar = nada gravado", async () => {
    const repo = new MemoryLedger();
    const longa = accountRefFor("PagBank", "1".repeat(31));
    const h = hooks(repo);
    const prep = await prepareHistory(h, {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, longa)],
    });
    expect(h.informar).toHaveBeenCalledTimes(1);
    expect(h.informar.mock.calls[0][1]).toBe(HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA);
    expect(prep).toEqual({ kind: "cancelado" });
    expect(await repo.listCompetences()).toEqual([]);
  });

  it("B2: banco com nome acima de 40 caracteres abre o pedido; com a conta corrigida, segue", async () => {
    const repo = new MemoryLedger();
    const longo = accountRefFor("Banco " + "muito longo ".repeat(5), "123");
    const informar = vi.fn(async (_p: unknown, _m: string) => ({
      [longo.id]: { banco: "banco-longo", conta: "123" },
    }));
    const prep = await prepareHistory(hooks(repo, { informarContas: informar }), {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, longo)],
    });
    expect(informar).toHaveBeenCalledTimes(1);
    expect(prep.kind).toBe("seguir");
    const cancelado = await prepareHistory(hooks(repo), {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, longo)],
    });
    expect(cancelado).toEqual({ kind: "cancelado" });
    expect(await repo.listCompetences()).toEqual([]);
  });

  it("desistir do pedido de conta cancela: nada gravado", async () => {
    const prep = await prepareHistory(hooks(new MemoryLedger()), {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("2026-07-02", "credit", 1000, SEM_CONTA)],
    });
    expect(prep).toEqual({ kind: "cancelado" });
  });
});

describe("prepareHistory e commitHistory", () => {
  const PAGBANK = accountRefFor("PagBank", "123");

  it("FE-06: competencia fora da faixa (ERR-10) segue sem historico e sem 'Tentar de novo'", async () => {
    const repo = new MemoryLedger();
    const open = vi.fn(async () => repo);
    const prep = await prepareHistory(hooks(repo, { open }), {
      bytes: BYTES,
      fileName: "extrato.csv",
      transactions: [tx("1999-07-02", "credit", 1000, PAGBANK)],
    });
    expect(prep).toEqual({
      kind: "seguir-com-erro",
      outcome: {
        kind: "erro",
        code: "COMPETENCIA_INVALIDA",
        message: HISTORICO_MENSAGENS.COMPETENCIA_INVALIDA,
        podeTentarDeNovo: false,
      },
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("FE-10 / ERR-14: chave existente sem a decisao do diálogo nao grava", async () => {
    const repo = new MemoryLedger();
    const h = hooks(repo);
    const t = [tx("2026-07-02", "credit", 1000, PAGBANK)];
    const p1 = await prepareHistory(h, { bytes: BYTES, fileName: "a.csv", transactions: t });
    if (p1.kind === "seguir") await commitHistory(h.open, p1.plan);
    const p2 = await prepareHistory(h, {
      bytes: new TextEncoder().encode("outro arquivo"),
      fileName: "b.csv",
      transactions: [tx("2026-07-03", "credit", 2000, PAGBANK)],
    });
    expect(p2.kind).toBe("seguir");
    if (p2.kind !== "seguir") return;
    const out = await commitHistory(h.open, p2.plan /* sem decisao */);
    expect(out).toMatchObject({ kind: "erro", code: "REGISTRO_DUPLICADO", podeTentarDeNovo: false });
    const [r] = await repo.listByCompetence("2026-07");
    expect(r.totalEntradaCentavos).toBe(1000);
  });

  it("chave nova gravada entre a consulta e a gravacao: ERR-14 no selo (FE-10)", async () => {
    const repo = new MemoryLedger();
    const h = hooks(repo);
    const t = [tx("2026-07-02", "credit", 1000, PAGBANK)];
    const p = await prepareHistory(h, { bytes: BYTES, fileName: "a.csv", transactions: t });
    if (p.kind !== "seguir") throw new Error("esperava seguir");
    const outro = await prepareHistory(h, {
      bytes: new TextEncoder().encode("concorrente"),
      fileName: "c.csv",
      transactions: [tx("2026-07-05", "credit", 500, PAGBANK)],
    });
    if (outro.kind === "seguir") await commitHistory(h.open, outro.plan);
    const out = await commitHistory(h.open, p.plan);
    expect(out).toMatchObject({ kind: "erro", code: "REGISTRO_DUPLICADO" });
  });
});

describe("historyLedger", () => {
  it("navegador: MemoryLedger da sessao, com aviso, sempre o mesmo", async () => {
    const warn = vi.fn();
    const open = createHistoryOpener({ tauri: () => false, logger: { warn } });
    const a = await open();
    expect(a).toBeInstanceOf(MemoryLedger);
    expect(await open()).toBe(a);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("Tauri: abertura que falha vira ERR-09 e a proxima chamada tenta de novo (AC-11)", async () => {
    const repo = new MemoryLedger();
    const openSqlite = vi.fn().mockRejectedValueOnce(new Error("disk I/O")).mockResolvedValueOnce(repo);
    const open = createHistoryOpener({ tauri: () => true, openSqlite });
    const err = await open().catch((e) => e);
    expect(err).toBeInstanceOf(HistoricoError);
    expect((err as HistoricoError).code).toBe("HISTORICO_INDISPONIVEL");
    expect(await open()).toBe(repo);
    expect(await open()).toBe(repo);
    expect(openSqlite).toHaveBeenCalledTimes(2);
  });

  it("carga da tela: total do mes ja somado; vazio sem registro (AC-18)", async () => {
    const repo = new MemoryLedger();
    const load = historyPageLoader(async () => repo);
    expect((await load()).competencias).toEqual([]);
    const h = hooks(repo);
    const p = await prepareHistory(h, {
      bytes: BYTES,
      fileName: "a.csv",
      transactions: [tx("2026-07-02", "credit", 100000, accountRefFor("PagBank", "123"))],
    });
    if (p.kind === "seguir") await commitHistory(h.open, p.plan);
    const p2 = await prepareHistory(h, {
      bytes: new TextEncoder().encode("stone"),
      fileName: "b.csv",
      transactions: [tx("2026-07-02", "credit", 50000, accountRefFor("Stone", "456"))],
    });
    if (p2.kind === "seguir") await commitHistory(h.open, p2.plan);
    const page = await load();
    expect(page.competencia).toBe("2026-07");
    expect(page.registros).toHaveLength(2);
    expect(page.total.entradaCentavos).toBe(150000);
  });

  it("agoraIsoComFuso: ISO 8601 com offset", () => {
    expect(agoraIsoComFuso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  });
});

describe("historyMessages", () => {
  it("cada codigo tem a mensagem do contrato; so ERR-07 tenta de novo", () => {
    for (const code of Object.keys(HISTORICO_MENSAGENS) as (keyof typeof HISTORICO_MENSAGENS)[]) {
      expect(codigoDoHistorico({ code })).toBe(code);
      expect(podeTentarDeNovo(code)).toBe(code === "HISTORICO_FALHA_GRAVAR");
    }
    expect(new Set(Object.values(HISTORICO_MENSAGENS)).size).toBe(Object.keys(HISTORICO_MENSAGENS).length);
    expect(HISTORICO_MENSAGENS.REGISTRO_TEXTO_INVALIDO).toBe(
      "O nome da conta ou do arquivo veio inválido. O histórico não foi alterado.",
    );
    expect(HISTORICO_MENSAGENS.REGISTRO_DATA_INVALIDA).toBe(
      "A data da importação veio inválida. O histórico não foi alterado.",
    );
  });

  it("erro desconhecido vira ERR-09", () => {
    expect(mensagemDoHistorico(new Error("x"))).toBe(HISTORICO_MENSAGENS.HISTORICO_INDISPONIVEL);
  });
});
