/**
 * NAVEGACAO — as unicas duas transicoes que o app tem, isoladas como funcoes
 * puras.
 *
 * Isto virou arquivo proprio por causa de um bug real: a engrenagem gravava
 * `returnTo` a CADA clique, entao clicar nela duas vezes gravava
 * `returnTo = "settings"`. O "← Voltar" passava a mandar o usuario para a tela
 * em que ele ja estava — nada acontecia, e o app ficava preso nas
 * Configuracoes. O botao nao estava quebrado: ele obedecia, so que para o lugar
 * errado.
 *
 * Bug de navegacao e barato de escrever e caro de achar, porque so aparece numa
 * SEQUENCIA de cliques. Com as transicoes puras, a sequencia vira teste.
 *
 * O Historico (NAV-04 a NAV-06, NAV-10) tem o PROPRIO "voltar", separado do
 * das Configuracoes. Com um campo so, abrir a engrenagem a partir do historico
 * sobrescreveria a origem dele, e o "Voltar" do historico deixaria de levar a
 * tela principal ou ao relatorio.
 */

export type Screen = "onboarding" | "main" | "report" | "settings" | "history";

/** De onde se abre o historico (NAV-04: tela principal; NAV-05: relatorio). */
export type OrigemHistorico = "main" | "report";

export interface EstadoNavegacao {
  screen: Screen;
  /** para onde o "voltar" das Configuracoes leva. NUNCA "settings". */
  returnTo: Screen;
  /** para onde o "Voltar" do historico leva (NAV-06). Ausente: tela principal. */
  historyReturnTo?: OrigemHistorico;
}

/** A tela para onde e seguro voltar. */
function destinoSeguro(returnTo: Screen): Screen {
  return returnTo === "settings" ? "main" : returnTo;
}

/**
 * A engrenagem e um INTERRUPTOR: leva as Configuracoes e traz de volta.
 * `returnTo` so e gravado na IDA — e nunca com "settings".
 */
export function aoClicarNaEngrenagem(estado: EstadoNavegacao): EstadoNavegacao {
  if (estado.screen === "settings") {
    return { ...estado, screen: destinoSeguro(estado.returnTo) };
  }
  // NAV-10: do historico, a engrenagem grava returnTo = "history"; a origem do
  // historico (historyReturnTo) fica intacta.
  return { ...estado, screen: "settings", returnTo: estado.screen };
}

/** O "← Voltar" das Configuracoes. */
export function aoFecharSettings(estado: EstadoNavegacao): EstadoNavegacao {
  return { ...estado, screen: destinoSeguro(estado.returnTo) };
}

/**
 * Abre o historico (NAV-04 e NAV-05) e lembra a origem. Ja no historico, nada
 * muda: abrir de novo nao pode trocar a origem por "history".
 */
export function aoAbrirHistorico(estado: EstadoNavegacao): EstadoNavegacao {
  if (estado.screen === "history") return estado;
  const origem: OrigemHistorico = estado.screen === "report" ? "report" : "main";
  return { ...estado, screen: "history", historyReturnTo: origem };
}

/** O "← Voltar" do historico (NAV-06): volta a tela de origem. */
export function aoFecharHistorico(estado: EstadoNavegacao): EstadoNavegacao {
  return { ...estado, screen: estado.historyReturnTo ?? "main" };
}
