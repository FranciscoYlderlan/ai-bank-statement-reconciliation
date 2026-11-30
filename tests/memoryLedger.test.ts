import { describe, it, expect, beforeEach } from "vitest";
import { MemoryLedger } from "../src/adapters/repo/memoryLedger";
import { StatementHistoryRepository } from "../src/application/ports";
import {
  HistoricoError,
  HistoricoErrorCode,
  StatementRecordInput,
} from "../src/domain/statementRecord";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);

/** Registro de AC-05: PagBank, conta 123, 2026-07. */
function rec(over: Partial<StatementRecordInput> = {}): StatementRecordInput {
  return {
    banco: "pagbank",
    conta: "123",
    contaRotulo: "PagBank - Conta 123",
    competencia: "2026-07",
    periodoInicio: "2026-07-01",
    periodoFim: "2026-07-31",
    totalEntradaCentavos: 100000,
    totalSaidaCentavos: 25000,
    quantidadeLancamentos: 12,
    hashArquivo: H1,
    nomeArquivo: "extrato-julho.pdf",
    estrategiaLeitura: "pagbank-pdf",
    importadoEm: "2026-08-01T10:00:00-03:00",
    ...over,
  };
}

const KEY = { banco: "pagbank", conta: "123", competencia: "2026-07" };

async function codeOf(p: Promise<unknown>): Promise<HistoricoErrorCode | "sem erro"> {
  try {
    await p;
    return "sem erro";
  } catch (e) {
    if (e instanceof HistoricoError) return e.code;
    throw e;
  }
}

/**
 * Roteiro da porta `StatementHistoryRepository`. Escrito como funcao para que o
 * mesmo roteiro rode sobre o `SqliteLedger` (T2).
 */
function historyContract(name: string, make: () => Promise<StatementHistoryRepository>) {
  describe(`${name} — StatementHistoryRepository`, () => {
    let repo: StatementHistoryRepository;
    beforeEach(async () => {
      repo = await make();
    });

    it("historico vazio: nenhuma competencia, nenhum registro", async () => {
      expect(await repo.listCompetences()).toEqual([]);
      expect(await repo.findRecords([KEY])).toEqual([]);
      expect(await repo.findByFileHash(H1)).toEqual([]);
    });

    it("AC-05: grava um registro e o le de volta pela chave e pelo hash", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [] });
      const [r] = await repo.findRecords([KEY]);
      expect(r).toMatchObject({ ...rec(), substituidoEm: null, totaisAnteriores: null });
      expect(r.id).toBeGreaterThanOrEqual(1);
      expect((await repo.findByFileHash(H1)).map((x) => x.id)).toEqual([r.id]);
    });

    it("arquivo com dois meses: dois registros com o mesmo hash", async () => {
      await repo.saveRecords(
        [
          rec(),
          rec({ competencia: "2026-08", periodoInicio: "2026-08-01", periodoFim: "2026-08-10" }),
        ],
        { replaceKeys: [] },
      );
      expect((await repo.findByFileHash(H1)).map((r) => r.competencia)).toEqual([
        "2026-07",
        "2026-08",
      ]);
    });

    it("AC-16: chave existente fora de replaceKeys -> ERR-14 e nada muda", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [] });
      const antes = await repo.findRecords([KEY]);
      const outraConta = rec({ conta: "999", hashArquivo: H2 });
      const mesmaChave = rec({ hashArquivo: H2, totalEntradaCentavos: 5 });
      expect(
        await codeOf(repo.saveRecords([outraConta, mesmaChave], { replaceKeys: [] })),
      ).toBe("REGISTRO_DUPLICADO");
      // nada gravado: nem a chave nova do mesmo lote
      expect(await repo.findRecords([KEY])).toEqual(antes);
      expect(await repo.findRecords([{ ...KEY, conta: "999" }])).toEqual([]);
      expect(await repo.findByFileHash(H2)).toEqual([]);
    });

    it("chave repetida no mesmo lote -> ERR-14 e nada gravado", async () => {
      expect(
        await codeOf(repo.saveRecords([rec(), rec({ hashArquivo: H2 })], { replaceKeys: [] })),
      ).toBe("REGISTRO_DUPLICADO");
      expect(await repo.listCompetences()).toEqual([]);
    });

    it("AC-06: substituir mantem um registro so, com os valores novos, substituidoEm e a versao antiga", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [] });
      const [original] = await repo.findRecords([KEY]);
      const novo = rec({
        hashArquivo: H2,
        nomeArquivo: "extrato-julho-v2.pdf",
        totalEntradaCentavos: 120000,
        totalSaidaCentavos: 30000,
        quantidadeLancamentos: 15,
        importadoEm: "2026-08-20T10:00:00-03:00",
      });
      await repo.saveRecords([novo], { replaceKeys: [KEY] });

      const lista = await repo.listByCompetence("2026-07");
      expect(lista).toHaveLength(1);
      const [r] = lista;
      expect(r.id).toBe(original.id);
      expect(r.totalEntradaCentavos).toBe(120000);
      expect(r.hashArquivo).toBe(H2);
      expect(r.substituidoEm).toBe("2026-08-20T10:00:00-03:00");
      expect(r.importadoEm).toBe(original.importadoEm);
      expect(r.totaisAnteriores).toEqual([
        {
          totalEntradaCentavos: 100000,
          totalSaidaCentavos: 25000,
          liquidoCentavos: 75000,
          quantidadeLancamentos: 12,
          hashArquivo: H1,
        },
      ]);
      expect(await repo.findByFileHash(H1)).toEqual([]);
    });

    it("cada substituicao acrescenta a versao que saiu", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [] });
      await repo.saveRecords([rec({ hashArquivo: H2 })], { replaceKeys: [KEY] });
      await repo.saveRecords([rec({ hashArquivo: H3 })], { replaceKeys: [KEY] });
      const [r] = await repo.findRecords([KEY]);
      expect(r.totaisAnteriores?.map((t) => t.hashArquivo)).toEqual([H1, H2]);
    });

    it("replaceKeys com chave que nao existe: so insere", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [KEY] });
      const [r] = await repo.findRecords([KEY]);
      expect(r.substituidoEm).toBeNull();
      expect(r.totaisAnteriores).toBeNull();
    });

    it.each<[string, Partial<StatementRecordInput>, HistoricoErrorCode]>([
      ["AC-12 competencia 2026-13", { competencia: "2026-13" }, "COMPETENCIA_INVALIDA"],
      [
        "AC-13 periodo invertido",
        { periodoInicio: "2026-07-20", periodoFim: "2026-07-05" },
        "PERIODO_INVALIDO",
      ],
      ["AC-14 entradas -1", { totalEntradaCentavos: -1 }, "TOTAL_INVALIDO"],
      ["AC-15 hash de 10 caracteres", { hashArquivo: "abcdef0123" }, "HASH_INVALIDO"],
      ["sem conta", { conta: "" }, "EXTRATO_SEM_CONTA"],
    ])("%s -> erro e nada gravado, nem os validos do lote", async (_n, over, code) => {
      const valido = rec({ conta: "777" });
      expect(await codeOf(repo.saveRecords([valido, rec(over)], { replaceKeys: [] }))).toBe(code);
      expect(await repo.listCompetences()).toEqual([]);
    });

    it("listCompetences: da mais recente para a mais antiga, sem repetir", async () => {
      await repo.saveRecords(
        [
          rec({ competencia: "2026-05", periodoInicio: "2026-05-01", periodoFim: "2026-05-31" }),
          rec(),
          rec({ conta: "456", banco: "stone" }),
          rec({ competencia: "2025-12", periodoInicio: "2025-12-01", periodoFim: "2025-12-31" }),
        ],
        { replaceKeys: [] },
      );
      expect(await repo.listCompetences()).toEqual(["2026-07", "2026-05", "2025-12"]);
    });

    it("AC-17 (dados): duas contas em 2026-07, PagBank substituida, um registro por conta", async () => {
      await repo.saveRecords(
        [
          rec({ totalEntradaCentavos: 80000 }),
          rec({ banco: "stone", conta: "456", totalEntradaCentavos: 50000, hashArquivo: H3 }),
        ],
        { replaceKeys: [] },
      );
      await repo.saveRecords([rec({ totalEntradaCentavos: 100000, hashArquivo: H2 })], {
        replaceKeys: [KEY],
      });
      const lista = await repo.listByCompetence("2026-07");
      expect(lista.map((r) => `${r.banco}-${r.conta}`)).toEqual(["pagbank-123", "stone-456"]);
      expect(lista.reduce((s, r) => s + r.totalEntradaCentavos, 0)).toBe(150000);
    });

    it("findRecords devolve so as chaves que existem", async () => {
      await repo.saveRecords([rec()], { replaceKeys: [] });
      const r = await repo.findRecords([KEY, { ...KEY, conta: "999" }, KEY]);
      expect(r).toHaveLength(1);
    });
  });
}

historyContract("MemoryLedger", async () => new MemoryLedger());

describe("MemoryLedger — especifico do fake", () => {
  it("failOnSave -> ERR-07 e nada gravado (AC-09 no fake)", async () => {
    const l = new MemoryLedger();
    l.failOnSave = true;
    expect(await codeOf(l.saveRecords([rec()], { replaceKeys: [] }))).toBe(
      "HISTORICO_FALHA_GRAVAR",
    );
    l.failOnSave = false;
    expect(await l.listCompetences()).toEqual([]);
  });

  it("failOnRead -> ERR-09 em toda leitura (AC-11 e AC-19 no fake)", async () => {
    const l = new MemoryLedger();
    l.failOnRead = true;
    for (const p of [
      l.findRecords([KEY]),
      l.findByFileHash(H1),
      l.listCompetences(),
      l.listByCompetence("2026-07"),
    ]) {
      expect(await codeOf(p)).toBe("HISTORICO_INDISPONIVEL");
    }
  });

  it("o registro devolvido e uma copia: mudar fora nao muda o historico", async () => {
    const l = new MemoryLedger();
    await l.saveRecords([rec()], { replaceKeys: [] });
    await l.saveRecords([rec({ hashArquivo: H2 })], { replaceKeys: [KEY] });
    const [r] = await l.findRecords([KEY]);
    r.totalEntradaCentavos = 1;
    r.totaisAnteriores![0].hashArquivo = "x";
    const [de_novo] = await l.findRecords([KEY]);
    expect(de_novo.totalEntradaCentavos).toBe(100000);
    expect(de_novo.totaisAnteriores![0].hashArquivo).toBe(H1);
  });

  it("dedup de lancamentos continua como antes (knownHashes / appendLedger)", async () => {
    const l = new MemoryLedger();
    await l.appendLedger([
      {
        competenceKey: "2026-07",
        hash: "h",
        dateIso: "2026-07-01",
        description: "x",
        direction: "credit",
        amountCents: 1,
        category: null,
        account: "pagbank-123",
      },
    ]);
    expect(await l.knownHashes({ year: 2026, month: 7 })).toEqual(new Set(["h"]));
    expect(await l.knownHashes({ year: 2026, month: 8 })).toEqual(new Set());
    expect(l.entries).toHaveLength(1);
  });
});
