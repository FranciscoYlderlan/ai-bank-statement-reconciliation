import { describe, it, expect } from "vitest";
import { MemoryLedger } from "../src/adapters/repo/memoryLedger";
import { loadMonthView, monthTotal } from "../src/application/monthTotals";
import { Money } from "../src/domain/money";
import {
  HistoricoError,
  StatementRecord,
  StatementRecordInput,
} from "../src/domain/statementRecord";

function rec(over: Partial<StatementRecordInput> = {}): StatementRecordInput {
  return {
    banco: "pagbank",
    conta: "123",
    contaRotulo: "PagBank - Conta 123",
    competencia: "2026-07",
    periodoInicio: "2026-07-01",
    periodoFim: "2026-07-31",
    totalEntradaCentavos: 100000,
    totalSaidaCentavos: 0,
    quantidadeLancamentos: 5,
    hashArquivo: "1".repeat(64),
    nomeArquivo: "pagbank.pdf",
    estrategiaLeitura: "pagbank-pdf",
    importadoEm: "2026-08-01T10:00:00-03:00",
    ...over,
  };
}

const KEY_PAGBANK = { banco: "pagbank", conta: "123", competencia: "2026-07" };

describe("total do mes (UC-03, RN-05)", () => {
  it("AC-17: duas contas, PagBank ja substituida; entradas do mes R$ 1.500,00 e duas linhas", async () => {
    const repo = new MemoryLedger();
    // PagBank 123: primeira importacao com R$ 700,00, depois substituida por R$ 1.000,00
    await repo.saveRecords([rec({ totalEntradaCentavos: 70000 })], { replaceKeys: [] });
    await repo.saveRecords(
      [rec({ hashArquivo: "2".repeat(64), importadoEm: "2026-08-05T10:00:00-03:00" })],
      { replaceKeys: [KEY_PAGBANK] },
    );
    // Stone 456: R$ 500,00
    await repo.saveRecords(
      [
        rec({
          banco: "stone",
          conta: "456",
          contaRotulo: "Stone - Conta 456",
          totalEntradaCentavos: 50000,
          hashArquivo: "3".repeat(64),
          nomeArquivo: "stone.pdf",
        }),
      ],
      { replaceKeys: [] },
    );
    // outra competencia nao entra
    await repo.saveRecords([rec({ competencia: "2026-06", periodoInicio: "2026-06-01", periodoFim: "2026-06-30", hashArquivo: "4".repeat(64) })], {
      replaceKeys: [],
    });

    const view = await loadMonthView(repo);
    expect(view.competencias).toEqual(["2026-07", "2026-06"]);
    expect(view.selecionada).toBe("2026-07");
    expect(view.registros).toHaveLength(2);
    expect(view.registros.find((r) => r.banco === "pagbank")?.substituidoEm).not.toBeNull();
    expect(view.total).toEqual({
      competencia: "2026-07",
      totalEntradaCentavos: 150000,
      totalSaidaCentavos: 0,
      liquidoCentavos: 150000,
      registros: 2,
    });
    expect(Money.fromCents(view.total!.totalEntradaCentavos).format()).toBe("R$ 1.500,00");
  });

  it("escolher outra competencia abre a dela (UC-03 passo 4)", async () => {
    const repo = new MemoryLedger();
    await repo.saveRecords([rec()], { replaceKeys: [] });
    await repo.saveRecords([rec({ competencia: "2026-06", periodoInicio: "2026-06-01", periodoFim: "2026-06-30", totalSaidaCentavos: 2500, hashArquivo: "4".repeat(64) })], {
      replaceKeys: [],
    });
    const view = await loadMonthView(repo, "2026-06");
    expect(view.selecionada).toBe("2026-06");
    expect(view.total).toMatchObject({ totalEntradaCentavos: 100000, totalSaidaCentavos: 2500, liquidoCentavos: 97500 });
  });

  it("historico vazio: nada selecionado (FA-05, AC-18)", async () => {
    const view = await loadMonthView(new MemoryLedger());
    expect(view).toEqual({ competencias: [], selecionada: null, total: null, registros: [] });
  });

  it("historico nao abre: ERR-09 (FE-11, AC-19)", async () => {
    const repo = new MemoryLedger();
    repo.failOnRead = true;
    await expect(loadMonthView(repo)).rejects.toMatchObject({ code: "HISTORICO_INDISPONIVEL" });
  });

  it("nunca soma dois registros da mesma chave: ERR-14", () => {
    const r: StatementRecord = { ...rec(), id: 1, substituidoEm: null, totaisAnteriores: null };
    expect(() => monthTotal("2026-07", [r, { ...r, id: 2 }])).toThrow(HistoricoError);
  });
});
