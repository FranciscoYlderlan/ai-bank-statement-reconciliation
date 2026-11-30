import { SqlExecutor, SqlValue } from "../repo/sqliteLedger";
import { invokeTauri } from "./invoke";

/** Banco do historico no app data (RNF-02). */
export const HISTORICO_DB = "sqlite:historico.db";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * Executor do `tauri-plugin-sql` (feature `sqlite`), pelos comandos
 * `plugin:sql|load`, `plugin:sql|execute` e `plugin:sql|select`, via
 * `window.__TAURI__` (sem `@tauri-apps/plugin-sql` no bundle).
 *
 * O plugin guarda um pool de conexoes por banco: duas chamadas podem cair em
 * conexoes diferentes, entao nao ha `BEGIN`/`COMMIT` entre chamadas. O
 * `SqliteLedger` grava cada lote numa instrucao so.
 *
 * O `load` roda uma vez, na primeira chamada; se falhar, a proxima tenta de
 * novo (o "Tentar de novo" da tela).
 */
export class TauriSqlExecutor implements SqlExecutor {
  private db: Promise<string> | null = null;

  constructor(
    private readonly url: string = HISTORICO_DB,
    private readonly invoke: Invoke = invokeTauri,
  ) {}

  private load(): Promise<string> {
    if (!this.db) {
      this.db = this.invoke<string>("plugin:sql|load", { db: this.url }).catch((e) => {
        this.db = null;
        throw e;
      });
    }
    return this.db;
  }

  async execute(sql: string, params: SqlValue[] = []): Promise<{ rowsAffected: number }> {
    const db = await this.load();
    const [rowsAffected] = await this.invoke<[number, number]>("plugin:sql|execute", {
      db,
      query: sql,
      values: params,
    });
    return { rowsAffected };
  }

  async select<R = Record<string, unknown>>(sql: string, params: SqlValue[] = []): Promise<R[]> {
    const db = await this.load();
    return this.invoke<R[]>("plugin:sql|select", { db, query: sql, values: params });
  }
}
