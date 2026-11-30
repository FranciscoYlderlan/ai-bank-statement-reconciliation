import { HistoryLedger, LedgerEntry } from "../../application/ports";
import { Competence } from "../../domain/competence";
import {
  HistoricoError,
  PreviousTotals,
  StatementKey,
  StatementRecord,
  StatementRecordInput,
  statementKeyString,
  validateStatementRecord,
} from "../../domain/statementRecord";
import { MemoryLedger } from "./memoryLedger";
import {
  CREATE_SCHEMA_VERSION,
  MARK_VERSION,
  MIGRATIONS,
  SELECT_VERSION,
  STATEMENT_RECORD_TABLE as T,
} from "./sqliteSchema";

/**
 * Executor SQL minimo. No app, chama o `tauri-plugin-sql`
 * (`adapters/tauri/tauriSqlExecutor.ts`); nos testes, o `sql.js`
 * (`tests/support/sqlJsExecutor.ts`). Parametros posicionais com `?`.
 *
 * Cada chamada pode cair numa conexao diferente do pool do plugin: nao ha
 * transacao entre chamadas. O que precisa ser atomico vai numa instrucao so.
 */
export interface SqlExecutor {
  execute(sql: string, params?: SqlValue[]): Promise<{ rowsAffected: number }>;
  select<R = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<R[]>;
}

export type SqlValue = string | number | null;

/** Uma linha de `statement_record`, como o executor devolve. */
interface Row {
  id: unknown;
  banco: unknown;
  conta: unknown;
  conta_rotulo: unknown;
  competencia: unknown;
  periodo_inicio: unknown;
  periodo_fim: unknown;
  total_entrada_centavos: unknown;
  total_saida_centavos: unknown;
  quantidade_lancamentos: unknown;
  hash_arquivo: unknown;
  nome_arquivo: unknown;
  estrategia_leitura: unknown;
  importado_em: unknown;
  substituido_em: unknown;
  totais_anteriores: unknown;
}

const INPUT_COLUMNS = [
  "banco",
  "conta",
  "conta_rotulo",
  "competencia",
  "periodo_inicio",
  "periodo_fim",
  "total_entrada_centavos",
  "total_saida_centavos",
  "quantidade_lancamentos",
  "hash_arquivo",
  "nome_arquivo",
  "estrategia_leitura",
  "importado_em",
] as const;

const ORDER = "ORDER BY competencia, banco, conta";

/**
 * Roda as migracoes pendentes. Idempotente: rodar duas vezes nao da erro.
 * Qualquer falha vira ERR-09 (`HISTORICO_INDISPONIVEL`).
 */
export async function migrate(exec: SqlExecutor, now: () => Date = () => new Date()): Promise<number> {
  try {
    await exec.execute(CREATE_SCHEMA_VERSION);
    const [row] = await exec.select<{ version: unknown }>(SELECT_VERSION);
    const atual = row?.version == null ? 0 : toInt(row.version, "schema_version");
    let versao = atual;
    for (const m of MIGRATIONS) {
      if (m.version <= atual) continue;
      for (const sql of m.statements) await exec.execute(sql);
      await exec.execute(MARK_VERSION, [m.version, now().toISOString()]);
      versao = m.version;
    }
    return versao;
  } catch (e) {
    throw asHistoricoError(e, "HISTORICO_INDISPONIVEL", "migracao do historico falhou");
  }
}

/**
 * Historico de extratos (ENT-02) em SQLite. Implementa a mesma porta que o
 * `MemoryLedger` e passa no mesmo roteiro de testes.
 *
 * - Abra com `SqliteLedger.open(exec)`: roda a migracao (falha: ERR-09).
 * - Leitura que falha: ERR-09. Gravacao que falha: ERR-07.
 * - `saveRecords` grava todos os registros numa instrucao so
 *   (`INSERT ... ON CONFLICT DO UPDATE`): ou entra tudo, ou nada.
 * - Chave existente fora de `replaceKeys`: ERR-14, conferido antes da
 *   gravacao e de novo dentro da propria instrucao (ver `saveRecords`).
 *
 * O dedup de lancamentos (`knownHashes`, `appendLedger`) continua so em
 * memoria, por execucao, como no `MemoryLedger`.
 */
export class SqliteLedger implements HistoryLedger {
  private readonly dedup = new MemoryLedger();

  private constructor(private readonly exec: SqlExecutor) {}

  static async open(exec: SqlExecutor, now?: () => Date): Promise<SqliteLedger> {
    await migrate(exec, now);
    return new SqliteLedger(exec);
  }

  /* ── dedup de lancamentos (so em memoria) ───────────────────────────── */

  knownHashes(comp: Competence): Promise<Set<string>> {
    return this.dedup.knownHashes(comp);
  }

  appendLedger(entries: LedgerEntry[]): Promise<void> {
    return this.dedup.appendLedger(entries);
  }

  /* ── leitura (falha: ERR-09) ───────────────────────────────────────── */

  private async read(sql: string, params: SqlValue[] = []): Promise<StatementRecord[]> {
    let rows: Row[];
    try {
      rows = await this.exec.select<Row>(sql, params);
    } catch (e) {
      throw asHistoricoError(e, "HISTORICO_INDISPONIVEL", "leitura do historico falhou");
    }
    try {
      return rows.map(fromRow);
    } catch (e) {
      throw asHistoricoError(e, "HISTORICO_INDISPONIVEL", "registro ilegivel no historico");
    }
  }

  private selectKeys(
    keys: StatementKey[],
    columns = "*",
  ): { sql: string; params: SqlValue[] } {
    const tuples = keys.map(() => "(?, ?, ?)").join(", ");
    return {
      sql: `SELECT ${columns} FROM ${T} WHERE (banco, conta, competencia) IN (VALUES ${tuples}) ${ORDER}`,
      params: keys.flatMap((k) => [k.banco, k.conta, k.competencia]),
    };
  }

  async findRecords(keys: StatementKey[]): Promise<StatementRecord[]> {
    const unicas = uniqueKeys(keys);
    if (unicas.length === 0) return [];
    const { sql, params } = this.selectKeys(unicas);
    const rows = await this.read(sql, params);
    // mesma ordem das chaves pedidas, como o fake
    const porChave = new Map(rows.map((r) => [statementKeyString(r), r]));
    return unicas.flatMap((k) => porChave.get(statementKeyString(k)) ?? []);
  }

  findByFileHash(hash: string): Promise<StatementRecord[]> {
    return this.read(`SELECT * FROM ${T} WHERE hash_arquivo = ? ${ORDER}`, [hash]);
  }

  async listCompetences(): Promise<string[]> {
    let rows: { competencia: unknown }[];
    try {
      rows = await this.exec.select<{ competencia: unknown }>(
        `SELECT DISTINCT competencia FROM ${T} ORDER BY competencia DESC`,
      );
    } catch (e) {
      throw asHistoricoError(e, "HISTORICO_INDISPONIVEL", "leitura do historico falhou");
    }
    return rows.map((r) => String(r.competencia));
  }

  listByCompetence(competencia: string): Promise<StatementRecord[]> {
    return this.read(`SELECT * FROM ${T} WHERE competencia = ? ${ORDER}`, [competencia]);
  }

  /* ── gravacao (falha: ERR-07) ──────────────────────────────────────── */

  async saveRecords(
    records: StatementRecordInput[],
    opts: { replaceKeys: StatementKey[] },
  ): Promise<void> {
    // 1) valida tudo antes de tocar no banco (ERR-08, ERR-10 a ERR-13)
    for (const r of records) validateStatementRecord(r);
    const lote = new Set<string>();
    for (const r of records) {
      const ks = statementKeyString(r);
      if (lote.has(ks)) {
        throw new HistoricoError("REGISTRO_DUPLICADO", `chave repetida no lote: ${ks}`);
      }
      lote.add(ks);
    }
    if (records.length === 0) return;

    const replace = uniqueKeys(opts.replaceKeys);
    const permitidas = new Set(replace.map(statementKeyString));

    // 2) chave ja gravada fora de replaceKeys: ERR-14 sem gravar nada
    let existentes: { banco: unknown; conta: unknown; competencia: unknown }[];
    try {
      const { sql, params } = this.selectKeys(records, "banco, conta, competencia");
      existentes = await this.exec.select(sql, params);
    } catch (e) {
      throw asHistoricoError(e, "HISTORICO_FALHA_GRAVAR", "consulta antes da gravacao falhou");
    }
    for (const r of existentes) {
      const ks = statementKeyString({
        banco: String(r.banco),
        conta: String(r.conta),
        competencia: String(r.competencia),
      });
      if (!permitidas.has(ks)) {
        throw new HistoricoError("REGISTRO_DUPLICADO", `chave ja registrada: ${ks}`);
      }
    }

    // 3) uma instrucao so: insere as novas e substitui as confirmadas.
    //    Se outra gravacao inseriu uma chave entre o passo 2 e este, o
    //    DO UPDATE poe NULL em `banco` (NOT NULL) para essa chave: o SQLite
    //    aborta a instrucao inteira e nada e gravado (ERR-14).
    const { sql, params } = upsertSql(records, replace);
    try {
      await this.exec.execute(sql, params);
    } catch (e) {
      if (isKeyConflict(e)) {
        throw new HistoricoError("REGISTRO_DUPLICADO", "chave ja registrada durante a gravacao", e);
      }
      throw asHistoricoError(e, "HISTORICO_FALHA_GRAVAR", "gravacao do historico falhou");
    }
  }
}

/* ── SQL ─────────────────────────────────────────────────────────────── */

function upsertSql(
  records: StatementRecordInput[],
  replace: StatementKey[],
): { sql: string; params: SqlValue[] } {
  const linha = `(${INPUT_COLUMNS.map(() => "?").join(", ")})`;
  const valores = records.map(() => linha).join(", ");
  const params: SqlValue[] = records.flatMap(toParams);

  let permitida = "0";
  if (replace.length > 0) {
    permitida =
      "(excluded.banco, excluded.conta, excluded.competencia) IN (VALUES " +
      replace.map(() => "(?, ?, ?)").join(", ") +
      ")";
    params.push(...replace.flatMap((k) => [k.banco, k.conta, k.competencia]));
  }

  // No SET, colunas sem prefixo `excluded.` sao os valores ANTIGOS da linha.
  const old = T;
  const sql = `INSERT INTO ${T} (${INPUT_COLUMNS.join(", ")}) VALUES ${valores}
ON CONFLICT (banco, conta, competencia) DO UPDATE SET
  banco = CASE WHEN ${permitida} THEN excluded.banco ELSE NULL END,
  conta_rotulo = excluded.conta_rotulo,
  periodo_inicio = excluded.periodo_inicio,
  periodo_fim = excluded.periodo_fim,
  total_entrada_centavos = excluded.total_entrada_centavos,
  total_saida_centavos = excluded.total_saida_centavos,
  quantidade_lancamentos = excluded.quantidade_lancamentos,
  hash_arquivo = excluded.hash_arquivo,
  nome_arquivo = excluded.nome_arquivo,
  estrategia_leitura = excluded.estrategia_leitura,
  substituido_em = excluded.importado_em,
  totais_anteriores = json_insert(
    COALESCE(${old}.totais_anteriores, '[]'),
    '$[#]',
    json_object(
      'totalEntradaCentavos', ${old}.total_entrada_centavos,
      'totalSaidaCentavos', ${old}.total_saida_centavos,
      'liquidoCentavos', ${old}.total_entrada_centavos - ${old}.total_saida_centavos,
      'quantidadeLancamentos', ${old}.quantidade_lancamentos,
      'hashArquivo', ${old}.hash_arquivo
    )
  )`;
  return { sql, params };
}

function toParams(r: StatementRecordInput): SqlValue[] {
  return [
    r.banco,
    r.conta,
    r.contaRotulo,
    r.competencia,
    r.periodoInicio,
    r.periodoFim,
    r.totalEntradaCentavos,
    r.totalSaidaCentavos,
    r.quantidadeLancamentos,
    r.hashArquivo,
    r.nomeArquivo,
    r.estrategiaLeitura ?? null,
    r.importadoEm,
  ];
}

/* ── conversao ───────────────────────────────────────────────────────── */

/**
 * Inteiro vindo do executor. O plugin do Tauri pode devolver INTEGER como REAL
 * (ex.: `100000.0`) ou como texto; aceita so valor inteiro (tolerancia de
 * arredondamento de ponto flutuante) e recusa o resto.
 */
export function toInt(v: unknown, campo: string): number {
  const n = typeof v === "bigint" ? Number(v) : typeof v === "string" ? Number(v.trim()) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || (typeof v === "string" && v.trim() === "")) {
    throw new Error(`${campo}: valor nao numerico ${JSON.stringify(String(v))}`);
  }
  const arredondado = Math.round(n);
  if (Math.abs(n - arredondado) > 1e-6 || !Number.isSafeInteger(arredondado)) {
    throw new Error(`${campo}: valor nao inteiro ${n}`);
  }
  return arredondado;
}

function toText(v: unknown, campo: string): string {
  if (typeof v !== "string") throw new Error(`${campo}: texto esperado`);
  return v;
}

function toTextOrNull(v: unknown, campo: string): string | null {
  return v == null ? null : toText(v, campo);
}

function fromRow(r: Row): StatementRecord {
  return {
    id: toInt(r.id, "id"),
    banco: toText(r.banco, "banco"),
    conta: toText(r.conta, "conta"),
    contaRotulo: toText(r.conta_rotulo, "conta_rotulo"),
    competencia: toText(r.competencia, "competencia"),
    periodoInicio: toText(r.periodo_inicio, "periodo_inicio"),
    periodoFim: toText(r.periodo_fim, "periodo_fim"),
    totalEntradaCentavos: toInt(r.total_entrada_centavos, "total_entrada_centavos"),
    totalSaidaCentavos: toInt(r.total_saida_centavos, "total_saida_centavos"),
    quantidadeLancamentos: toInt(r.quantidade_lancamentos, "quantidade_lancamentos"),
    hashArquivo: toText(r.hash_arquivo, "hash_arquivo"),
    nomeArquivo: toText(r.nome_arquivo, "nome_arquivo"),
    estrategiaLeitura: toTextOrNull(r.estrategia_leitura, "estrategia_leitura"),
    importadoEm: toText(r.importado_em, "importado_em"),
    substituidoEm: toTextOrNull(r.substituido_em, "substituido_em"),
    totaisAnteriores: parsePrevious(r.totais_anteriores),
  };
}

function parsePrevious(v: unknown): PreviousTotals[] | null {
  if (v == null) return null;
  const lista: unknown = JSON.parse(toText(v, "totais_anteriores"));
  if (!Array.isArray(lista)) throw new Error("totais_anteriores: lista esperada");
  return lista.map((t: Record<string, unknown>) => ({
    totalEntradaCentavos: toInt(t.totalEntradaCentavos, "totaisAnteriores.totalEntradaCentavos"),
    totalSaidaCentavos: toInt(t.totalSaidaCentavos, "totaisAnteriores.totalSaidaCentavos"),
    liquidoCentavos: toInt(t.liquidoCentavos, "totaisAnteriores.liquidoCentavos"),
    quantidadeLancamentos: toInt(t.quantidadeLancamentos, "totaisAnteriores.quantidadeLancamentos"),
    hashArquivo: toText(t.hashArquivo, "totaisAnteriores.hashArquivo"),
  }));
}

/* ── erros ───────────────────────────────────────────────────────────── */

function uniqueKeys(keys: StatementKey[]): StatementKey[] {
  const vistos = new Set<string>();
  const out: StatementKey[] = [];
  for (const k of keys) {
    const ks = statementKeyString(k);
    if (vistos.has(ks)) continue;
    vistos.add(ks);
    out.push({ banco: k.banco, conta: k.conta, competencia: k.competencia });
  }
  return out;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Violacao da chave unica, ou a guarda do DO UPDATE (NULL em `banco`). */
function isKeyConflict(e: unknown): boolean {
  const m = messageOf(e);
  return (
    /UNIQUE constraint failed: statement_record\.banco/i.test(m) ||
    /NOT NULL constraint failed: statement_record\.banco/i.test(m)
  );
}

function asHistoricoError(
  e: unknown,
  code: "HISTORICO_INDISPONIVEL" | "HISTORICO_FALHA_GRAVAR",
  contexto: string,
): HistoricoError {
  if (e instanceof HistoricoError) return e;
  return new HistoricoError(code, `${contexto}: ${messageOf(e)}`, e);
}
