import { describe, it, expect } from "vitest";
import {
  EstadoNavegacao,
  Screen,
  aoAbrirHistorico,
  aoClicarNaEngrenagem,
  aoFecharHistorico,
  aoFecharSettings,
} from "../src/ui/navigation";

/**
 * T-NAV — a engrenagem leva e traz, e o "Voltar" nunca prende ninguém.
 *
 * O bug que originou estes testes só aparecia numa SEQUÊNCIA: clicar na
 * engrenagem duas vezes gravava `returnTo = "settings"`, e a partir dali o
 * "← Voltar" mandava o usuário para a tela em que ele já estava. O app ficava
 * preso nas Configurações. Um teste de clique único jamais pegaria isso.
 */

const em = (screen: Screen, returnTo: Screen = "main"): EstadoNavegacao => ({ screen, returnTo });

/** Aplica uma sequência de cliques, como o usuário faria. */
function clicar(inicial: EstadoNavegacao, ...acoes: ("engrenagem" | "voltar")[]) {
  return acoes.reduce(
    (e, a) => (a === "engrenagem" ? aoClicarNaEngrenagem(e) : aoFecharSettings(e)),
    inicial,
  );
}

describe("T-NAV — a engrenagem é um interruptor", () => {
  it("leva às Configurações e lembra de onde veio", () => {
    expect(clicar(em("report"), "engrenagem")).toEqual({ screen: "settings", returnTo: "report" });
  });

  it("clicada de novo, VOLTA", () => {
    expect(clicar(em("report"), "engrenagem", "engrenagem").screen).toBe("report");
  });

  it("o bug: dois cliques na engrenagem e depois Voltar", () => {
    // era exatamente isto que travava — o segundo clique gravava
    // returnTo = "settings" e o Voltar virava um nada
    const fim = clicar(em("main"), "engrenagem", "engrenagem", "voltar");
    expect(fim.screen).not.toBe("settings");
  });

  it("três, cinco, dez cliques: nunca sobra preso", () => {
    for (let n = 1; n <= 10; n++) {
      const cliques = Array.from({ length: n }, () => "engrenagem" as const);
      const fim = clicar(em("main"), ...cliques);
      // ímpar entra, par volta — e o Voltar sempre resolve
      expect(aoFecharSettings(fim).screen).toBe("main");
    }
  });

  it("returnTo NUNCA guarda 'settings'", () => {
    let estado = em("report");
    for (let i = 0; i < 6; i++) estado = aoClicarNaEngrenagem(estado);
    expect(estado.returnTo).not.toBe("settings");
  });

  it("de qualquer tela, ida e volta devolvem a mesma tela", () => {
    for (const tela of ["onboarding", "main", "report"] as Screen[]) {
      expect(clicar(em(tela), "engrenagem", "voltar").screen).toBe(tela);
    }
  });
});

describe("T-NAV — o Voltar nunca prende", () => {
  it("volta para a tela de origem", () => {
    expect(aoFecharSettings(em("settings", "report")).screen).toBe("report");
  });

  it("estado corrompido (returnTo = settings) ainda assim libera o usuário", () => {
    // cinto e suspensório: mesmo que algo grave "settings" ali, sair funciona
    expect(aoFecharSettings(em("settings", "settings")).screen).toBe("main");
    expect(aoClicarNaEngrenagem(em("settings", "settings")).screen).toBe("main");
  });

  it("Voltar duas vezes não faz nada de estranho", () => {
    expect(clicar(em("main"), "engrenagem", "voltar", "voltar").screen).toBe("main");
  });
});

/**
 * T-NAV — o Histórico (NAV-04 a NAV-06, NAV-10).
 *
 * O Histórico tem o próprio "Voltar", separado do das Configurações. O risco é
 * o mesmo do bug da engrenagem: uma sequência de cliques que faz o "Voltar"
 * apontar para a tela errada.
 */
type Acao = "engrenagem" | "voltar" | "historico" | "voltar-historico";

function navegar(inicial: EstadoNavegacao, ...acoes: Acao[]) {
  return acoes.reduce((e, a) => {
    switch (a) {
      case "engrenagem":
        return aoClicarNaEngrenagem(e);
      case "voltar":
        return aoFecharSettings(e);
      case "historico":
        return aoAbrirHistorico(e);
      case "voltar-historico":
        return aoFecharHistorico(e);
    }
  }, inicial);
}

describe("T-NAV — Histórico", () => {
  it("NAV-04: da tela principal abre o histórico", () => {
    expect(navegar(em("main"), "historico").screen).toBe("history");
  });

  it("NAV-05: do relatório abre o histórico", () => {
    expect(navegar(em("report"), "historico").screen).toBe("history");
  });

  it("NAV-06: o Voltar do histórico volta à origem", () => {
    expect(navegar(em("main"), "historico", "voltar-historico").screen).toBe("main");
    expect(navegar(em("report"), "historico", "voltar-historico").screen).toBe("report");
  });

  it("NAV-10: histórico → engrenagem → engrenagem volta ao histórico", () => {
    const ida = navegar(em("report"), "historico", "engrenagem");
    expect(ida.screen).toBe("settings");
    expect(navegar(ida, "engrenagem").screen).toBe("history");
  });

  it("NAV-10: o Voltar das Configurações também leva ao histórico", () => {
    expect(navegar(em("report"), "historico", "engrenagem", "voltar").screen).toBe("history");
  });

  it("depois das Configurações, o Voltar do histórico ainda volta à origem", () => {
    for (const origem of ["main", "report"] as const) {
      const fim = navegar(
        em(origem),
        "historico",
        "engrenagem",
        "engrenagem",
        "engrenagem",
        "voltar",
        "voltar-historico",
      );
      expect(fim.screen).toBe(origem);
    }
  });

  it("abrir o histórico duas vezes não troca a origem", () => {
    expect(navegar(em("report"), "historico", "historico", "voltar-historico").screen).toBe("report");
  });

  it("estado sem origem gravada: o Voltar do histórico vai à tela principal", () => {
    expect(aoFecharHistorico(em("history")).screen).toBe("main");
  });

  it("returnTo das Configurações nunca guarda 'settings', mesmo a partir do histórico", () => {
    let estado = navegar(em("main"), "historico");
    for (let i = 0; i < 6; i++) {
      estado = aoClicarNaEngrenagem(estado);
      expect(estado.returnTo).not.toBe("settings");
    }
  });
});
