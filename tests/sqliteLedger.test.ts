import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SqliteLedger, SqlExecutor, migrate, toInt } from "../src/adapters/repo/sqliteLedger";
import { LATEST_SCHEMA_VERSION } from "../src/adapters/repo/sqliteSchema";
import { TauriSqlExecutor, HISTORICO_DB } from "../src/adapters/tauri/tauriSqlExecutor";
import { SqlJsExecutor } from "./support/sqlJsExecutor";
import { H1, H2, KEY, codeOf, historyContract, rec } from "./support/historyContract";

// O mesmo roteiro do MemoryLedger, agora sobre SQLite (sql.js).
historyContract("SqliteLedger (sql.js)", async () => SqliteLedger.open(await SqlJsExecutor.create()));

async function opened() {
  const exec = await SqlJsExecutor.create();
  const ledger = await SqliteLedger.open(exec);
  return { exec, ledger };
}

describe("sqliteSchema — migracao", () => {
  it("roda duas vezes sem erro e marca a versao uma vez so", async () => {
    const exec = await SqlJsExecutor.create();
    expect(await migrate(exec)).toBe(LATEST_SCHEMA_VERSION);
    expect(await migrate(exec)).toBe(LATEST_SCHEMA_VERSION);
    const versoes = await exec.select<{ version: number }>("SELECT version FROM schema_version");
    expect(versoes).toEqual([{ version: 1 }]);
  });

  it("dados gravados sobrevivem a uma segunda abertura (AC-20 no adapter)", async () => {
    const exec = await SqlJsExecutor.create();
    await (await SqliteLedger.open(exec)).saveRecords([rec()], { replaceKeys: [] });
    const reaberto = await SqliteLedger.open(exec);
    expect(await reaberto.findRecords([KEY])).toHaveLength(1);
  });

  it("cria UNIQUE(banco, conta, competencia)", async () => {
    const exec = await SqlJsExecutor.create();
    await migrate(exec);
    const indices = await exec.select<{ name: string; unique: number }>(
      "PRAGMA index_list('statement_record')",
    );
    const colunas = [];
    for (const i of indices.filter((x) => x.unique === 1)) {
      const info = await exec.select<{ name: string }>(`PRAGMA index_info('${i.name}')`);
      colunas.push(info.map((c) => c.name));
    }
    expect(colunas).toContainEqual(["banco", "conta", "competencia"]);

    // e o proprio SQLite recusa a segunda linha da chave
    const ins =
      "INSERT INTO statement_record (banco, conta, conta_rotulo, competencia, periodo_inicio, " +
      "periodo_fim, total_entrada_centavos, total_saida_centavos, quantidade_lancamentos, " +
      "hash_arquivo, nome_arquivo, importado_em) VALUES ('pagbank','123','x','2026-07'," +
      "'2026-07-01','2026-07-31',1,1,1,'" + H1 + "','a.pdf','2026-08-01T00:00:00Z')";
    await exec.execute(ins);
    await expect(exec.execute(ins)).rejects.toThrow(/UNIQUE constraint failed/);
  });

  it("nao tem coluna de lancamento (RNF-03)", async () => {
    const exec = await SqlJsExecutor.create();
    await migrate(exec);
    const cols = (await exec.select<{ name: string }>("PRAGMA table_info('statement_record')")).map(
      (c) => c.name,
    );
    expect(cols.some((c) => /descri|lancamento_|transac|valor/.test(c))).toBe(false);
    expect(cols).toContain("quantidade_lancamentos");
  });

  it("migracao que falha -> ERR-09", async () => {
    const exec = await SqlJsExecutor.create();
    exec.fail = new Error("database is locked");
    expect(await codeOf(SqliteLedger.open(exec))).toBe("HISTORICO_INDISPONIVEL");
  });
});

describe("SqliteLedger — especifico do SQLite", () => {
  it("gravacao com substituicao vai numa instrucao so", async () => {
    const { exec, ledger } = await opened();
    await ledger.saveRecords([rec()], { replaceKeys: [] });
    exec.log.length = 0;
    await ledger.saveRecords(
      [rec({ hashArquivo: H2 }), rec({ conta: "456", banco: "stone" })],
      { replaceKeys: [KEY] },
    );
    const escritas = exec.log.filter((s) => !/^\s*SELECT/i.test(s));
    expect(escritas).toHaveLength(1);
    expect(escritas[0]).toMatch(/INSERT INTO statement_record[\s\S]*ON CONFLICT/);
  });

  it("AC-16 mesmo se a chave aparece entre a consulta e a gravacao: ERR-14 e nada muda", async () => {
    const { exec, ledger } = await opened();
    await ledger.saveRecords([rec()], { replaceKeys: [] });
    const antes = await ledger.findRecords([KEY]);
    // a consulta previa nao ve a chave (outra gravacao "ainda nao chegou")
    const select = exec.select.bind(exec);
    exec.select = (async (sql: string, params?: (string | number | null)[]) =>
      /SELECT banco, conta, competencia/.test(sql) ? [] : select(sql, params)) as SqlExecutor["select"];
    const outra = rec({ conta: "999", hashArquivo: H2 });
    const mesma = rec({ hashArquivo: H2, totalEntradaCentavos: 5 });
    expect(await codeOf(ledger.saveRecords([outra, mesma], { replaceKeys: [] }))).toBe(
      "REGISTRO_DUPLICADO",
    );
    exec.select = select;
    expect(await ledger.findRecords([KEY])).toEqual(antes);
    expect(await ledger.findRecords([{ ...KEY, conta: "999" }])).toEqual([]);
  });

  it("B1: total acima do inteiro seguro -> ERR-12, nada gravado e o historico segue legivel", async () => {
    const { ledger } = await opened();
    await ledger.saveRecords([rec()], { replaceKeys: [] });
    for (const over of [
      { totalEntradaCentavos: 2 ** 53 + 2 },
      { totalSaidaCentavos: 1e20 },
      { quantidadeLancamentos: 1e20 },
    ]) {
      expect(
        await codeOf(ledger.saveRecords([rec({ conta: "777", hashArquivo: H2, ...over })], { replaceKeys: [] })),
      ).toBe("TOTAL_INVALIDO");
    }
    expect(await ledger.findRecords([{ ...KEY, conta: "777" }])).toEqual([]);
    const lidos = await ledger.listByCompetence("2026-07");
    expect(lidos).toHaveLength(1);
    expect(lidos[0].conta).toBe("123");
  });

  it("executor que lanca na gravacao -> ERR-07 e nada gravado (AC-09)", async () => {
    const { exec, ledger } = await opened();
    exec.fail = new Error("database or disk is full");
    expect(await codeOf(ledger.saveRecords([rec()], { replaceKeys: [] }))).toBe(
      "HISTORICO_FALHA_GRAVAR",
    );
    exec.fail = null;
    expect(await ledger.listCompetences()).toEqual([]);
  });

  it("so o INSERT falha -> ERR-07 e nada gravado", async () => {
    const { exec, ledger } = await opened();
    const execute = exec.execute.bind(exec);
    exec.execute = async () => {
      throw new Error("attempt to write a readonly database");
    };
    expect(await codeOf(ledger.saveRecords([rec()], { replaceKeys: [] }))).toBe(
      "HISTORICO_FALHA_GRAVAR",
    );
    exec.execute = execute;
    expect(await ledger.listCompetences()).toEqual([]);
  });

  it("executor que lanca na leitura -> ERR-09 em toda leitura (AC-11, AC-19)", async () => {
    const { exec, ledger } = await opened();
    exec.fail = new Error("unable to open database file");
    for (const p of [
      ledger.findRecords([KEY]),
      ledger.findByFileHash(H1),
      ledger.listCompetences(),
      ledger.listByCompetence("2026-07"),
    ]) {
      expect(await codeOf(p)).toBe("HISTORICO_INDISPONIVEL");
    }
  });

  it("validacao de ENT-02 vem antes do banco: registro invalido nao chama o executor", async () => {
    const { exec, ledger } = await opened();
    exec.log.length = 0;
    expect(
      await codeOf(ledger.saveRecords([rec({ competencia: "2026-13" })], { replaceKeys: [] })),
    ).toBe("COMPETENCIA_INVALIDA");
    expect(exec.log).toEqual([]);
  });

  it("centavos que chegam como REAL ou texto viram inteiro", async () => {
    const { exec, ledger } = await opened();
    await ledger.saveRecords([rec()], { replaceKeys: [] });
    await ledger.saveRecords([rec({ hashArquivo: H2 })], { replaceKeys: [KEY] });
    const select = exec.select.bind(exec);
    exec.select = (async (sql: string, params?: (string | number | null)[]) => {
      const rows = await select<Record<string, unknown>>(sql, params);
      return rows.map((r) => ({
        ...r,
        total_entrada_centavos: 100000.00000001,
        total_saida_centavos: "25000",
        totais_anteriores: String(r.totais_anteriores).replace('"totalEntradaCentavos":100000', '"totalEntradaCentavos":100000.0'),
      }));
    }) as SqlExecutor["select"];
    const [r] = await ledger.findRecords([KEY]);
    expect(r.totalEntradaCentavos).toBe(100000);
    expect(r.totalSaidaCentavos).toBe(25000);
    expect(r.totaisAnteriores?.[0].totalEntradaCentavos).toBe(100000);
  });

  it("valor nao inteiro gravado -> ERR-09 na leitura, sem inventar centavos", async () => {
    const { exec, ledger } = await opened();
    await ledger.saveRecords([rec()], { replaceKeys: [] });
    exec.db.run("UPDATE statement_record SET total_entrada_centavos = 10.5");
    expect(await codeOf(ledger.findRecords([KEY]))).toBe("HISTORICO_INDISPONIVEL");
  });

  it("valor acima de 2^31 centavos volta exato", async () => {
    const { ledger } = await opened();
    await ledger.saveRecords([rec({ totalEntradaCentavos: 9_000_000_000_00 })], { replaceKeys: [] });
    const [r] = await ledger.findRecords([KEY]);
    expect(r.totalEntradaCentavos).toBe(9_000_000_000_00);
  });

  it("dedup de lancamentos continua em memoria", async () => {
    const { ledger } = await opened();
    await ledger.appendLedger([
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
    expect(await ledger.knownHashes({ year: 2026, month: 7 })).toEqual(new Set(["h"]));
  });
});

describe("toInt", () => {
  it.each([[1, 1], [1.0000000001, 1], ["42", 42], [BigInt(7), 7]])("%s -> %s", (v, n) => {
    expect(toInt(v, "x")).toBe(n);
  });
  it.each([[1.5], ["abc"], [""], [null], [NaN]])("%s -> erro", (v) => {
    expect(() => toInt(v, "x")).toThrow();
  });
});

describe("TauriSqlExecutor", () => {
  function fakeInvoke(respostas: Record<string, unknown>) {
    const chamadas: [string, Record<string, unknown> | undefined][] = [];
    const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      chamadas.push([cmd, args]);
      const r = respostas[cmd];
      if (r instanceof Error) throw r;
      return r as T;
    };
    return { invoke, chamadas };
  }

  it("carrega sqlite:historico.db uma vez e repassa query e valores", async () => {
    const { invoke, chamadas } = fakeInvoke({
      "plugin:sql|load": HISTORICO_DB,
      "plugin:sql|execute": [2, 7],
      "plugin:sql|select": [{ a: 1 }],
    });
    const ex = new TauriSqlExecutor(undefined, invoke);
    expect(await ex.execute("INSERT ?", ["x"])).toEqual({ rowsAffected: 2 });
    expect(await ex.select("SELECT ?", [1])).toEqual([{ a: 1 }]);
    expect(chamadas).toEqual([
      ["plugin:sql|load", { db: "sqlite:historico.db" }],
      ["plugin:sql|execute", { db: HISTORICO_DB, query: "INSERT ?", values: ["x"] }],
      ["plugin:sql|select", { db: HISTORICO_DB, query: "SELECT ?", values: [1] }],
    ]);
  });

  it("load que falha: lanca e tenta de novo na proxima chamada", async () => {
    const respostas: Record<string, unknown> = { "plugin:sql|load": new Error("sem plugin") };
    const { invoke, chamadas } = fakeInvoke(respostas);
    const ex = new TauriSqlExecutor(undefined, invoke);
    await expect(ex.select("SELECT 1")).rejects.toThrow("sem plugin");
    respostas["plugin:sql|load"] = HISTORICO_DB;
    respostas["plugin:sql|select"] = [];
    expect(await ex.select("SELECT 1")).toEqual([]);
    expect(chamadas.filter(([c]) => c === "plugin:sql|load")).toHaveLength(2);
  });
});

describe("bundle do app", () => {
  function arquivos(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? arquivos(p) : [p];
    });
  }

  it("nenhum arquivo de src/ importa sql.js", () => {
    const ofensores = arquivos("src").filter((f) =>
      /from\s+["']sql\.js["']|require\(["']sql\.js["']\)|import\(["']sql\.js["']\)/.test(
        readFileSync(f, "utf8"),
      ),
    );
    expect(ofensores).toEqual([]);
  });

  it("sql.js so em devDependencies", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.dependencies?.["sql.js"]).toBeUndefined();
    expect(pkg.devDependencies?.["sql.js"]).toBeDefined();
  });
});
