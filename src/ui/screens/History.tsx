import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, EmptyState, SectionTitle, Select } from "../components/ui";
import { formatCents } from "../../application/report";
import { StatementRecord, liquidoCentavos } from "../../domain/statementRecord";

/**
 * PAINEL DO HISTORICO (CMP-03) — so apresentacao.
 *
 * A tela nao conhece store nem adapter: recebe uma funcao de carga e devolve
 * eventos (`voltou`, `escolheu-competencia`, `tentou-de-novo`). Quem le o
 * SQLite, soma o total do mes (RN-05) e traduz o erro na mensagem do contrato
 * e o app (T7). A tela nao soma nada: mostra o total que recebe.
 *
 * Estados de CMP-03:
 * - vazio: "Nenhum extrato registrado ainda." e so "Voltar" (AC-18);
 * - carregando: indicacao de leitura; "Voltar" segue disponivel;
 * - preenchido: seletor de competencia, total do mes e tabela dos registros;
 * - erro: a mensagem de ERR-09, "Tentar de novo" e "Voltar" (AC-19);
 * - sucesso: igual a preenchido; desabilitado: nao se aplica.
 */

/** Total do mes de uma competencia, ja somado pelo app (RN-05). */
export interface HistoryMonthTotal {
  entradaCentavos: number;
  saidaCentavos: number;
  liquidoCentavos: number;
}

/** O que a carga devolve. `competencias` vazio = estado `vazio`. */
export interface HistoryPage {
  /** da mais recente para a mais antiga. */
  competencias: string[];
  /** a competencia mostrada; sem pedido, a mais recente. */
  competencia: string | null;
  registros: StatementRecord[];
  total: HistoryMonthTotal;
}

/**
 * Carrega uma competencia. Sem argumento, a mais recente (estado inicial de
 * `historico` em 06-navegacao.md). Lanca em falha de leitura (ERR-09).
 */
export type HistoryLoader = (competencia?: string) => Promise<HistoryPage>;

type View =
  | { kind: "carregando"; anterior: HistoryPage | null }
  | { kind: "vazio" }
  | { kind: "preenchido"; page: HistoryPage }
  | { kind: "erro"; message: string; competencia?: string };

export function History({
  load,
  mensagemDeErro,
  onVoltou,
  onEscolheuCompetencia,
  onTentouDeNovo,
}: {
  load: HistoryLoader;
  /** traduz o erro da carga na mensagem do contrato (ERR-09). */
  mensagemDeErro: (e: unknown) => string;
  onVoltou: () => void;
  onEscolheuCompetencia?: (competencia: string) => void;
  onTentouDeNovo?: () => void;
}) {
  const [view, setView] = useState<View>({ kind: "carregando", anterior: null });
  // so a resposta do pedido mais recente vale: trocar de competencia rapido
  // nao pode deixar a tela mostrando o mes anterior
  const pedido = useRef(0);

  const carregar = useCallback(
    async (competencia?: string) => {
      const id = ++pedido.current;
      setView((v) => ({
        kind: "carregando",
        anterior: v.kind === "preenchido" ? v.page : v.kind === "carregando" ? v.anterior : null,
      }));
      try {
        const page = await load(competencia);
        if (id !== pedido.current) return;
        setView(page.competencias.length === 0 ? { kind: "vazio" } : { kind: "preenchido", page });
      } catch (e) {
        if (id !== pedido.current) return;
        setView({ kind: "erro", message: mensagemDeErro(e), competencia });
      }
    },
    [load, mensagemDeErro],
  );

  useEffect(() => {
    void carregar();
    return () => {
      // desmontou: descarta a resposta pendente
      pedido.current++;
    };
  }, [carregar]);

  function escolher(competencia: string) {
    onEscolheuCompetencia?.(competencia);
    void carregar(competencia);
  }

  function tentarDeNovo() {
    if (view.kind !== "erro") return;
    onTentouDeNovo?.();
    void carregar(view.competencia);
  }

  return (
    <div className="mx-auto max-w-4xl space-y-8 p-6 md:p-8">
      <div className="flex items-center justify-between">
        <div className="space-y-1">
          <span className="competence-tag">Histórico</span>
          <h2 className="font-display text-2xl font-bold tracking-tight">Extratos registrados</h2>
        </div>
        <Button variant="subtle" onClick={onVoltou}>
          ← Voltar
        </Button>
      </div>

      {view.kind === "carregando" && (
        <p className="text-sm text-ink-soft" role="status" aria-live="polite">
          Lendo o histórico…
        </p>
      )}

      {view.kind === "vazio" && <EmptyState title="Nenhum extrato registrado ainda." />}

      {view.kind === "erro" && (
        <div className="space-y-3" role="alert">
          <EmptyState tone="error" title={view.message} />
          <div className="flex justify-center">
            <Button variant="ghost" onClick={tentarDeNovo}>
              Tentar de novo
            </Button>
          </div>
        </div>
      )}

      {view.kind === "preenchido" && <Painel page={view.page} onEscolher={escolher} />}
    </div>
  );
}

function Painel({
  page,
  onEscolher,
}: {
  page: HistoryPage;
  onEscolher: (competencia: string) => void;
}) {
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-[minmax(10rem,14rem)_1fr] sm:items-end">
        <label className="block space-y-1.5">
          <span className="font-display text-xs font-semibold uppercase tracking-wide text-ink-soft">
            Competência
          </span>
          <Select value={page.competencia ?? ""} onChange={(e) => onEscolher(e.target.value)}>
            {page.competencias.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
        </label>
        <div className="grid grid-cols-3 gap-3">
          <Total rotulo="Entradas do mês" valor={page.total.entradaCentavos} cls="text-entrada" />
          <Total rotulo="Saídas do mês" valor={page.total.saidaCentavos} cls="text-saida" />
          <Total rotulo="Líquido do mês" valor={page.total.liquidoCentavos} cls="text-ink" />
        </div>
      </div>

      <div className="space-y-3">
        <SectionTitle hint="um registro por banco e conta">Registros</SectionTitle>
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-muted text-left text-xs uppercase tracking-wide text-ink-soft">
                <th className="p-3 font-semibold">Banco</th>
                <th className="p-3 font-semibold">Conta</th>
                <th className="p-3 font-semibold">Período</th>
                <th className="p-3 text-right font-semibold">Entradas</th>
                <th className="p-3 text-right font-semibold">Saídas</th>
                <th className="p-3 text-right font-semibold">Líquido</th>
                <th className="p-3 text-right font-semibold">Quantidade</th>
                <th className="p-3 font-semibold">Arquivo</th>
                <th className="p-3 font-semibold">Importado em</th>
                <th className="p-3 font-semibold">Substituído em</th>
              </tr>
            </thead>
            <tbody>
              {page.registros.map((r) => (
                <tr key={r.id} className="border-t border-line">
                  <td className="p-3 font-display font-semibold">{r.banco}</td>
                  <td className="p-3">{r.contaRotulo}</td>
                  <td className="p-3 font-mono text-xs">
                    {dataBr(r.periodoInicio)} a {dataBr(r.periodoFim)}
                  </td>
                  <td className="p-3 text-right font-mono text-entrada">
                    {formatCents(r.totalEntradaCentavos)}
                  </td>
                  <td className="p-3 text-right font-mono text-saida">
                    {formatCents(r.totalSaidaCentavos)}
                  </td>
                  <td className="p-3 text-right font-mono">{formatCents(liquidoCentavos(r))}</td>
                  <td className="p-3 text-right font-mono">{r.quantidadeLancamentos}</td>
                  <td className="break-all p-3 text-xs text-ink-soft">{r.nomeArquivo}</td>
                  <td className="p-3 font-mono text-xs text-ink-soft">
                    {dataBr(r.importadoEm.slice(0, 10))}
                  </td>
                  <td className="p-3 font-mono text-xs text-ink-soft">
                    {r.substituidoEm ? (
                      <>
                        {dataBr(r.substituidoEm.slice(0, 10))}
                        <span className="ml-2 rounded-pill bg-cofre-soft px-2 py-0.5 font-sans font-semibold text-cofre">
                          substituído
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}

function Total({ rotulo, valor, cls }: { rotulo: string; valor: number; cls: string }) {
  return (
    <Card className="p-3">
      <p className="text-xs text-ink-soft">{rotulo}</p>
      <p className={`font-mono text-base font-semibold ${cls}`}>{formatCents(valor)}</p>
    </Card>
  );
}

/** "AAAA-MM-DD" → "DD/MM/AAAA"; outro formato passa como veio. */
function dataBr(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}
