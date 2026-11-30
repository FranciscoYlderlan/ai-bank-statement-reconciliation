/**
 * Esquema SQLite do historico de extratos (ENT-02, RNF-02, RNF-03).
 *
 * A migracao roda no TypeScript, e nao no plugin do Tauri: assim o mesmo SQL
 * roda no app (`tauri-plugin-sql`) e nos testes (`sql.js`). Cada instrucao vai
 * numa chamada so do executor, porque o pool do plugin nao garante que duas
 * chamadas usem a mesma conexao. Por isso cada passo e idempotente
 * (`IF NOT EXISTS`): rodar a migracao duas vezes, ou de novo depois de uma
 * queda no meio, nao da erro nem muda nada.
 *
 * A tabela nao tem coluna de lancamento (RNF-03): so os totais macro.
 */

/** Uma instrucao SQL sem parametros. */
export type SqlStatement = string;

export interface Migration {
  version: number;
  description: string;
  statements: SqlStatement[];
}

export const STATEMENT_RECORD_TABLE = "statement_record";

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "statement_record com UNIQUE(banco, conta, competencia)",
    statements: [
      `CREATE TABLE IF NOT EXISTS ${STATEMENT_RECORD_TABLE} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        banco TEXT NOT NULL CHECK (length(banco) BETWEEN 1 AND 40),
        conta TEXT NOT NULL CHECK (length(conta) BETWEEN 1 AND 30),
        conta_rotulo TEXT NOT NULL,
        competencia TEXT NOT NULL CHECK (length(competencia) = 7),
        periodo_inicio TEXT NOT NULL,
        periodo_fim TEXT NOT NULL,
        total_entrada_centavos INTEGER NOT NULL CHECK (total_entrada_centavos >= 0),
        total_saida_centavos INTEGER NOT NULL CHECK (total_saida_centavos >= 0),
        quantidade_lancamentos INTEGER NOT NULL CHECK (quantidade_lancamentos >= 1),
        hash_arquivo TEXT NOT NULL CHECK (length(hash_arquivo) = 64),
        nome_arquivo TEXT NOT NULL,
        estrategia_leitura TEXT,
        importado_em TEXT NOT NULL,
        substituido_em TEXT,
        totais_anteriores TEXT,
        UNIQUE (banco, conta, competencia)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_${STATEMENT_RECORD_TABLE}_hash
        ON ${STATEMENT_RECORD_TABLE} (hash_arquivo)`,
    ],
  },
];

/** Versao mais nova que este codigo conhece. */
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export const CREATE_SCHEMA_VERSION: SqlStatement = `CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  aplicada_em TEXT NOT NULL
)`;

/** Marca a versao como aplicada; nao repete se ja existe. */
export const MARK_VERSION: SqlStatement =
  "INSERT OR IGNORE INTO schema_version (version, aplicada_em) VALUES (?, ?)";

export const SELECT_VERSION: SqlStatement =
  "SELECT MAX(version) AS version FROM schema_version";
