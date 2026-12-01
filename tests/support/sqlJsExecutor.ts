import initSqlJs, { Database, SqlJsStatic } from "sql.js";
import { SqlExecutor, SqlValue } from "../../src/adapters/repo/sqliteLedger";

let SQL: Promise<SqlJsStatic> | null = null;

/** Carrega o WASM do sql.js uma vez por processo de teste. */
export function loadSqlJs(): Promise<SqlJsStatic> {
  SQL ??= initSqlJs();
  return SQL;
}

/**
 * `SqlExecutor` sobre `sql.js` (SQLite em WASM), so para os testes. Mesmo SQL
 * do app, sem o Tauri e sem build nativo. `sql.js` fica em `devDependencies`:
 * nada em `src/` importa este arquivo.
 *
 * `fail` faz toda chamada lancar (simula disco cheio, arquivo travado).
 * `log` guarda cada instrucao, para conferir que a gravacao e uma so.
 */
export class SqlJsExecutor implements SqlExecutor {
  fail: Error | null = null;
  readonly log: string[] = [];

  constructor(readonly db: Database) {}

  static async create(): Promise<SqlJsExecutor> {
    const S = await loadSqlJs();
    return new SqlJsExecutor(new S.Database());
  }

  private check(sql: string): void {
    this.log.push(sql);
    if (this.fail) throw this.fail;
  }

  async execute(sql: string, params: SqlValue[] = []): Promise<{ rowsAffected: number }> {
    this.check(sql);
    this.db.run(sql, params);
    return { rowsAffected: this.db.getRowsModified() };
  }

  async select<R = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<R[]> {
    this.check(sql);
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows: R[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as R);
      return rows;
    } finally {
      stmt.free();
    }
  }
}
