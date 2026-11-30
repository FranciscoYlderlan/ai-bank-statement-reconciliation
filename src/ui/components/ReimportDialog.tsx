import { useEffect, useRef } from "react";
import { Button, Card } from "./ui";
import { formatCents } from "../../application/report";
import {
  StatementKey,
  StatementRecord,
  StatementRecordInput,
  liquidoCentavos,
  statementKeyString,
} from "../../domain/statementRecord";

/**
 * CONFIRMACAO DE REIMPORTACAO (CMP-02) — so apresentacao.
 *
 * Recebe as chaves que ja existem no historico e devolve a decisao do usuario:
 * `substituiu` ou `cancelou`. Nao importa store nem adapter: quem grava e quem
 * traduz o erro na mensagem do contrato e o app (T7). O diálogo so mostra.
 *
 * Estados de CMP-02:
 * - vazio: sem conflito o diálogo nao aparece (devolve `null`);
 * - carregando: depois de "Substituir", indica a gravacao e trava os botoes;
 * - preenchido: uma linha por chave, registrado ao lado do novo, diferenca
 *   destacada;
 * - erro: a mensagem do ERR (ERR-07 ou ERR-14) no topo; tentar de novo, cancelar;
 * - sucesso: o diálogo fecha (devolve `null`) e o app abre o relatorio;
 * - desabilitado: nao se aplica.
 */

/** Uma chave que ja existe: o que esta registrado e o que chega agora. */
export interface ReimportConflict {
  key: StatementKey;
  /** rotulo da conta para exibir (`AccountRef.label`). */
  contaRotulo: string;
  registrado: StatementRecord;
  novo: StatementRecordInput;
}

export type ReimportDialogState =
  | { phase: "preenchido" }
  | { phase: "carregando" }
  /** `message`: a mensagem do contrato, ja traduzida pelo app. */
  | { phase: "erro"; message: string }
  | { phase: "sucesso" };

export function ReimportDialog({
  conflicts,
  state,
  onSubstituiu,
  onCancelou,
}: {
  conflicts: ReimportConflict[];
  state: ReimportDialogState;
  onSubstituiu: () => void;
  onCancelou: () => void;
}) {
  // Trava sincrona: o duplo clique chega antes de o app trocar o estado para
  // `carregando`, entao o `disabled` sozinho nao segura o segundo clique.
  const decidiu = useRef(false);
  useEffect(() => {
    // so libera de novo quando o app devolve o diálogo para uma decisao
    if (state.phase === "preenchido" || state.phase === "erro") decidiu.current = false;
  }, [state]);

  if (conflicts.length === 0 || state.phase === "sucesso") return null;

  const carregando = state.phase === "carregando";

  function decidir(acao: () => void) {
    if (carregando || decidiu.current) return;
    decidiu.current = true;
    acao();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reimport-title"
      aria-busy={carregando}
    >
      <Card className="max-h-[90vh] w-full max-w-3xl space-y-5 overflow-y-auto p-6">
        <div className="space-y-1">
          <span className="competence-tag">Histórico</span>
          <h2 id="reimport-title" className="font-display text-xl font-bold tracking-tight text-ink">
            {conflicts.length === 1
              ? "Este mês desta conta já está no histórico"
              : `${conflicts.length} meses já estão no histórico`}
          </h2>
          <p className="text-sm text-ink-soft">
            Substituir troca o total registrado pelo novo. Cancelar não grava nada.
          </p>
        </div>

        {state.phase === "erro" && (
          <div role="alert" className="rounded-card border border-saida/30 bg-saida-soft p-3 text-sm text-saida">
            {state.message}
          </div>
        )}

        <div className="space-y-4">
          {conflicts.map((c) => (
            <ConflictRow key={statementKeyString(c.key)} conflict={c} />
          ))}
        </div>

        {carregando && (
          <p className="text-sm text-ink-soft" role="status" aria-live="polite">
            Gravando no histórico…
          </p>
        )}

        <div className="flex flex-wrap justify-end gap-3">
          <Button variant="ghost" onClick={() => decidir(onCancelou)} disabled={carregando}>
            Cancelar
          </Button>
          <Button
            variant="primary"
            onClick={() => decidir(onSubstituiu)}
            disabled={carregando}
            aria-busy={carregando}
          >
            {carregando ? "Gravando…" : state.phase === "erro" ? "Tentar de novo" : "Substituir"}
          </Button>
        </div>
      </Card>
    </div>
  );
}

function ConflictRow({ conflict }: { conflict: ReimportConflict }) {
  const { key, contaRotulo, registrado, novo } = conflict;
  const linhas: { rotulo: string; antes: number; depois: number; cls: string }[] = [
    {
      rotulo: "Entradas",
      antes: registrado.totalEntradaCentavos,
      depois: novo.totalEntradaCentavos,
      cls: "text-entrada",
    },
    {
      rotulo: "Saídas",
      antes: registrado.totalSaidaCentavos,
      depois: novo.totalSaidaCentavos,
      cls: "text-saida",
    },
    {
      rotulo: "Líquido",
      antes: liquidoCentavos(registrado),
      depois: liquidoCentavos(novo),
      cls: "text-ink",
    },
  ];

  return (
    <div className="overflow-hidden rounded-card border border-line">
      <div className="flex flex-wrap items-baseline justify-between gap-2 bg-surface-muted px-3 py-2">
        <span className="font-display text-sm font-semibold text-ink">
          {key.banco} · {contaRotulo}
        </span>
        <span className="font-mono text-xs text-ink-soft">{key.competencia}</span>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs uppercase tracking-wide text-ink-soft">
            <th className="p-3 font-semibold" />
            <th className="p-3 text-right font-semibold">Registrado</th>
            <th className="p-3 text-right font-semibold">Novo</th>
          </tr>
        </thead>
        <tbody>
          {linhas.map((l) => {
            const mudou = l.antes !== l.depois;
            return (
              <tr key={l.rotulo} className="border-t border-line">
                <td className="p-3 font-display font-semibold">{l.rotulo}</td>
                <td className={`p-3 text-right font-mono ${l.cls}`}>{formatCents(l.antes)}</td>
                <td
                  className={`p-3 text-right font-mono ${l.cls} ${mudou ? "bg-cofre-soft font-semibold" : ""}`}
                >
                  {formatCents(l.depois)}
                  {mudou ? <span className="sr-only"> (diferente do registrado)</span> : null}
                </td>
              </tr>
            );
          })}
          <tr className="border-t border-line text-xs text-ink-soft">
            <td className="p-3 font-display font-semibold">Arquivo</td>
            <td className="break-all p-3 text-right">{registrado.nomeArquivo}</td>
            <td className="break-all p-3 text-right">{novo.nomeArquivo}</td>
          </tr>
          <tr className="border-t border-line text-xs text-ink-soft">
            <td className="p-3 font-display font-semibold">Importado em</td>
            <td className="p-3 text-right font-mono">{dataHora(registrado.importadoEm)}</td>
            <td className="p-3 text-right font-mono">{dataHora(novo.importadoEm)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

/** ISO 8601 → "DD/MM/AAAA HH:mm" no fuso local; texto invalido passa como veio. */
function dataHora(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
