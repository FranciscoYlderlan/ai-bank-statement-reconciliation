// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { createElement } from "react";
import { useStore } from "../src/ui/store";
import { HistorySeal } from "../src/ui/screens/Report";
import { History, HistoryPage } from "../src/ui/screens/History";
import { Main } from "../src/ui/screens/Main";

type SealProps = Parameters<typeof HistorySeal>[0];
const seal = (p: SealProps) => createElement(HistorySeal, p);
import { HISTORICO_MENSAGENS } from "../src/ui/historyMessages";
import { HistoryOutcome } from "../src/ui/engine";
import { HistoryConflict } from "../src/application/statementHistory";
import { StatementRecord } from "../src/domain/statementRecord";

afterEach(() => cleanup());

const REG: StatementRecord = {
  id: 1,
  banco: "pagbank",
  conta: "123",
  contaRotulo: "PagBank - Conta 123",
  competencia: "2026-07",
  periodoInicio: "2026-07-01",
  periodoFim: "2026-07-31",
  totalEntradaCentavos: 100000,
  totalSaidaCentavos: 0,
  quantidadeLancamentos: 3,
  hashArquivo: "a".repeat(64),
  nomeArquivo: "a.csv",
  estrategiaLeitura: null,
  importadoEm: "2026-08-01T10:00:00-03:00",
  substituidoEm: null,
  totaisAnteriores: null,
} as unknown as StatementRecord;

describe("store: navegacao do historico (NAV-04 a NAV-06, NAV-10)", () => {
  it("relatorio -> historico -> engrenagem -> engrenagem -> Voltar volta ao relatorio", () => {
    useStore.setState({ screen: "report", returnTo: "main", historyReturnTo: "main" });
    const s = () => useStore.getState();
    s().abrirHistorico();
    expect(s().screen).toBe("history");
    s().openSettings();
    expect(s().screen).toBe("settings");
    s().openSettings();
    expect(s().screen).toBe("history");
    s().fecharHistorico();
    expect(s().screen).toBe("report");
  });

  it("tela principal -> historico -> Voltar volta a tela principal (NAV-04, NAV-06)", () => {
    useStore.setState({ screen: "main", historyReturnTo: "report" });
    useStore.getState().abrirHistorico();
    useStore.getState().fecharHistorico();
    expect(useStore.getState().screen).toBe("main");
  });
});

describe("store: diálogo de reimportacao (CMP-02)", () => {
  const conflito: HistoryConflict = {
    chave: { banco: "pagbank", conta: "123", competencia: "2026-07" },
    registrado: REG,
    novo: { ...REG, totalEntradaCentavos: 200000, hashArquivo: "b".repeat(64), nomeArquivo: "b.csv" },
  };

  it("'Substituir' poe o diálogo em carregando e responde ao motor", async () => {
    const p = useStore.getState().historyHooks().decidirReimportacao([conflito]);
    expect(useStore.getState().reimportacao?.state).toEqual({ phase: "preenchido" });
    expect(useStore.getState().reimportacao?.conflitos[0].contaRotulo).toBe("PagBank - Conta 123");
    useStore.getState().decidirReimportacao("substituir");
    // duplo clique: a segunda resposta e ignorada
    useStore.getState().decidirReimportacao("cancelar");
    expect(await p).toBe("substituir");
    expect(useStore.getState().reimportacao?.state).toEqual({ phase: "carregando" });
  });

  it("'Cancelar' fecha o diálogo e volta a tela principal com os arquivos (FA-03)", async () => {
    useStore.setState({ extName: "b.csv", extBytes: new Uint8Array([1]), running: true });
    const p = useStore.getState().historyHooks().decidirReimportacao([conflito]);
    useStore.getState().decidirReimportacao("cancelar");
    expect(await p).toBe("cancelar");
    useStore.getState().pararConciliacao(null);
    const s = useStore.getState();
    expect([s.screen, s.running, s.reimportacao, s.extName]).toEqual(["main", false, null, "b.csv"]);
  });

  it("pedido de banco e conta (FA-11) responde ao motor", async () => {
    const p = useStore.getState().historyHooks().informarContas(
      [{ code: "EXTRATO_SEM_CONTA", accountId: "conta", accountLabel: "Conta", competencias: ["2026-07"] }],
      HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA,
    );
    expect(useStore.getState().contasPendentes?.mensagem).toBe(HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA);
    useStore.getState().responderContas({ conta: { banco: "pagbank", conta: "123" } });
    expect(await p).toEqual({ conta: { banco: "pagbank", conta: "123" } });
    expect(useStore.getState().contasPendentes).toBeNull();
  });
});

describe("store: 'Tentar de novo' do selo", () => {
  const erro07: HistoryOutcome = {
    kind: "erro",
    code: "HISTORICO_FALHA_GRAVAR",
    message: HISTORICO_MENSAGENS.HISTORICO_FALHA_GRAVAR,
    podeTentarDeNovo: true,
  };

  it("ERR-07: chama so a gravacao do historico e atualiza o selo", async () => {
    const retry = vi.fn(async (): Promise<HistoryOutcome> => ({ kind: "registrado", totais: [] }));
    useStore.setState({ historico: erro07, retryHistorico: retry, gravandoHistorico: false });
    await useStore.getState().tentarHistoricoDeNovo();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(useStore.getState().historico?.kind).toBe("registrado");
  });

  it("outro erro (ERR-14) nao tenta de novo", async () => {
    const retry = vi.fn();
    useStore.setState({
      historico: { ...erro07, code: "REGISTRO_DUPLICADO", podeTentarDeNovo: false },
      retryHistorico: retry,
    });
    await useStore.getState().tentarHistoricoDeNovo();
    expect(retry).not.toHaveBeenCalled();
  });
});

describe("HistorySeal (CMP-04)", () => {
  const noop = () => {};

  it("vazio: sem historico nao aparece", () => {
    const { container } = render(
      seal({ historico: null, gravando: false, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(container.innerHTML).toBe("");
  });

  it("preenchido: 'Registrado no histórico' com o total do mes", () => {
    render(
      seal({ historico: {
          kind: "registrado",
          totais: [
            { competencia: "2026-07", totalEntradaCentavos: 150000, totalSaidaCentavos: 0, liquidoCentavos: 150000, registros: 2 },
          ],
        }, gravando: false, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(screen.getByText("Registrado no histórico")).toBeTruthy();
    expect(screen.getByText("2026-07")).toBeTruthy();
    expect(screen.getAllByText(/1\.500,00/).length).toBeGreaterThan(0);
  });

  it("preenchido: 'Substituído no histórico'", () => {
    render(
      seal({ historico: { kind: "substituido", totais: [] }, gravando: false, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(screen.getByText("Substituído no histórico")).toBeTruthy();
  });

  it("erro ERR-07: mensagem, 'Tentar de novo' e 'Ver histórico'", () => {
    const tentar = vi.fn();
    const ver = vi.fn();
    render(
      seal({ historico: { kind: "erro", code: "HISTORICO_FALHA_GRAVAR", message: HISTORICO_MENSAGENS.HISTORICO_FALHA_GRAVAR, podeTentarDeNovo: true }, gravando: false, onTentarDeNovo: tentar, onVerHistorico: ver }),
    );
    expect(screen.getByRole("alert").textContent).toBe(HISTORICO_MENSAGENS.HISTORICO_FALHA_GRAVAR);
    fireEvent.click(screen.getByText("Tentar de novo"));
    fireEvent.click(screen.getByText("Ver histórico"));
    expect(tentar).toHaveBeenCalledTimes(1);
    expect(ver).toHaveBeenCalledTimes(1);
  });

  it("erro que nao e ERR-07: sem 'Tentar de novo'", () => {
    render(
      seal({ historico: { kind: "erro", code: "COMPETENCIA_INVALIDA", message: HISTORICO_MENSAGENS.COMPETENCIA_INVALIDA, podeTentarDeNovo: false }, gravando: false, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(screen.queryByText("Tentar de novo")).toBeNull();
  });

  it("carregando: 'Gravando histórico…'", () => {
    render(
      seal({ historico: { kind: "registrado", totais: [] }, gravando: true, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(screen.getByText("Gravando histórico…")).toBeTruthy();
  });

  it("desabilitado (FA-04): o aviso e 'Ver histórico'", () => {
    render(
      seal({ historico: null, avisoMesmoArquivo: "Este arquivo já foi importado em 02/09/2026", gravando: false, onTentarDeNovo: noop, onVerHistorico: noop }),
    );
    expect(screen.getByText("Este arquivo já foi importado em 02/09/2026")).toBeTruthy();
    expect(screen.getByText("Ver histórico")).toBeTruthy();
    expect(screen.queryByText("Tentar de novo")).toBeNull();
  });
});

describe("History (CMP-03 preenchido, UC-03 passo 3)", () => {
  const noop = () => {};
  const pagina = (registros: StatementRecord[]): HistoryPage => ({
    competencias: ["2026-07"],
    competencia: "2026-07",
    registros,
    total: { entradaCentavos: 100000, saidaCentavos: 0, liquidoCentavos: 100000 },
  });
  const renderHistory = (registros: StatementRecord[]) =>
    render(
      createElement(History, {
        load: async () => pagina(registros),
        mensagemDeErro: () => "erro",
        onVoltou: noop,
      }),
    );

  it("mostra as colunas Quantidade e Substituído em, com '—' quando nulo", async () => {
    renderHistory([REG]);
    expect(await screen.findByText("Quantidade")).toBeTruthy();
    expect(screen.getByText("Substituído em")).toBeTruthy();
    const linha = screen.getByText("a.csv").closest("tr")!;
    const celulas = Array.from(linha.querySelectorAll("td")).map((td) => td.textContent);
    expect(celulas).toEqual([
      "pagbank",
      "PagBank - Conta 123",
      "01/07/2026 a 31/07/2026",
      expect.stringMatching(/1\.000,00/),
      expect.stringMatching(/0,00/),
      expect.stringMatching(/1\.000,00/),
      "3",
      "a.csv",
      "01/08/2026",
      "—",
    ]);
  });

  it("mostra a data de substituicao quando o registro foi substituido", async () => {
    renderHistory([{ ...REG, substituidoEm: "2026-08-15T09:30:00-03:00" } as StatementRecord]);
    const linha = (await screen.findByText("a.csv")).closest("tr")!;
    const ultima = Array.from(linha.querySelectorAll("td")).at(-1)!;
    expect(ultima.textContent).toContain("15/08/2026");
    expect(ultima.textContent).toContain("substituído");
  });
});

describe("B3: pedido de banco e conta (FA-11) na tela principal", () => {
  const pend = { code: "EXTRATO_SEM_CONTA" as const, accountId: "conta", accountLabel: "Conta", competencias: ["2026-07"] };

  function abrir(digitado?: { banco: string; conta: string }) {
    const p = useStore.getState().historyHooks().informarContas(
      [{ ...pend, ...(digitado ? { digitado } : {}) }],
      HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA,
    );
    render(createElement(Main));
    return { p };
  }

  it.each([
    ["Banco Inter", "banco-inter"],
    ["itaú", "itau"],
  ])("banco digitado '%s' vira '%s' antes de validar", async (digitado, esperado) => {
    const { p } = abrir();
    fireEvent.change(screen.getByLabelText("Banco de Conta"), { target: { value: digitado } });
    fireEvent.change(screen.getByLabelText("Conta de Conta"), { target: { value: "123" } });
    fireEvent.click(screen.getByText("Gravar com esta conta"));
    const r = await p;
    expect(r?.conta.banco).toBe(esperado);
    expect(r?.conta.conta).toBe("123");
  });

  it("pedido reaberto mantem o banco e a conta digitados", async () => {
    const { p } = abrir({ banco: "banco", conta: "99" });
    expect((screen.getByLabelText("Banco de Conta") as HTMLInputElement).value).toBe("banco");
    expect((screen.getByLabelText("Conta de Conta") as HTMLInputElement).value).toBe("99");
    useStore.getState().responderContas(null);
    expect(await p).toBeNull();
  });
});
