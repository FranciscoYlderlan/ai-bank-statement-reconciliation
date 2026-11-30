import { HistoryLedger, LedgerEntry } from "../../application/ports";
import { Competence, competenceKey } from "../../domain/competence";
import {
  HistoricoError,
  StatementKey,
  StatementRecord,
  StatementRecordInput,
  previousTotalsOf,
  statementKeyString,
  validateStatementRecord,
} from "../../domain/statementRecord";

/**
 * Ledger em memoria: dedup de lancamentos da execucao + historico de extratos
 * (ENT-02). E o fake dos testes e o historico do modo navegador (some ao
 * recarregar). No desktop, o historico e o `SqliteLedger`.
 *
 * Segue as mesmas regras da porta que o SQLite: gravacao tudo ou nada, chave
 * unica banco + conta + competencia, ERR-14 para chave existente sem
 * confirmacao. `failOnSave` e `failOnRead` simulam ERR-07 e ERR-09.
 */
export class MemoryLedger implements HistoryLedger {
  private byComp = new Map<string, Set<string>>();
  entries: LedgerEntry[] = [];

  private records = new Map<string, StatementRecord>();
  private nextId = 1;
  /** simula falha de gravacao (ERR-07). */
  failOnSave = false;
  /** simula falha de abertura ou leitura (ERR-09). */
  failOnRead = false;

  async knownHashes(comp: Competence): Promise<Set<string>> {
    return this.byComp.get(competenceKey(comp)) ?? new Set();
  }

  async appendLedger(entries: LedgerEntry[]): Promise<void> {
    for (const e of entries) {
      const set = this.byComp.get(e.competenceKey) ?? new Set<string>();
      set.add(e.hash);
      this.byComp.set(e.competenceKey, set);
      this.entries.push(e);
    }
  }

  /* ── historico (ENT-02) ─────────────────────────────────────────────── */

  private checkRead(): void {
    if (this.failOnRead) {
      throw new HistoricoError("HISTORICO_INDISPONIVEL", "falha simulada de leitura do historico");
    }
  }

  private all(): StatementRecord[] {
    return [...this.records.values()];
  }

  async findRecords(keys: StatementKey[]): Promise<StatementRecord[]> {
    this.checkRead();
    const out: StatementRecord[] = [];
    const seen = new Set<string>();
    for (const k of keys) {
      const ks = statementKeyString(k);
      if (seen.has(ks)) continue;
      seen.add(ks);
      const r = this.records.get(ks);
      if (r) out.push(clone(r));
    }
    return out;
  }

  async findByFileHash(hash: string): Promise<StatementRecord[]> {
    this.checkRead();
    return this.all()
      .filter((r) => r.hashArquivo === hash)
      .sort(byKey)
      .map(clone);
  }

  async saveRecords(
    records: StatementRecordInput[],
    opts: { replaceKeys: StatementKey[] },
  ): Promise<void> {
    // 1) valida tudo antes de mudar qualquer coisa (tudo ou nada)
    for (const r of records) validateStatementRecord(r);
    const replace = new Set(opts.replaceKeys.map(statementKeyString));
    const batch = new Set<string>();
    for (const r of records) {
      const ks = statementKeyString(r);
      if (batch.has(ks)) {
        throw new HistoricoError("REGISTRO_DUPLICADO", `chave repetida no lote: ${ks}`);
      }
      batch.add(ks);
      if (this.records.has(ks) && !replace.has(ks)) {
        throw new HistoricoError("REGISTRO_DUPLICADO", `chave ja registrada: ${ks}`);
      }
    }
    if (this.failOnSave) {
      throw new HistoricoError("HISTORICO_FALHA_GRAVAR", "falha simulada de gravacao do historico");
    }

    // 2) aplica numa copia e troca de uma vez
    const next = new Map(this.records);
    let nextId = this.nextId;
    for (const r of records) {
      const ks = statementKeyString(r);
      const atual = next.get(ks);
      if (atual) {
        next.set(ks, {
          ...copyInput(r),
          id: atual.id,
          // a primeira importacao da chave continua sendo a data de registro
          importadoEm: atual.importadoEm,
          substituidoEm: r.importadoEm,
          totaisAnteriores: [...(atual.totaisAnteriores ?? []), previousTotalsOf(atual)],
        });
      } else {
        next.set(ks, {
          ...copyInput(r),
          id: nextId++,
          substituidoEm: null,
          totaisAnteriores: null,
        });
      }
    }
    this.records = next;
    this.nextId = nextId;
  }

  async listCompetences(): Promise<string[]> {
    this.checkRead();
    const set = new Set(this.all().map((r) => r.competencia));
    return [...set].sort().reverse();
  }

  async listByCompetence(competencia: string): Promise<StatementRecord[]> {
    this.checkRead();
    return this.all()
      .filter((r) => r.competencia === competencia)
      .sort(byKey)
      .map(clone);
  }
}

function copyInput(r: StatementRecordInput): StatementRecordInput {
  return {
    banco: r.banco,
    conta: r.conta,
    contaRotulo: r.contaRotulo,
    competencia: r.competencia,
    periodoInicio: r.periodoInicio,
    periodoFim: r.periodoFim,
    totalEntradaCentavos: r.totalEntradaCentavos,
    totalSaidaCentavos: r.totalSaidaCentavos,
    quantidadeLancamentos: r.quantidadeLancamentos,
    hashArquivo: r.hashArquivo,
    nomeArquivo: r.nomeArquivo,
    estrategiaLeitura: r.estrategiaLeitura ?? null,
    importadoEm: r.importadoEm,
  };
}

/** Copia para o chamador nao mudar o estado interno pela referencia. */
function clone(r: StatementRecord): StatementRecord {
  return {
    ...r,
    totaisAnteriores: r.totaisAnteriores ? r.totaisAnteriores.map((t) => ({ ...t })) : null,
  };
}

function byKey(a: StatementRecord, b: StatementRecord): number {
  return (
    a.competencia.localeCompare(b.competencia) ||
    a.banco.localeCompare(b.banco) ||
    a.conta.localeCompare(b.conta)
  );
}
