import { describe, it, expect } from "vitest";
import { MemoryLedger } from "../src/adapters/repo/memoryLedger";
import { H1, H2, KEY, codeOf, historyContract, rec } from "./support/historyContract";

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
