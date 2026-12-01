import { PlainDate, toBr, toIso } from "../../domain/dateptbr";

/**
 * PROVA DA LEITURA (ENT-04) — modulo comum a todos os parsers de PDF.
 *
 * Nenhum parser escreve a propria regra de aceite: ele le o texto, monta os
 * grupos de saldo e entrega aqui. Este modulo confere a cadeia de saldo, o
 * saldo declarado, as linhas nao lidas e o periodo, e decide se a leitura
 * fecha (RN-06). Tudo aqui e funcao pura: sem rede, sem relogio, sem estado.
 *
 * Dois jeitos de agrupar, um por familia de layout:
 *   - `gruposPorData`: um saldo por data ("Saldo do dia" — iFood, Itau, PagBank).
 *   - `gruposPorSaldo`: saldo em cada linha; linhas vizinhas de mesma data e
 *     mesmo saldo formam um grupo (Stone: a tarifa vem junto da venda).
 *
 * A ordem (crescente ou decrescente) e detectada pelo proprio saldo (RN-09):
 * a cadeia e conferida nos dois sentidos e vence o que tem menos divergencias.
 * Por isso a mesma sequencia, lida de cima para baixo ou de baixo para cima,
 * da a mesma prova.
 */

/* ── tipos ──────────────────────────────────────────────────────────────── */

/** Um lancamento lido, com sinal: credito positivo, debito negativo. */
export interface LancamentoProva {
  data: PlainDate;
  valorCentavos: number;
}

/** Uma linha da tabela que nao virou lancamento, saldo nem descricao. */
export interface LinhaNaoLida {
  pagina: number;
  texto: string;
}

/** Um elo da cadeia: o movimento de um trecho e o saldo ao fim dele. */
export interface GrupoSaldo {
  data: PlainDate;
  lancamentos: LancamentoProva[];
  /** saldo ao fim do grupo; null quando a data nao trouxe saldo. */
  saldoCentavos: number | null;
  /** a mesma data trouxe saldos diferentes; o grupo conta como divergencia. */
  conflito?: string;
}

export type ItemPorData =
  | { tipo: "lancamento"; data: PlainDate; valorCentavos: number }
  | { tipo: "saldo"; data: PlainDate; saldoCentavos: number };

/** Linha com saldo proprio (Stone): o saldo e o da conta depois dela. */
export interface LinhaComSaldo {
  data: PlainDate;
  valorCentavos: number;
  saldoCentavos: number;
}

export interface EntradaProva {
  /** grupos na ordem do arquivo. */
  grupos: GrupoSaldo[];
  linhasNaoLidas: LinhaNaoLida[];
  saldoInicialDeclarado?: number | null;
  saldoFinalDeclarado?: number | null;
  /**
   * Saldos finais declarados em outras paginas do mesmo extrato (cabecalho
   * repetido ou nova linha "Saldo final"). Um valor diferente do calculado e
   * ERR-19, como o saldo final declarado (contrato M-06).
   */
  outrosSaldosFinaisDeclarados?: number[];
  periodoInicio?: PlainDate | null;
  periodoFim?: PlainDate | null;
}

export type Ordem = "crescente" | "decrescente";

/** ENT-04. Campos em centavos, inteiros com sinal. */
export interface ProvaLeitura {
  elosConferidos: number;
  divergencias: number;
  linhasNaoLidas: number;
  foraDoPeriodo: number;
  saldoInicialDeclarado: number | null;
  saldoFinalDeclarado: number | null;
  saldoInicialCalculado: number;
  saldoFinalCalculado: number;
  somaLancamentos: number;
  declaradoConfere: boolean;
  primeiroEloSemSaldoAnterior: boolean;
  detalhes: string[];
  status: "fechada" | "aberta";
}

export interface ResultadoProva {
  prova: ProvaLeitura;
  /** null quando o saldo nao define a ordem (ERR-22). */
  ordem: Ordem | null;
  quantidadeLancamentos: number;
  /** todas as condicoes de recusa, na ordem de prioridade. Vazia = aceita. */
  recusas: Recusa[];
}

/* ── catalogo de recusas (05-erros.md, tratamento "informar") ──────────── */

export const CODIGOS_RECUSA = {
  "ERR-16": "LEITURA_CADEIA_DIVERGENTE",
  "ERR-17": "LEITURA_LINHA_NAO_LIDA",
  "ERR-18": "LEITURA_FORA_DO_PERIODO",
  "ERR-19": "LEITURA_SALDO_DECLARADO_DIVERGENTE",
  "ERR-20": "LEITURA_SEM_SALDO_PARA_CONFERIR",
  "ERR-21": "LEITURA_SEM_LANCAMENTO",
  "ERR-22": "LEITURA_ORDEM_INDEFINIDA",
  "ERR-23": "LEITURA_ASSINATURA_AMBIGUA",
} as const;

export type IdRecusa = keyof typeof CODIGOS_RECUSA;
export type CodigoRecusa = (typeof CODIGOS_RECUSA)[IdRecusa];

export interface Recusa {
  id: IdRecusa;
  codigo: CodigoRecusa;
  /** frase do catalogo, com os valores preenchidos. */
  mensagem: string;
}

function recusa(id: IdRecusa, mensagem: string): Recusa {
  return { id, codigo: CODIGOS_RECUSA[id], mensagem };
}

/** ERR-23: e o roteador que descobre; a frase mora aqui com as outras. */
export function recusaAssinaturaAmbigua(bancos: string[]): Recusa {
  return recusa(
    "ERR-23",
    `O extrato parece de mais de um banco (${bancos.join(", ")}). A IA leu o arquivo.`,
  );
}

/**
 * ERR-16, no modelo do contrato: "A leitura direta nao fechou o saldo em {n}
 * elo(s), ex.: {detalhe}. A IA leu o arquivo." O ponto final do detalhe sai,
 * para a frase nao ficar com dois pontos seguidos.
 */
export function recusaCadeiaDivergente(elos: number, detalhe: string): Recusa {
  const ex = detalhe.trim().replace(/\.+$/, "");
  return recusa(
    "ERR-16",
    `A leitura direta não fechou o saldo em ${elos} elo(s), ex.: ${ex}. A IA leu o arquivo.`,
  );
}

/**
 * ERR-16, soma total diferente (contrato M-07): "A soma dos lancamentos
 * (R$ {soma}) nao fecha com o saldo final − inicial (R$ {diferenca}). A IA leu
 * o arquivo." Valores em centavos, com sinal.
 */
export function recusaSomaTotalDivergente(somaCentavos: number, diferencaCentavos: number): Recusa {
  return recusa(
    "ERR-16",
    `A soma dos lançamentos (${reais(somaCentavos)}) não fecha com o saldo final − inicial ` +
      `(${reais(diferencaCentavos)}). A IA leu o arquivo.`,
  );
}

/* ── agrupamento ────────────────────────────────────────────────────────── */

/**
 * Um grupo por data. A data entra na ordem da primeira vez que aparece no
 * arquivo; lancamentos da mesma data vao para o mesmo grupo, onde quer que
 * estejam (a virada de pagina nao importa). Data com dois saldos diferentes
 * fica marcada como conflito.
 */
export function gruposPorData(itens: ItemPorData[]): GrupoSaldo[] {
  const porData = new Map<string, GrupoSaldo>();
  const ordem: GrupoSaldo[] = [];
  for (const item of itens) {
    const chave = toIso(item.data);
    let g = porData.get(chave);
    if (!g) {
      g = { data: item.data, lancamentos: [], saldoCentavos: null };
      porData.set(chave, g);
      ordem.push(g);
    }
    if (item.tipo === "lancamento") {
      g.lancamentos.push({ data: item.data, valorCentavos: item.valorCentavos });
    } else if (g.saldoCentavos === null) {
      g.saldoCentavos = item.saldoCentavos;
    } else if (g.saldoCentavos !== item.saldoCentavos && !g.conflito) {
      g.conflito =
        `${toBr(item.data)}: dois saldos para a mesma data ` +
        `(${reais(g.saldoCentavos)} e ${reais(item.saldoCentavos)}).`;
    }
  }
  return ordem;
}

/**
 * Linhas vizinhas de mesma data e mesmo saldo formam um grupo. O saldo da
 * linha e o da conta depois dela; quando duas linhas mostram o mesmo saldo, o
 * extrato fechou as duas juntas (venda e tarifa).
 */
export function gruposPorSaldo(linhas: LinhaComSaldo[]): GrupoSaldo[] {
  const grupos: GrupoSaldo[] = [];
  for (const l of linhas) {
    const ultimo = grupos[grupos.length - 1];
    const lanc = { data: l.data, valorCentavos: l.valorCentavos };
    if (ultimo && toIso(ultimo.data) === toIso(l.data) && ultimo.saldoCentavos === l.saldoCentavos) {
      ultimo.lancamentos.push(lanc);
    } else {
      grupos.push({ data: l.data, lancamentos: [lanc], saldoCentavos: l.saldoCentavos });
    }
  }
  return grupos;
}

/* ── cadeia ─────────────────────────────────────────────────────────────── */

function reais(centavos: number): string {
  const sinal = centavos < 0 ? "-" : "";
  const abs = Math.abs(centavos);
  const inteiro = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sinal}R$ ${inteiro},${(abs % 100).toString().padStart(2, "0")}`;
}

function soma(ls: LancamentoProva[]): number {
  return ls.reduce((s, l) => s + l.valorCentavos, 0);
}

interface Cadeia {
  elos: number;
  divergencias: number;
  detalhes: string[];
  saldoInicialCalculado: number;
  saldoFinalCalculado: number;
  somaLancamentos: number;
}

/**
 * Confere a cadeia com os grupos em ordem cronologica. Grupo sem saldo junta o
 * movimento no proximo grupo com saldo. Sem saldo inicial declarado, o primeiro
 * elo so abre a cadeia: ele nao e conferido (primeiroEloSemSaldoAnterior).
 */
function conferirCadeia(cronologicos: GrupoSaldo[], saldoInicialDeclarado: number | null): Cadeia {
  const detalhes: string[] = [];
  let elos = 0;
  let divergencias = 0;
  let anterior: number | null = saldoInicialDeclarado;
  let primeiroSaldo: number | null = null;
  let movimentoPrimeiro = 0;
  let pendente = 0;
  let pendentes = 0;
  let somaTotal = 0;

  for (const g of cronologicos) {
    const mov = soma(g.lancamentos);
    somaTotal += mov;
    pendente += mov;
    pendentes += g.lancamentos.length;
    if (g.conflito) {
      divergencias++;
      detalhes.push(g.conflito);
    }
    if (g.saldoCentavos === null) continue;

    if (primeiroSaldo === null) {
      primeiroSaldo = g.saldoCentavos;
      movimentoPrimeiro = pendente;
    }
    if (anterior !== null) {
      elos++;
      const esperado = anterior + pendente;
      if (esperado !== g.saldoCentavos) {
        divergencias++;
        detalhes.push(
          `${toBr(g.data)}: saldo ${reais(g.saldoCentavos)} não confere com ` +
            `${reais(esperado)} (anterior + lançamentos lidos).`,
        );
      }
    }
    anterior = g.saldoCentavos;
    pendente = 0;
    pendentes = 0;
  }

  if (pendentes > 0) {
    divergencias++;
    detalhes.push(`${pendentes} lançamento(s) depois do último saldo, sem conferência.`);
  }

  const inicial =
    primeiroSaldo !== null ? primeiroSaldo - movimentoPrimeiro : (saldoInicialDeclarado ?? 0);
  const final = primeiroSaldo !== null ? (anterior as number) : inicial + somaTotal;
  return {
    elos,
    divergencias,
    detalhes,
    saldoInicialCalculado: inicial,
    saldoFinalCalculado: final,
    somaLancamentos: somaTotal,
  };
}

function mesmaCadeia(a: Cadeia, b: Cadeia): boolean {
  return (
    a.elos === b.elos &&
    a.divergencias === b.divergencias &&
    a.saldoInicialCalculado === b.saldoInicialCalculado &&
    a.saldoFinalCalculado === b.saldoFinalCalculado &&
    a.detalhes.join("|") === b.detalhes.join("|")
  );
}

/** A ordem das datas no arquivo, quando ela e clara. */
function ordemPelasDatas(grupos: GrupoSaldo[]): Ordem | null {
  if (grupos.length < 2) return null;
  const datas = grupos.map((g) => toIso(g.data));
  let sobe = true;
  let desce = true;
  for (let i = 1; i < datas.length; i++) {
    if (datas[i] < datas[i - 1]) sobe = false;
    if (datas[i] > datas[i - 1]) desce = false;
  }
  if (sobe && !desce) return "crescente";
  if (desce && !sobe) return "decrescente";
  return null;
}

/**
 * Ordem pelo saldo (RN-09): vence o sentido com menos divergencias. Empate:
 * as datas desempatam; sem datas claras, se os dois sentidos dao a mesma prova
 * a ordem nao importa (crescente); se nao, a ordem fica indefinida (ERR-22).
 */
function escolherOrdem(
  cresc: Cadeia,
  decr: Cadeia,
  grupos: GrupoSaldo[],
): Ordem | null {
  if (cresc.divergencias < decr.divergencias) return "crescente";
  if (decr.divergencias < cresc.divergencias) return "decrescente";
  const pelasDatas = ordemPelasDatas(grupos);
  if (pelasDatas) return pelasDatas;
  if (mesmaCadeia(cresc, decr)) return "crescente";
  return null;
}

function antes(a: PlainDate, b: PlainDate): boolean {
  return toIso(a) < toIso(b);
}

/* ── prova ──────────────────────────────────────────────────────────────── */

/**
 * Monta a prova (ENT-04) e a lista de recusas. A leitura so e aceita com a
 * prova `fechada`; qualquer recusa manda o arquivo inteiro para a IA (RN-06).
 */
export function provarLeitura(entrada: EntradaProva): ResultadoProva {
  const inicialDecl = entrada.saldoInicialDeclarado ?? null;
  const finalDecl = entrada.saldoFinalDeclarado ?? null;
  const grupos = entrada.grupos;

  const cresc = conferirCadeia(grupos, inicialDecl);
  const decr = conferirCadeia([...grupos].reverse(), inicialDecl);
  const ordem = escolherOrdem(cresc, decr, grupos);
  // ordem indefinida: os numeros saem do sentido crescente, mas a prova abre.
  const cadeia = ordem === "decrescente" ? decr : cresc;

  const lancamentos = grupos.flatMap((g) => g.lancamentos);
  let foraDoPeriodo = 0;
  for (const l of lancamentos) {
    if (
      (entrada.periodoInicio && antes(l.data, entrada.periodoInicio)) ||
      (entrada.periodoFim && antes(entrada.periodoFim, l.data))
    ) {
      foraDoPeriodo++;
    }
  }

  const inicialConfere = inicialDecl === null || inicialDecl === cadeia.saldoInicialCalculado;
  // todo saldo final declarado, em qualquer pagina, tem de bater com o calculado
  const finaisDeclarados = [
    ...(finalDecl === null ? [] : [finalDecl]),
    ...(entrada.outrosSaldosFinaisDeclarados ?? []),
  ];
  const finalDivergente = finaisDeclarados.find((v) => v !== cadeia.saldoFinalCalculado);
  const finalConfere = finalDivergente === undefined;
  const declaradoConfere = inicialConfere && finalConfere;
  const somaConfere =
    cadeia.somaLancamentos === cadeia.saldoFinalCalculado - cadeia.saldoInicialCalculado;

  const detalhes = [...cadeia.detalhes];
  const naoLidas = entrada.linhasNaoLidas;
  if (naoLidas.length > 0) {
    detalhes.push(`linha não lida (página ${naoLidas[0].pagina + 1}): "${naoLidas[0].texto}"`);
  }

  const recusas: Recusa[] = [];
  if (lancamentos.length === 0) {
    recusas.push(recusa("ERR-21", "A leitura direta não achou lançamentos. A IA leu o arquivo."));
  }
  if (ordem === null) {
    recusas.push(
      recusa(
        "ERR-22",
        "A ordem dos lançamentos não pôde ser confirmada pelo saldo. A IA leu o arquivo.",
      ),
    );
  }
  if (cadeia.elos === 0) {
    recusas.push(
      recusa(
        "ERR-20",
        "O extrato não trouxe saldo para conferir a leitura direta. A IA leu o arquivo.",
      ),
    );
  }
  if (cadeia.divergencias > 0) {
    recusas.push(recusaCadeiaDivergente(cadeia.divergencias, cadeia.detalhes[0]));
  } else if (!somaConfere) {
    recusas.push(
      recusaSomaTotalDivergente(
        cadeia.somaLancamentos,
        cadeia.saldoFinalCalculado - cadeia.saldoInicialCalculado,
      ),
    );
  }
  if (naoLidas.length > 0) {
    recusas.push(
      recusa(
        "ERR-17",
        `A leitura direta não entendeu ${naoLidas.length} linha(s), ` +
          `ex.: "${naoLidas[0].texto}". A IA leu o arquivo.`,
      ),
    );
  }
  if (foraDoPeriodo > 0) {
    recusas.push(
      recusa(
        "ERR-18",
        `${foraDoPeriodo} lançamento(s) têm data fora do período do extrato. A IA leu o arquivo.`,
      ),
    );
  }
  if (!inicialConfere) {
    recusas.push(
      recusa(
        "ERR-19",
        `O saldo inicial calculado (${reais(cadeia.saldoInicialCalculado)}) não bate com o ` +
          `declarado (${reais(inicialDecl as number)}). A IA leu o arquivo.`,
      ),
    );
  }
  if (!finalConfere) {
    recusas.push(
      recusa(
        "ERR-19",
        `O saldo final calculado (${reais(cadeia.saldoFinalCalculado)}) não bate com o ` +
          `declarado (${reais(finalDivergente as number)}). A IA leu o arquivo.`,
      ),
    );
  }

  const prova: ProvaLeitura = {
    elosConferidos: cadeia.elos,
    divergencias: cadeia.divergencias,
    linhasNaoLidas: naoLidas.length,
    foraDoPeriodo,
    saldoInicialDeclarado: inicialDecl,
    saldoFinalDeclarado: finalDecl,
    saldoInicialCalculado: cadeia.saldoInicialCalculado,
    saldoFinalCalculado: cadeia.saldoFinalCalculado,
    somaLancamentos: cadeia.somaLancamentos,
    declaradoConfere,
    primeiroEloSemSaldoAnterior: inicialDecl === null,
    detalhes,
    status: "aberta",
  };
  prova.status = provaFechada(prova) && ordem !== null && lancamentos.length > 0 ? "fechada" : "aberta";

  return { prova, ordem, quantidadeLancamentos: lancamentos.length, recusas };
}

/** Invariante de ENT-04: as seis condicoes juntas. */
export function provaFechada(p: ProvaLeitura): boolean {
  return (
    p.elosConferidos > 0 &&
    p.divergencias === 0 &&
    p.linhasNaoLidas === 0 &&
    p.foraDoPeriodo === 0 &&
    p.declaradoConfere &&
    p.somaLancamentos === p.saldoFinalCalculado - p.saldoInicialCalculado
  );
}

/** A leitura pode ser aceita? (RN-06) */
export function leituraAceita(r: ResultadoProva): boolean {
  return r.prova.status === "fechada" && r.recusas.length === 0;
}

/** A primeira recusa, para o relatorio; null quando a leitura e aceita. */
export function motivoRecusa(r: ResultadoProva): Recusa | null {
  return r.recusas[0] ?? null;
}
