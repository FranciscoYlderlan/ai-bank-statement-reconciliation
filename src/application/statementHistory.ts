import { StatementHistoryRepository } from "./ports";
import { partitionByCompetence } from "./partitionByCompetence";
import { Transaction } from "../domain/transaction";
import { toIso } from "../domain/dateptbr";
import {
  BANCO_DESCONHECIDO,
  HistoricoError,
  StatementKey,
  StatementRecord,
  StatementRecordInput,
  isValidFileHash,
  statementKeyOf,
  statementKeyString,
  validateStatementRecord,
} from "../domain/statementRecord";

/**
 * CASO DE USO DO HISTORICO (UC-02, passos 3 a 5; FA-02, FA-03, FA-04, FA-11).
 *
 * Tres passos, para a tela poder perguntar no meio:
 * 1. `buildStatementRecords`: um registro por banco + conta + competencia a
 *    partir dos lancamentos LIDOS do arquivo (todos, nao so os novos da
 *    planilha). Conta sem banco ou numero vira pendencia ERR-08 (FA-11), so
 *    para ela; as outras contas seguem montadas e validadas.
 * 2. `planStatementHistory`: consulta o historico. Mesmo hash: aviso com a data
 *    (FA-04). Chave existente: conflito com o total registrado e o novo (FA-02).
 * 3. `commitStatementHistory`: grava conforme a decisao do usuario. "cancelar"
 *    nao grava nada (FA-03); "substituir" grava as chaves em conflito com
 *    `substituidoEm` e a versao antiga em `totaisAnteriores` (o adapter faz).
 */

/* ── passo 1: montar os registros ──────────────────────────────────────── */

/** Banco e conta que o usuario escolheu ou digitou (FA-11). */
export interface AccountOverride {
  banco: string;
  conta: string;
  contaRotulo?: string;
}

/** Conta sem banco ou numero identificavel (ERR-08): o usuario precisa informar. */
export interface MissingAccount {
  code: "EXTRATO_SEM_CONTA";
  /** `AccountRef.id` lido do extrato (chave de `accountOverrides`). */
  accountId: string;
  accountLabel: string;
  competencias: string[];
  /** banco e conta que o usuario ja digitou e vieram invalidos: o pedido reabre com eles. */
  digitado?: { banco: string; conta: string };
}

export interface BuildRecordsInput {
  /** todos os lancamentos lidos do arquivo. */
  transactions: Transaction[];
  fileName: string;
  /** SHA-256 dos bytes do arquivo (`domain/fileHash.ts`). */
  fileHash: string;
  /** id do parser (ex.: "pagbank-pdf", "ai"). */
  strategy?: string | null;
  /** ISO 8601 com fuso (`Clock.now()`). */
  importedAt: string;
  /** banco e conta informados pelo usuario, por `AccountRef.id`. */
  accountOverrides?: Record<string, AccountOverride>;
}

export interface BuiltRecords {
  records: StatementRecordInput[];
  pendencias: MissingAccount[];
}

/**
 * Le banco e conta do `AccountRef.id` (`accountRefFor`: "<banco>-<algarismos>").
 * Sem algarismos ou com o banco padrao "conta": `null` (ERR-08).
 */
export function accountKeyOf(accountId: string): { banco: string; conta: string } | null {
  const m = /^(.+)-(\d+)$/.exec(accountId);
  if (!m) return null;
  const banco = m[1];
  if (banco === BANCO_DESCONHECIDO) return null;
  return { banco, conta: m[2] };
}

/**
 * Monta um registro por banco + conta + competencia. Lanca `HistoricoError`
 * (ERR-10 a ERR-13, ou ERR-08 para override invalido) na primeira violacao de
 * ENT-02: nada deve ser gravado (FE-06 a FE-09).
 */
export function buildStatementRecords(input: BuildRecordsInput): BuiltRecords {
  if (!isValidFileHash(input.fileHash)) {
    throw new HistoricoError("HASH_INVALIDO", `hash do arquivo invalido: ${JSON.stringify(input.fileHash)}`);
  }
  const fileName = baseName(input.fileName);

  // agrupa por conta, na ordem em que a conta aparece no arquivo
  const byAccount = new Map<string, Transaction[]>();
  for (const tx of input.transactions) {
    const arr = byAccount.get(tx.account.id) ?? [];
    arr.push(tx);
    byAccount.set(tx.account.id, arr);
  }

  const records: StatementRecordInput[] = [];
  const pendencias: MissingAccount[] = [];
  const seen = new Set<string>();

  for (const [accountId, txs] of byAccount) {
    const label = txs[0].account.label;
    const partitions = partitionByCompetence(txs);
    const override = input.accountOverrides?.[accountId];
    const key = override ? { banco: override.banco, conta: override.conta } : accountKeyOf(accountId);
    if (!key) {
      pendencias.push({
        code: "EXTRATO_SEM_CONTA",
        accountId,
        accountLabel: label,
        competencias: partitions.map((p) => p.key),
      });
      continue;
    }
    const contaRotulo = (override?.contaRotulo ?? label).slice(0, 120);

    for (const p of partitions) {
      let entrada = 0;
      let saida = 0;
      let inicio = "";
      let fim = "";
      for (const tx of p.transactions) {
        if (tx.direction === "credit") entrada += tx.amount.cents;
        else saida += tx.amount.cents;
        const d = toIso(tx.date);
        if (!inicio || d < inicio) inicio = d;
        if (!fim || d > fim) fim = d;
      }
      const rec = validateStatementRecord<StatementRecordInput>({
        banco: key.banco,
        conta: key.conta,
        contaRotulo,
        competencia: p.key,
        periodoInicio: inicio,
        periodoFim: fim,
        totalEntradaCentavos: entrada,
        totalSaidaCentavos: saida,
        quantidadeLancamentos: p.transactions.length,
        hashArquivo: input.fileHash,
        nomeArquivo: fileName,
        estrategiaLeitura: input.strategy ?? null,
        importadoEm: input.importedAt,
      });
      const ks = statementKeyString(rec);
      if (seen.has(ks)) {
        // duas contas do arquivo cairam na mesma chave (ex.: override repetido)
        throw new HistoricoError("REGISTRO_DUPLICADO", `chave repetida no arquivo: ${ks}`);
      }
      seen.add(ks);
      records.push(rec);
    }
  }
  return { records, pendencias };
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/* ── passo 2: planejar contra o historico ──────────────────────────────── */

/** Uma chave que ja existe com outro arquivo (FA-02, CMP-02). */
export interface HistoryConflict {
  chave: StatementKey;
  registrado: StatementRecord;
  novo: StatementRecordInput;
}

export type HistoryPlan =
  | {
      /** FA-04: o arquivo ja foi importado; nada sera gravado. */
      kind: "mesmo-arquivo";
      /** data da importacao anterior, "DD/MM/AAAA". */
      importadoEmData: string;
      /** "Este arquivo ja foi importado em DD/MM/AAAA" */
      aviso: string;
      registros: StatementRecord[];
      pendencias: MissingAccount[];
    }
  | {
      kind: "gravar";
      /** chaves que nao existem no historico. */
      novos: StatementRecordInput[];
      /** chaves existentes: o usuario substitui ou cancela (FA-02, FA-03). */
      conflitos: HistoryConflict[];
      /** contas sem banco ou numero (ERR-08): resolver antes de gravar (FA-11). */
      pendencias: MissingAccount[];
    };

/**
 * Consulta o historico pelo hash e pelas chaves (UC-02 passo 4). Lanca ERR-09
 * se o historico nao abre (FE-05).
 */
export async function planStatementHistory(
  repo: StatementHistoryRepository,
  fileHash: string,
  built: BuiltRecords,
): Promise<HistoryPlan> {
  const mesmoArquivo = await repo.findByFileHash(fileHash);
  if (mesmoArquivo.length > 0) {
    // o hash entrou no historico na importacao ou na substituicao do registro
    const datas = mesmoArquivo.map((r) => r.substituidoEm ?? r.importadoEm).sort();
    const data = dateBr(datas[0]);
    return {
      kind: "mesmo-arquivo",
      importadoEmData: data,
      aviso: `Este arquivo já foi importado em ${data}`,
      registros: mesmoArquivo,
      pendencias: built.pendencias,
    };
  }

  const existentes = await repo.findRecords(built.records.map(statementKeyOf));
  const porChave = new Map(existentes.map((r) => [statementKeyString(r), r]));
  const novos: StatementRecordInput[] = [];
  const conflitos: HistoryConflict[] = [];
  for (const rec of built.records) {
    const registrado = porChave.get(statementKeyString(rec));
    if (registrado) conflitos.push({ chave: statementKeyOf(rec), registrado, novo: rec });
    else novos.push(rec);
  }
  return { kind: "gravar", novos, conflitos, pendencias: built.pendencias };
}

/** "2026-08-01T10:00:00-03:00" -> "01/08/2026" (a data como foi gravada, no fuso dela). */
function dateBr(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

/* ── passo 3: gravar conforme a decisao ────────────────────────────────── */

export type HistoryDecision = "substituir" | "cancelar";

export type HistoryCommit =
  | { kind: "gravado"; inseridos: StatementKey[]; substituidos: StatementKey[] }
  | { kind: "cancelado" }
  | { kind: "mesmo-arquivo"; aviso: string }
  | { kind: "nada-a-gravar" };

/**
 * Grava o plano. Com conflito, exige a decisao do usuario: "cancelar" nao grava
 * nada, nem os novos (FA-03); "substituir" grava tudo numa so chamada (FA-02).
 * Com pendencia ERR-08, nao grava nada: o usuario informa a conta e o caso de
 * uso monta o plano de novo (FA-11, AC-10). Erros da porta (ERR-07, ERR-14)
 * sobem sem mudar o historico.
 */
export async function commitStatementHistory(
  repo: StatementHistoryRepository,
  plan: HistoryPlan,
  decisao?: HistoryDecision,
): Promise<HistoryCommit> {
  if (plan.kind === "mesmo-arquivo") return { kind: "mesmo-arquivo", aviso: plan.aviso };
  if (plan.pendencias.length > 0) {
    throw new HistoricoError(
      "EXTRATO_SEM_CONTA",
      `conta sem banco ou numero: ${plan.pendencias.map((p) => p.accountId).join(", ")}`,
    );
  }
  if (plan.conflitos.length > 0) {
    if (decisao === undefined) {
      throw new HistoricoError(
        "REGISTRO_DUPLICADO",
        "chave existente sem decisao do usuario (substituir ou cancelar)",
      );
    }
    if (decisao === "cancelar") return { kind: "cancelado" };
  }
  const records = [...plan.novos, ...plan.conflitos.map((c) => c.novo)];
  if (records.length === 0) return { kind: "nada-a-gravar" };
  const replaceKeys = plan.conflitos.map((c) => c.chave);
  await repo.saveRecords(records, { replaceKeys });
  return {
    kind: "gravado",
    inseridos: plan.novos.map(statementKeyOf),
    substituidos: replaceKeys,
  };
}
