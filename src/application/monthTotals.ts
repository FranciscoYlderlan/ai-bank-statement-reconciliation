import { StatementHistoryRepository } from "./ports";
import {
  HistoricoError,
  StatementRecord,
  liquidoCentavos,
  statementKeyString,
} from "../domain/statementRecord";

/**
 * TOTAL DO MES (UC-03, RN-05) — soma UM registro por banco + conta da
 * competencia. A versao que saiu numa substituicao (`totaisAnteriores`) nunca
 * soma: so os totais atuais do registro contam.
 */

export interface MonthTotal {
  competencia: string;
  totalEntradaCentavos: number;
  totalSaidaCentavos: number;
  liquidoCentavos: number;
  /** quantos registros (banco + conta) entraram na soma. */
  registros: number;
}

/**
 * Soma os registros da competencia. Dois registros da mesma chave sao uma
 * violacao de RN-02: lanca ERR-14 em vez de somar duas importacoes.
 */
export function monthTotal(competencia: string, records: StatementRecord[]): MonthTotal {
  const seen = new Set<string>();
  let entrada = 0;
  let saida = 0;
  for (const r of records) {
    if (r.competencia !== competencia) continue;
    const ks = statementKeyString(r);
    if (seen.has(ks)) {
      throw new HistoricoError("REGISTRO_DUPLICADO", `dois registros da chave ${ks} no total do mes`);
    }
    seen.add(ks);
    entrada += r.totalEntradaCentavos;
    saida += r.totalSaidaCentavos;
  }
  return {
    competencia,
    totalEntradaCentavos: entrada,
    totalSaidaCentavos: saida,
    liquidoCentavos: liquidoCentavos({ totalEntradaCentavos: entrada, totalSaidaCentavos: saida }),
    registros: seen.size,
  };
}

export interface MonthView {
  /** competencias registradas, da mais recente para a mais antiga. */
  competencias: string[];
  /** competencia aberta; nula quando o historico esta vazio (FA-05). */
  selecionada: string | null;
  total: MonthTotal | null;
  registros: StatementRecord[];
}

/**
 * Carrega a tela do historico (UC-03 passos 2 e 3). Sem `competencia`, abre a
 * mais recente. Historico vazio: `selecionada` nula (FA-05). Falha de leitura:
 * ERR-09 sobe (FE-11).
 */
export async function loadMonthView(
  repo: StatementHistoryRepository,
  competencia?: string,
): Promise<MonthView> {
  const competencias = await repo.listCompetences();
  const selecionada = competencia ?? competencias[0] ?? null;
  if (selecionada === null) {
    return { competencias, selecionada: null, total: null, registros: [] };
  }
  const registros = await repo.listByCompetence(selecionada);
  return { competencias, selecionada, total: monthTotal(selecionada, registros), registros };
}
