import { describe, it, expect } from "vitest";
import {
  HistoricoError,
  HistoricoErrorCode,
  StatementRecordInput,
  validateStatementRecord,
  liquidoCentavos,
  previousTotalsOf,
  statementKeyString,
  sameStatementKey,
  isValidCompetencia,
} from "../src/domain/statementRecord";
import { fileHash } from "../src/domain/fileHash";

const HASH_A = "a".repeat(64);

/** Registro valido de AC-05 (PagBank, conta 123, 2026-07). */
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
    hashArquivo: HASH_A,
    nomeArquivo: "extrato-julho.pdf",
    estrategiaLeitura: "pagbank-pdf",
    importadoEm: "2026-08-14T09:00:00-03:00",
    ...over,
  };
}

function codeOf(fn: () => unknown): HistoricoErrorCode | "sem erro" {
  try {
    fn();
    return "sem erro";
  } catch (e) {
    if (e instanceof HistoricoError) return e.code;
    throw e;
  }
}

const invalido = (over: Partial<StatementRecordInput>) =>
  codeOf(() => validateStatementRecord(rec(over)));

describe("ENT-02 — registro valido", () => {
  it("aceita o registro de AC-05 e o devolve sem mudar", () => {
    const r = rec();
    expect(validateStatementRecord(r)).toBe(r);
  });

  it("aceita totais zero, um so dia e estrategia ausente", () => {
    expect(
      invalido({
        totalEntradaCentavos: 0,
        totalSaidaCentavos: 0,
        periodoInicio: "2026-07-15",
        periodoFim: "2026-07-15",
        estrategiaLeitura: undefined,
      }),
    ).toBe("sem erro");
  });

  it("aceita os limites de faixa: banco de 40, conta de 30, ano 2000 e 2100", () => {
    expect(invalido({ banco: "a".repeat(40) })).toBe("sem erro");
    expect(invalido({ conta: "9".repeat(30) })).toBe("sem erro");
    expect(
      invalido({ competencia: "2000-01", periodoInicio: "2000-01-01", periodoFim: "2000-01-31" }),
    ).toBe("sem erro");
    expect(
      invalido({ competencia: "2100-12", periodoInicio: "2100-12-01", periodoFim: "2100-12-31" }),
    ).toBe("sem erro");
  });
});

describe("ENT-02 — banco (ERR-08)", () => {
  it.each([
    ["vazio", ""],
    ["valor padrao 'conta'", "conta"],
    ["mais de 40 caracteres", "a".repeat(41)],
    ["fora do kebab-case", "Pag Bank"],
    ["com acento", "itaú"],
  ])("%s -> EXTRATO_SEM_CONTA", (_n, banco) => {
    expect(invalido({ banco })).toBe("EXTRATO_SEM_CONTA");
  });
});

describe("ENT-02 — conta (ERR-08)", () => {
  it.each([
    ["vazia", ""],
    ["com letras", "12a3"],
    ["com hifen", "123-4"],
    ["mais de 30 caracteres", "1".repeat(31)],
  ])("%s -> EXTRATO_SEM_CONTA", (_n, conta) => {
    expect(invalido({ conta })).toBe("EXTRATO_SEM_CONTA");
  });
});

describe("ENT-02 — competencia (ERR-10, AC-12)", () => {
  it.each([
    ["mes 13 (AC-12)", "2026-13"],
    ["mes 00", "2026-00"],
    ["ano 1999", "1999-12"],
    ["ano 2101", "2101-01"],
    ["sem zero a esquerda", "2026-7"],
    ["formato MM/AAAA", "07/2026"],
    ["vazia", ""],
  ])("%s -> COMPETENCIA_INVALIDA", (_n, competencia) => {
    expect(invalido({ competencia })).toBe("COMPETENCIA_INVALIDA");
  });

  it("isValidCompetencia segue a mesma regra", () => {
    expect(isValidCompetencia("2026-07")).toBe(true);
    expect(isValidCompetencia("2026-13")).toBe(false);
  });
});

describe("ENT-02 — periodoInicio e periodoFim (ERR-11, AC-13)", () => {
  it("inicio depois do fim (AC-13: 2026-07-20 a 2026-07-05)", () => {
    expect(invalido({ periodoInicio: "2026-07-20", periodoFim: "2026-07-05" })).toBe(
      "PERIODO_INVALIDO",
    );
  });

  it.each([
    ["periodoInicio no mes anterior", { periodoInicio: "2026-06-30" }],
    ["periodoInicio no mes seguinte", { periodoInicio: "2026-08-01", periodoFim: "2026-08-02" }],
    ["periodoFim no mes seguinte", { periodoFim: "2026-08-01" }],
    ["periodoFim no mes anterior", { periodoInicio: "2026-06-01", periodoFim: "2026-06-30" }],
    ["periodoInicio fora do formato", { periodoInicio: "01/07/2026" }],
    ["periodoFim dia inexistente", { periodoFim: "2026-07-32" }],
    ["31 de junho nao existe", {
      competencia: "2026-06",
      periodoInicio: "2026-06-01",
      periodoFim: "2026-06-31",
    }],
  ])("%s -> PERIODO_INVALIDO", (_n, over) => {
    expect(invalido(over)).toBe("PERIODO_INVALIDO");
  });
});

describe("ENT-02 — totais e quantidade (ERR-12, AC-14)", () => {
  it.each([
    ["totalEntradaCentavos -1 (AC-14)", { totalEntradaCentavos: -1 }],
    ["totalEntradaCentavos nao inteiro", { totalEntradaCentavos: 10.5 }],
    ["totalEntradaCentavos NaN", { totalEntradaCentavos: Number.NaN }],
    ["totalSaidaCentavos negativo", { totalSaidaCentavos: -100 }],
    ["totalSaidaCentavos nao inteiro", { totalSaidaCentavos: 0.1 }],
    ["quantidadeLancamentos zero", { quantidadeLancamentos: 0 }],
    ["quantidadeLancamentos negativa", { quantidadeLancamentos: -3 }],
    ["quantidadeLancamentos nao inteira", { quantidadeLancamentos: 1.5 }],
    ["totalEntradaCentavos 2^53+2 (acima do inteiro seguro)", { totalEntradaCentavos: 2 ** 53 + 2 }],
    ["totalEntradaCentavos 1e20", { totalEntradaCentavos: 1e20 }],
    ["totalSaidaCentavos 2^53+2", { totalSaidaCentavos: 2 ** 53 + 2 }],
    ["totalSaidaCentavos 1e20", { totalSaidaCentavos: 1e20 }],
    ["totalSaidaCentavos Infinity", { totalSaidaCentavos: Number.POSITIVE_INFINITY }],
    ["quantidadeLancamentos 2^53+2", { quantidadeLancamentos: 2 ** 53 + 2 }],
    ["quantidadeLancamentos 1e20", { quantidadeLancamentos: 1e20 }],
  ])("%s -> TOTAL_INVALIDO", (_n, over) => {
    expect(invalido(over)).toBe("TOTAL_INVALIDO");
  });
});

describe("ENT-02 — hashArquivo (ERR-13, AC-15)", () => {
  it.each([
    ["10 caracteres (AC-15)", "abcdef0123"],
    ["63 caracteres", "a".repeat(63)],
    ["65 caracteres", "a".repeat(65)],
    ["maiusculo", "A".repeat(64)],
    ["nao hexadecimal", "g".repeat(64)],
    ["vazio", ""],
  ])("%s -> HASH_INVALIDO", (_n, hashArquivo) => {
    expect(invalido({ hashArquivo })).toBe("HASH_INVALIDO");
  });
});

describe("ENT-02 — contaRotulo e nomeArquivo (ERR-24)", () => {
  it("aceita os limites: rotulo de 1 e 120, nome de 1 e 255", () => {
    expect(invalido({ contaRotulo: "x" })).toBe("sem erro");
    expect(invalido({ contaRotulo: "x".repeat(120) })).toBe("sem erro");
    expect(invalido({ nomeArquivo: "a" })).toBe("sem erro");
    expect(invalido({ nomeArquivo: "a".repeat(251) + ".pdf" })).toBe("sem erro");
  });

  it.each([
    ["contaRotulo vazio", { contaRotulo: "" }],
    ["contaRotulo com 121 caracteres", { contaRotulo: "x".repeat(121) }],
    ["contaRotulo ausente", { contaRotulo: undefined as unknown as string }],
    ["nomeArquivo vazio", { nomeArquivo: "" }],
    ["nomeArquivo com 256 caracteres", { nomeArquivo: "a".repeat(252) + ".pdf" }],
    ["nomeArquivo com barra", { nomeArquivo: "pasta/extrato.pdf" }],
    ["nomeArquivo com contrabarra", { nomeArquivo: "C:\\extratos\\extrato.pdf" }],
    ["nomeArquivo ausente", { nomeArquivo: undefined as unknown as string }],
  ])("%s -> REGISTRO_TEXTO_INVALIDO", (_n, over) => {
    expect(invalido(over)).toBe("REGISTRO_TEXTO_INVALIDO");
  });
});

describe("ENT-02 — importadoEm e substituidoEm (ERR-25)", () => {
  it.each([
    ["fuso -03:00", "2026-08-14T09:00:00-03:00"],
    ["Z com milissegundos (Date.toISOString)", "2026-08-14T12:00:00.000Z"],
    ["sem segundos", "2026-08-14T09:00+05:30"],
  ])("importadoEm %s -> sem erro", (_n, importadoEm) => {
    expect(invalido({ importadoEm })).toBe("sem erro");
  });

  it.each([
    ["sem fuso", "2026-08-14T09:00:00"],
    ["so a data", "2026-08-14"],
    ["formato brasileiro", "14/08/2026 09:00"],
    ["dia inexistente", "2026-02-30T09:00:00Z"],
    ["hora 24", "2026-08-14T24:00:00Z"],
    ["minuto 60", "2026-08-14T09:60:00Z"],
    ["fuso sem dois pontos", "2026-08-14T09:00:00-0300"],
    ["vazio", ""],
  ])("importadoEm %s -> REGISTRO_DATA_INVALIDA", (_n, importadoEm) => {
    expect(invalido({ importadoEm })).toBe("REGISTRO_DATA_INVALIDA");
  });

  it("substituidoEm nulo ou valido passa; fora do ISO com fuso -> REGISTRO_DATA_INVALIDA", () => {
    const comSub = (substituidoEm: string | null) =>
      codeOf(() => validateStatementRecord({ ...rec(), substituidoEm }));
    expect(comSub(null)).toBe("sem erro");
    expect(comSub("2026-09-01T08:00:00-03:00")).toBe("sem erro");
    expect(comSub("2026-09-01T08:00:00")).toBe("REGISTRO_DATA_INVALIDA");
    expect(comSub("ontem")).toBe("REGISTRO_DATA_INVALIDA");
  });
});

describe("ENT-02 — derivados e chave", () => {
  it("liquidoCentavos = entradas - saidas", () => {
    expect(liquidoCentavos(rec())).toBe(75000);
    expect(liquidoCentavos(rec({ totalEntradaCentavos: 0, totalSaidaCentavos: 500 }))).toBe(-500);
  });

  it("previousTotalsOf guarda entradas, saidas, liquido, quantidade e hash", () => {
    expect(previousTotalsOf(rec())).toEqual({
      totalEntradaCentavos: 100000,
      totalSaidaCentavos: 25000,
      liquidoCentavos: 75000,
      quantidadeLancamentos: 12,
      hashArquivo: HASH_A,
    });
  });

  it("chave = banco + conta + competencia", () => {
    expect(statementKeyString(rec())).toBe("pagbank|123|2026-07");
    expect(sameStatementKey(rec(), rec({ hashArquivo: "b".repeat(64) }))).toBe(true);
    expect(sameStatementKey(rec(), rec({ conta: "456" }))).toBe(false);
  });

  it("HistoricoError carrega o codigo", () => {
    const e = new HistoricoError("REGISTRO_DUPLICADO", "x");
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe("REGISTRO_DUPLICADO");
    expect(e.name).toBe("HistoricoError");
  });
});

describe("fileHash — SHA-256 dos bytes (ERR-13)", () => {
  it("mesmo conteudo -> mesmo hash de 64 hexadecimais minusculos", async () => {
    const a = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 0, 255, 10]);
    const b = new Uint8Array(Array.from(a)); // outra instancia, mesmos bytes
    const ha = await fileHash(a);
    const hb = await fileHash(b);
    expect(ha).toBe(hb);
    expect(ha).toMatch(/^[0-9a-f]{64}$/);
  });

  it("bate com o vetor conhecido do SHA-256 ('abc' e vazio)", async () => {
    expect(await fileHash(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await fileHash(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("um byte diferente -> hash diferente", async () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([1, 2, 4]);
    expect(await fileHash(a)).not.toBe(await fileHash(b));
  });

  it("o hash calculado passa na validacao de ENT-02", async () => {
    const h = await fileHash(new Uint8Array([9, 9, 9]));
    expect(invalido({ hashArquivo: h })).toBe("sem erro");
  });
});
