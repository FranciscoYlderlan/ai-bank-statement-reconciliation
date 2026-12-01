import { describe, it, expect, beforeEach } from "vitest";
import { MemoryLedger } from "../src/adapters/repo/memoryLedger";
import {
  accountKeyOf,
  buildStatementRecords,
  commitStatementHistory,
  planStatementHistory,
  BuildRecordsInput,
} from "../src/application/statementHistory";
import { accountRefFor } from "../src/domain/accountRef";
import { Money } from "../src/domain/money";
import { AccountRef, Transaction } from "../src/domain/transaction";
import { HistoricoError, HistoricoErrorCode } from "../src/domain/statementRecord";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

const PAGBANK = accountRefFor("PagBank", "123");
const STONE = accountRefFor("Stone", "456");
const SEM_CONTA = accountRefFor("", ""); // { id: "conta" }

let order = 0;
function tx(
  date: string,
  direction: "credit" | "debit",
  cents: number,
  account: AccountRef = PAGBANK,
): Transaction {
  const [y, m, d] = date.split("-").map(Number);
  return {
    date: { year: y, month: m, day: d },
    description: `lancamento ${order}`,
    direction,
    amount: Money.fromCents(cents),
    account,
    sourceOrder: order++,
    rawLine: "",
  };
}

function input(transactions: Transaction[], over: Partial<BuildRecordsInput> = {}): BuildRecordsInput {
  return {
    transactions,
    fileName: "C:\\extratos\\extrato-julho.pdf",
    fileHash: H1,
    strategy: "pagbank-pdf",
    importedAt: "2026-08-01T10:00:00-03:00",
    ...over,
  };
}

/** Extrato de AC-05: PagBank 123, so 2026-07. */
const julho = () => [
  tx("2026-07-03", "credit", 60000),
  tx("2026-07-10", "debit", 15000),
  tx("2026-07-28", "credit", 40000),
];

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<HistoricoErrorCode | "sem erro"> {
  try {
    if (typeof p === "function") p();
    else await p;
    return "sem erro";
  } catch (e) {
    if (e instanceof HistoricoError) return e.code;
    throw e;
  }
}

async function importar(
  repo: MemoryLedger,
  txs: Transaction[],
  over: Partial<BuildRecordsInput> = {},
  decisao?: "substituir" | "cancelar",
) {
  const inp = input(txs, over);
  const built = buildStatementRecords(inp);
  const plan = await planStatementHistory(repo, inp.fileHash, built);
  return { plan, commit: await commitStatementHistory(repo, plan, decisao) };
}

describe("accountKeyOf", () => {
  it("le banco e conta do AccountRef.id", () => {
    expect(accountKeyOf("pagbank-123")).toEqual({ banco: "pagbank", conta: "123" });
    expect(accountKeyOf("mercado-pago-77")).toEqual({ banco: "mercado-pago", conta: "77" });
  });
  it("sem numero ou banco padrao: null (ERR-08)", () => {
    expect(accountKeyOf("pagbank")).toBeNull();
    expect(accountKeyOf("conta")).toBeNull();
    expect(accountKeyOf("conta-123")).toBeNull();
  });
});

describe("buildStatementRecords", () => {
  it("um registro com periodo, totais, quantidade e hash do extrato (AC-05)", () => {
    const { records, pendencias } = buildStatementRecords(input(julho()));
    expect(pendencias).toEqual([]);
    expect(records).toEqual([
      {
        banco: "pagbank",
        conta: "123",
        contaRotulo: "PagBank - Conta 123",
        competencia: "2026-07",
        periodoInicio: "2026-07-03",
        periodoFim: "2026-07-28",
        totalEntradaCentavos: 100000,
        totalSaidaCentavos: 15000,
        quantidadeLancamentos: 3,
        hashArquivo: H1,
        nomeArquivo: "extrato-julho.pdf",
        estrategiaLeitura: "pagbank-pdf",
        importadoEm: "2026-08-01T10:00:00-03:00",
      },
    ]);
  });

  it("arquivo com dois meses gera dois registros com o mesmo hash", () => {
    const { records } = buildStatementRecords(
      input([...julho(), tx("2026-08-02", "debit", 5000), tx("2026-08-05", "credit", 7000)]),
    );
    expect(records.map((r) => r.competencia)).toEqual(["2026-07", "2026-08"]);
    expect(records.every((r) => r.hashArquivo === H1)).toBe(true);
    expect(records[1]).toMatchObject({
      periodoInicio: "2026-08-02",
      periodoFim: "2026-08-05",
      totalEntradaCentavos: 7000,
      totalSaidaCentavos: 5000,
      quantidadeLancamentos: 2,
    });
  });

  it("arquivo com duas contas gera um registro por conta", () => {
    const { records } = buildStatementRecords(
      input([...julho(), tx("2026-07-04", "credit", 50000, STONE)]),
    );
    expect(records.map((r) => `${r.banco}-${r.conta}-${r.competencia}`)).toEqual([
      "pagbank-123-2026-07",
      "stone-456-2026-07",
    ]);
  });

  it("conta sem numero da ERR-08 so para ela; as outras seguem (FA-11)", () => {
    const { records, pendencias } = buildStatementRecords(
      input([...julho(), tx("2026-07-04", "credit", 900, SEM_CONTA)]),
    );
    expect(records.map((r) => r.banco)).toEqual(["pagbank"]);
    expect(pendencias).toEqual([
      { code: "EXTRATO_SEM_CONTA", accountId: "conta", accountLabel: "Conta", competencias: ["2026-07"] },
    ]);
  });

  it("conta informada pelo usuario resolve a pendencia (FA-11)", () => {
    const { records, pendencias } = buildStatementRecords(
      input([tx("2026-07-04", "credit", 900, SEM_CONTA)], {
        accountOverrides: { conta: { banco: "nubank", conta: "999" } },
      }),
    );
    expect(pendencias).toEqual([]);
    expect(records[0]).toMatchObject({ banco: "nubank", conta: "999", totalEntradaCentavos: 900 });
  });

  it("conta digitada invalida: ERR-08", async () => {
    const code = await codeOf(() =>
      buildStatementRecords(
        input([tx("2026-07-04", "credit", 900, SEM_CONTA)], {
          accountOverrides: { conta: { banco: "nubank", conta: "abc" } },
        }),
      ),
    );
    expect(code).toBe("EXTRATO_SEM_CONTA");
  });

  it("hash fora do formato: ERR-13", async () => {
    expect(await codeOf(() => buildStatementRecords(input(julho(), { fileHash: "abc" })))).toBe(
      "HASH_INVALIDO",
    );
  });

  it("competencia fora da faixa: ERR-10", async () => {
    expect(await codeOf(() => buildStatementRecords(input([tx("1999-07-01", "credit", 1)])))).toBe(
      "COMPETENCIA_INVALIDA",
    );
  });
});

describe("planStatementHistory e commitStatementHistory", () => {
  let repo: MemoryLedger;
  beforeEach(async () => {
    repo = new MemoryLedger();
  });

  it("historico vazio: grava um registro por chave (AC-05)", async () => {
    const { plan, commit } = await importar(repo, julho());
    expect(plan).toMatchObject({ kind: "gravar", conflitos: [], pendencias: [] });
    expect(commit).toEqual({
      kind: "gravado",
      inseridos: [{ banco: "pagbank", conta: "123", competencia: "2026-07" }],
      substituidos: [],
    });
    const [r] = await repo.listByCompetence("2026-07");
    expect(r).toMatchObject({ totalEntradaCentavos: 100000, hashArquivo: H1, substituidoEm: null });
  });

  it("outro arquivo da mesma chave: conflito com registrado e novo; substituir grava com substituidoEm e totaisAnteriores (AC-06)", async () => {
    await importar(repo, julho());
    const novos = [tx("2026-07-05", "credit", 120000), tx("2026-07-20", "debit", 30000)];
    const { plan, commit } = await importar(
      repo,
      novos,
      { fileHash: H2, importedAt: "2026-08-10T09:00:00-03:00" },
      "substituir",
    );
    if (plan.kind !== "gravar") throw new Error("esperava plano de gravar");
    expect(plan.conflitos).toHaveLength(1);
    expect(plan.conflitos[0].registrado.totalEntradaCentavos).toBe(100000);
    expect(plan.conflitos[0].novo.totalEntradaCentavos).toBe(120000);
    expect(commit).toMatchObject({ kind: "gravado", substituidos: [{ banco: "pagbank" }] });

    const regs = await repo.listByCompetence("2026-07");
    expect(regs).toHaveLength(1);
    expect(regs[0]).toMatchObject({
      totalEntradaCentavos: 120000,
      totalSaidaCentavos: 30000,
      hashArquivo: H2,
      substituidoEm: "2026-08-10T09:00:00-03:00",
      totaisAnteriores: [
        {
          totalEntradaCentavos: 100000,
          totalSaidaCentavos: 15000,
          liquidoCentavos: 85000,
          quantidadeLancamentos: 3,
          hashArquivo: H1,
        },
      ],
    });
  });

  it("cancelar nao grava nada, nem as chaves novas do mesmo arquivo (AC-07)", async () => {
    await importar(repo, julho());
    const antes = await repo.listByCompetence("2026-07");
    const { commit } = await importar(
      repo,
      [tx("2026-07-05", "credit", 120000), tx("2026-07-06", "credit", 50000, STONE)],
      { fileHash: H2 },
      "cancelar",
    );
    expect(commit).toEqual({ kind: "cancelado" });
    expect(await repo.listByCompetence("2026-07")).toEqual(antes);
  });

  it("conflito sem decisao: nao grava (ERR-14)", async () => {
    await importar(repo, julho());
    const antes = await repo.listByCompetence("2026-07");
    const code = await codeOf(importar(repo, [tx("2026-07-05", "credit", 1)], { fileHash: H2 }));
    expect(code).toBe("REGISTRO_DUPLICADO");
    expect(await repo.listByCompetence("2026-07")).toEqual(antes);
  });

  it("mesmo hash: nao grava e devolve o aviso com a data (AC-08)", async () => {
    await importar(repo, julho());
    const { plan, commit } = await importar(
      repo,
      julho(),
      { importedAt: "2026-09-15T08:00:00-03:00" },
      "substituir",
    );
    expect(plan).toMatchObject({ kind: "mesmo-arquivo", importadoEmData: "01/08/2026" });
    expect(commit).toEqual({ kind: "mesmo-arquivo", aviso: "Este arquivo já foi importado em 01/08/2026" });
    const [r] = await repo.listByCompetence("2026-07");
    expect(r.substituidoEm).toBeNull();
    expect(r.importadoEm).toBe("2026-08-01T10:00:00-03:00");
  });

  it("mesmo hash de um arquivo que substituiu: a data e a da substituicao", async () => {
    await importar(repo, julho());
    await importar(repo, [tx("2026-07-05", "credit", 1)], {
      fileHash: H2,
      importedAt: "2026-08-10T09:00:00-03:00",
    }, "substituir");
    const { plan } = await importar(repo, [tx("2026-07-05", "credit", 1)], { fileHash: H2 });
    expect(plan).toMatchObject({ kind: "mesmo-arquivo", importadoEmData: "10/08/2026" });
  });

  it("conta sem numero: ERR-08 antes de gravar; nada gravado; com a conta digitada, grava (AC-10)", async () => {
    const txs = [...julho(), tx("2026-07-04", "credit", 900, SEM_CONTA)];
    const code = await codeOf(importar(repo, txs));
    expect(code).toBe("EXTRATO_SEM_CONTA");
    expect(await repo.listCompetences()).toEqual([]);

    await importar(repo, txs, { accountOverrides: { conta: { banco: "nubank", conta: "999" } } });
    const regs = await repo.listByCompetence("2026-07");
    expect(regs.map((r) => `${r.banco}-${r.conta}`)).toEqual(["nubank-999", "pagbank-123"]);
  });

  it("falha de gravacao: ERR-07 e historico sem mudanca (AC-09)", async () => {
    repo.failOnSave = true;
    expect(await codeOf(importar(repo, julho()))).toBe("HISTORICO_FALHA_GRAVAR");
    repo.failOnSave = false;
    expect(await repo.listCompetences()).toEqual([]);
  });

  it("historico nao abre: ERR-09 no plano (AC-11)", async () => {
    repo.failOnRead = true;
    const inp = input(julho());
    const code = await codeOf(planStatementHistory(repo, H1, buildStatementRecords(inp)));
    expect(code).toBe("HISTORICO_INDISPONIVEL");
  });
});
