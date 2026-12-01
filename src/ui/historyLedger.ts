import { StatementHistoryRepository } from "../application/ports";
import { loadMonthView } from "../application/monthTotals";
import { MemoryLedger } from "../adapters/repo/memoryLedger";
import { SqliteLedger } from "../adapters/repo/sqliteLedger";
import { TauriSqlExecutor } from "../adapters/tauri/tauriSqlExecutor";
import { isTauri } from "../adapters/tauri/invoke";
import { HistoricoError } from "../domain/statementRecord";
import type { HistoryPage } from "./screens/History";

/**
 * O HISTORICO certo para o ambiente, como o `createTextStore` das regras:
 * - no Tauri, `SqliteLedger` sobre `sqlite:historico.db` (RNF-02);
 * - no navegador puro (`npm run dev`), um `MemoryLedger` da sessao, com aviso
 *   no console: some ao recarregar a pagina, nao e o caminho de producao.
 *
 * Um ledger so por app. A abertura que falha (ERR-09, AC-11) nao fica
 * guardada: a proxima chamada tenta abrir de novo ("Tentar de novo").
 *
 * Este ledger e so o HISTORICO. O dedup de lancamentos de cada execucao segue
 * num `MemoryLedger` novo, criado pelo `engine.ts` (igual a antes).
 */

export type HistoryOpener = () => Promise<StatementHistoryRepository>;

export function createHistoryOpener(
  deps: {
    tauri?: () => boolean;
    openSqlite?: () => Promise<StatementHistoryRepository>;
    logger?: Pick<Console, "warn">;
  } = {},
): HistoryOpener {
  const tauri = deps.tauri ?? isTauri;
  const openSqlite = deps.openSqlite ?? (() => SqliteLedger.open(new TauriSqlExecutor()));
  const logger = deps.logger ?? console;
  let aberto: Promise<StatementHistoryRepository> | null = null;

  return () => {
    if (!aberto) {
      if (tauri()) {
        aberto = openSqlite().catch((e: unknown) => {
          aberto = null;
          throw e instanceof HistoricoError
            ? e
            : new HistoricoError("HISTORICO_INDISPONIVEL", "falha ao abrir o historico", e);
        });
      } else {
        logger.warn(
          "[historico] backend nativo indisponivel — o historico fica so na memoria desta " +
            "pagina e some ao recarregar. Rode com 'npm run tauri dev'.",
        );
        aberto = Promise.resolve(new MemoryLedger());
      }
    }
    return aberto;
  };
}

/** O historico do app (um por processo). */
export const openHistory: HistoryOpener = createHistoryOpener();

/**
 * Carga da tela do historico (CMP-03): competencias, registros e total do mes
 * ja somado (RN-05, `loadMonthView`). Falha de abertura ou leitura: ERR-09.
 */
export function historyPageLoader(open: HistoryOpener) {
  return async (competencia?: string): Promise<HistoryPage> => {
    const repo = await open();
    const view = await loadMonthView(repo, competencia);
    return {
      competencias: view.competencias,
      competencia: view.selecionada,
      registros: view.registros,
      total: {
        entradaCentavos: view.total?.totalEntradaCentavos ?? 0,
        saidaCentavos: view.total?.totalSaidaCentavos ?? 0,
        liquidoCentavos: view.total?.liquidoCentavos ?? 0,
      },
    };
  };
}

/** Agora em ISO 8601 com o fuso local (ex.: "2026-08-01T10:00:00-03:00"). */
export function agoraIsoComFuso(d: Date = new Date()): string {
  const p = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sinal = off >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sinal}${p(off / 60)}:${p(off % 60)}`
  );
}
