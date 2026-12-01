import { HistoricoError } from "../domain/statementRecord";

/**
 * MENSAGENS DO HISTORICO — codigo do ERR -> mensagem ao usuario, copiada do
 * catalogo do contrato (05-erros.md, ERR-07 a ERR-14, ERR-24 e ERR-25).
 *
 * A tela nunca mostra `HistoricoError.message` (e so para log e teste): mostra
 * a mensagem daqui. Duas condicoes diferentes nunca dividem a mesma frase.
 */
export const HISTORICO_MENSAGENS = {
  HISTORICO_FALHA_GRAVAR:
    "Não consegui gravar o histórico deste extrato. A planilha foi gerada. Tente gravar de novo.", // ERR-07
  EXTRATO_SEM_CONTA:
    "Não identifiquei o banco e a conta deste extrato. Escolha ou digite os dois para gravar no histórico.", // ERR-08
  HISTORICO_INDISPONIVEL: "Não consegui abrir o histórico. Feche e abra o app e tente de novo.", // ERR-09
  COMPETENCIA_INVALIDA: "O mês deste extrato veio inválido. O histórico não foi alterado.", // ERR-10
  PERIODO_INVALIDO: "O período deste extrato não fecha com o mês. O histórico não foi alterado.", // ERR-11
  TOTAL_INVALIDO: "Os totais deste extrato vieram inválidos. O histórico não foi alterado.", // ERR-12
  HASH_INVALIDO: "Não consegui identificar este arquivo. O histórico não foi alterado.", // ERR-13
  REGISTRO_DUPLICADO:
    "Este banco, conta e mês já têm registro. Importe de novo para escolher substituir ou cancelar.", // ERR-14
  REGISTRO_TEXTO_INVALIDO:
    "O nome da conta ou do arquivo veio inválido. O histórico não foi alterado.", // ERR-24
  REGISTRO_DATA_INVALIDA: "A data da importação veio inválida. O histórico não foi alterado.", // ERR-25
} as const;

export type HistoricoMensagemCodigo = keyof typeof HISTORICO_MENSAGENS;

/** O codigo do ERR de um erro qualquer; erro desconhecido do historico vira ERR-09. */
export function codigoDoHistorico(e: unknown): HistoricoMensagemCodigo {
  if (e instanceof HistoricoError && e.code in HISTORICO_MENSAGENS) {
    return e.code as HistoricoMensagemCodigo;
  }
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code in HISTORICO_MENSAGENS) {
    return code as HistoricoMensagemCodigo;
  }
  return "HISTORICO_INDISPONIVEL";
}

/** A mensagem do contrato para o erro. */
export function mensagemDoHistorico(e: unknown): string {
  return HISTORICO_MENSAGENS[codigoDoHistorico(e)];
}

/** So ERR-07 oferece "Tentar de novo" no relatorio (CMP-04). */
export function podeTentarDeNovo(code: HistoricoMensagemCodigo): boolean {
  return code === "HISTORICO_FALHA_GRAVAR";
}
