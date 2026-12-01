/**
 * REGISTRO DE EXTRATO (ENT-02) — os totais macro de um extrato, um registro por
 * banco + conta + competencia. Nao guarda transacoes: so periodo, totais,
 * quantidade e o hash do arquivo de onde vieram.
 *
 * As validacoes moram aqui, e nao na tela nem no adapter: todo caminho que grava
 * um registro (fake, SQLite, caso de uso) passa por `validateStatementRecord`, e
 * cada violacao tem o seu codigo de erro do contrato (05-erros.md).
 */

/** Codigos de erro do historico (ERR-07 a ERR-14, ERR-24 e ERR-25). */
export type HistoricoErrorCode =
  | "HISTORICO_FALHA_GRAVAR" // ERR-07
  | "EXTRATO_SEM_CONTA" // ERR-08
  | "HISTORICO_INDISPONIVEL" // ERR-09
  | "COMPETENCIA_INVALIDA" // ERR-10
  | "PERIODO_INVALIDO" // ERR-11
  | "TOTAL_INVALIDO" // ERR-12
  | "HASH_INVALIDO" // ERR-13
  | "REGISTRO_DUPLICADO" // ERR-14
  | "REGISTRO_TEXTO_INVALIDO" // ERR-24
  | "REGISTRO_DATA_INVALIDA"; // ERR-25

/**
 * Erro do historico. `code` e o codigo do ERR; a tela traduz o codigo na
 * mensagem do contrato. `message` e so para log e teste, nunca para o usuario.
 */
export class HistoricoError extends Error {
  constructor(
    readonly code: HistoricoErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "HistoricoError";
  }
}

export function isHistoricoError(e: unknown, code?: HistoricoErrorCode): e is HistoricoError {
  return e instanceof HistoricoError && (code === undefined || e.code === code);
}

/** Chave unica do registro (RN-02; `UNIQUE(banco, conta, competencia)`). */
export interface StatementKey {
  banco: string;
  conta: string;
  competencia: string; // "AAAA-MM"
}

/** Representacao textual estavel da chave (para Map e comparacao). */
export function statementKeyString(k: StatementKey): string {
  return `${k.banco}|${k.conta}|${k.competencia}`;
}

export function statementKeyOf(r: StatementKey): StatementKey {
  return { banco: r.banco, conta: r.conta, competencia: r.competencia };
}

export function sameStatementKey(a: StatementKey, b: StatementKey): boolean {
  return a.banco === b.banco && a.conta === b.conta && a.competencia === b.competencia;
}

/** O que o caso de uso monta e entrega para gravar (sem id e sem historico de substituicao). */
export interface StatementRecordInput extends StatementKey {
  contaRotulo: string;
  periodoInicio: string; // "AAAA-MM-DD"
  periodoFim: string; // "AAAA-MM-DD"
  totalEntradaCentavos: number;
  totalSaidaCentavos: number; // valor absoluto
  quantidadeLancamentos: number;
  hashArquivo: string; // SHA-256 dos bytes, hexadecimal minusculo
  nomeArquivo: string;
  estrategiaLeitura?: string | null;
  importadoEm: string; // ISO 8601 com fuso
}

/** A versao que saiu numa substituicao (campo `totaisAnteriores`). */
export interface PreviousTotals {
  totalEntradaCentavos: number;
  totalSaidaCentavos: number;
  liquidoCentavos: number;
  quantidadeLancamentos: number;
  hashArquivo: string;
}

/** Registro gravado. */
export interface StatementRecord extends StatementRecordInput {
  id: number;
  substituidoEm: string | null;
  /** nulo ate a primeira substituicao; cada substituicao acrescenta a versao que saiu. */
  totaisAnteriores: PreviousTotals[] | null;
}

/** Campo derivado, nao gravado. */
export function liquidoCentavos(r: {
  totalEntradaCentavos: number;
  totalSaidaCentavos: number;
}): number {
  return r.totalEntradaCentavos - r.totalSaidaCentavos;
}

/** Totais da versao atual, no formato de `totaisAnteriores`. */
export function previousTotalsOf(r: StatementRecordInput): PreviousTotals {
  return {
    totalEntradaCentavos: r.totalEntradaCentavos,
    totalSaidaCentavos: r.totalSaidaCentavos,
    liquidoCentavos: liquidoCentavos(r),
    quantidadeLancamentos: r.quantidadeLancamentos,
    hashArquivo: r.hashArquivo,
  };
}

/* ── validacao (ENT-02) ──────────────────────────────────────────────── */

/** Valor padrao de `shortInstitution` quando a instituicao falta. */
export const BANCO_DESCONHECIDO = "conta";

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DIGITOS = /^[0-9]+$/;
const COMPETENCIA = /^(\d{4})-(\d{2})$/;
const DATA = /^(\d{4})-(\d{2})-(\d{2})$/;
const HASH = /^[0-9a-f]{64}$/;
/** ISO 8601 com data, hora e fuso obrigatorio (Z ou +-HH:MM). */
const DATA_HORA_FUSO =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))$/;

function fail(code: HistoricoErrorCode, msg: string): never {
  throw new HistoricoError(code, msg);
}

/** `competencia` valida? ("AAAA-MM", mes 01-12, ano 2000-2100). */
export function isValidCompetencia(c: unknown): c is string {
  if (typeof c !== "string") return false;
  const m = COMPETENCIA.exec(c);
  if (!m) return false;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  return ano >= 2000 && ano <= 2100 && mes >= 1 && mes <= 12;
}

/** Data de calendario real em "AAAA-MM-DD"? */
function isValidDate(d: unknown): d is string {
  if (typeof d !== "string") return false;
  const m = DATA.exec(d);
  if (!m) return false;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (mes < 1 || mes > 12 || dia < 1) return false;
  const diasNoMes = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return dia <= diasNoMes;
}

/** Data e hora em ISO 8601 com fuso, com data e hora reais? (ERR-25) */
export function isValidIsoDateTime(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DATA_HORA_FUSO.exec(v);
  if (!m) return false;
  if (!isValidDate(`${m[1]}-${m[2]}-${m[3]}`)) return false;
  const hora = Number(m[4]);
  const minuto = Number(m[5]);
  const segundo = m[6] === undefined ? 0 : Number(m[6]);
  if (hora > 23 || minuto > 59 || segundo > 59) return false;
  if (m[7] !== "Z" && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;
  return true;
}

/** Texto de 1 a `max` caracteres? */
function isTextInRange(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= max;
}

export function isValidFileHash(h: unknown): h is string {
  return typeof h === "string" && HASH.test(h);
}

function isNonNegativeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/**
 * Valida um registro contra ENT-02 e devolve o proprio registro. Lanca
 * `HistoricoError` com o codigo da PRIMEIRA violacao, na ordem da tabela de
 * campos: banco/conta (ERR-08), contaRotulo (ERR-24), competencia (ERR-10),
 * periodo (ERR-11), totais e quantidade (ERR-12), hash (ERR-13), nomeArquivo
 * (ERR-24), importadoEm e substituidoEm (ERR-25). `substituidoEm` so e
 * conferido quando o objeto o traz e ele nao e nulo.
 */
export function validateStatementRecord<
  T extends StatementRecordInput & { substituidoEm?: string | null },
>(r: T): T {
  // banco: 1-40, kebab-case, diferente de "conta" (ERR-08)
  if (
    typeof r.banco !== "string" ||
    r.banco.length < 1 ||
    r.banco.length > 40 ||
    !KEBAB.test(r.banco) ||
    r.banco === BANCO_DESCONHECIDO
  ) {
    fail("EXTRATO_SEM_CONTA", `banco invalido: ${JSON.stringify(r.banco)}`);
  }
  // conta: 1-30, so algarismos (ERR-08)
  if (
    typeof r.conta !== "string" ||
    r.conta.length < 1 ||
    r.conta.length > 30 ||
    !DIGITOS.test(r.conta)
  ) {
    fail("EXTRATO_SEM_CONTA", `conta invalida: ${JSON.stringify(r.conta)}`);
  }
  // contaRotulo: 1-120 (ERR-24)
  if (!isTextInRange(r.contaRotulo, 120)) {
    fail("REGISTRO_TEXTO_INVALIDO", `contaRotulo invalido: ${JSON.stringify(r.contaRotulo)}`);
  }
  // competencia (ERR-10)
  if (!isValidCompetencia(r.competencia)) {
    fail("COMPETENCIA_INVALIDA", `competencia invalida: ${JSON.stringify(r.competencia)}`);
  }
  // periodo: datas validas, dentro da competencia, inicio <= fim (ERR-11)
  if (!isValidDate(r.periodoInicio) || !r.periodoInicio.startsWith(`${r.competencia}-`)) {
    fail("PERIODO_INVALIDO", `periodoInicio fora da competencia: ${JSON.stringify(r.periodoInicio)}`);
  }
  if (!isValidDate(r.periodoFim) || !r.periodoFim.startsWith(`${r.competencia}-`)) {
    fail("PERIODO_INVALIDO", `periodoFim fora da competencia: ${JSON.stringify(r.periodoFim)}`);
  }
  if (r.periodoInicio > r.periodoFim) {
    fail("PERIODO_INVALIDO", `periodoInicio ${r.periodoInicio} depois de periodoFim ${r.periodoFim}`);
  }
  // totais >= 0 inteiros; quantidade >= 1 inteira (ERR-12)
  if (!isNonNegativeInt(r.totalEntradaCentavos)) {
    fail("TOTAL_INVALIDO", `totalEntradaCentavos invalido: ${r.totalEntradaCentavos}`);
  }
  if (!isNonNegativeInt(r.totalSaidaCentavos)) {
    fail("TOTAL_INVALIDO", `totalSaidaCentavos invalido: ${r.totalSaidaCentavos}`);
  }
  if (!isNonNegativeInt(r.quantidadeLancamentos) || r.quantidadeLancamentos < 1) {
    fail("TOTAL_INVALIDO", `quantidadeLancamentos invalida: ${r.quantidadeLancamentos}`);
  }
  // hash (ERR-13)
  if (!isValidFileHash(r.hashArquivo)) {
    fail("HASH_INVALIDO", `hashArquivo invalido: ${JSON.stringify(r.hashArquivo)}`);
  }
  // nomeArquivo: 1-255, sem caminho (ERR-24)
  if (!isTextInRange(r.nomeArquivo, 255) || /[\\/]/.test(r.nomeArquivo)) {
    fail("REGISTRO_TEXTO_INVALIDO", `nomeArquivo invalido: ${JSON.stringify(r.nomeArquivo)}`);
  }
  // importadoEm e substituidoEm: ISO 8601 com fuso (ERR-25)
  if (!isValidIsoDateTime(r.importadoEm)) {
    fail("REGISTRO_DATA_INVALIDA", `importadoEm invalido: ${JSON.stringify(r.importadoEm)}`);
  }
  if (r.substituidoEm != null && !isValidIsoDateTime(r.substituidoEm)) {
    fail("REGISTRO_DATA_INVALIDA", `substituidoEm invalido: ${JSON.stringify(r.substituidoEm)}`);
  }
  return r;
}
