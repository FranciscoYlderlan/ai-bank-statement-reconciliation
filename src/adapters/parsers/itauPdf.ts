import { Transaction } from "../../domain/transaction";
import { Money } from "../../domain/money";
import { PlainDate } from "../../domain/dateptbr";
import { accountRefFor } from "../../domain/accountRef";
import {
  ItemPorData,
  ResultadoProva,
  gruposPorData,
  leituraAceita,
  motivoRecusa,
  provarLeitura,
} from "./statementProof";

/**
 * PARSER DETERMINISTICO — extrato "Lançamentos do período" do Itaú Empresas (PDF).
 *
 * Layout (texto por pagina do pdf.js):
 *
 *   Saldo total Limite da conta Utilizado Disponível
 *   R$ 377,03 R$ 0,00 R$ 0,00 R$ 0,00
 *   Lançamentos do período: 01/08/2026 até 30/11/2026
 *   Data Lançamentos Razão Social CNPJ/CPF Valor (R$) Saldo (R$)
 *   30/11/2026 SALDO EM CONTA CORRENTE 377,03
 *   RECEBIMENTO REDE MAST                      <- linha de cima da descricao
 *   30/11/2026 REDECARD 14.830.264/6910-72 98,50   <- ancora: data ... valor
 *   AT0108908798                               <- linha de baixo da descricao
 *   27/11/2026 SALDO TOTAL DISPONÍVEL DIA 147,35
 *   ...
 *   31/07/2026 SALDO ANTERIOR 0,00
 *
 * - Ordem decrescente (o saldo do dia abre o bloco da data). A prova agrupa
 *   por DATA, entao a posicao do saldo dentro do bloco nao importa.
 * - Valor sem "R$", com sinal "-" no debito.
 * - Descricao em bloco: ou a ancora sozinha (1 linha), ou uma linha acima, a
 *   ancora e uma linha abaixo (3 linhas, a data fica no meio). O pdf.js agrupa
 *   por altura, entao a celula de 2 linhas vira "linha acima" e "linha abaixo".
 *   A divisao das linhas soltas entre a ancora de cima e a de baixo sai dessa
 *   regra, de forma deterministica (ver `montarBlocos`). Sobra que nao encaixa
 *   vira linha nao lida.
 * - Saldos: "SALDO ANTERIOR" (inicial declarado), "SALDO TOTAL DISPONÍVEL DIA"
 *   (fecha cada data) e "SALDO EM CONTA CORRENTE" (fecha a ultima data). O
 *   "Saldo total" do cabecalho e o saldo final declarado.
 *
 * A regra de aceite NAO mora aqui: o parser so le e entrega os itens ao modulo
 * comum da prova (`statementProof.ts`, ENT-04).
 */

export const ITAU_PARSER_ID = "itau-pdf";

/** Uma linha do extrato que nao virou lancamento, saldo nem descricao. */
export interface UnreadLine {
  page: number;
  text: string;
}

export interface ItauHeader {
  instituicao: string;
  agencia: string;
  conta: string;
  periodoInicio: PlainDate | null;
  periodoFim: PlainDate | null;
  /** "Saldo total" do cabecalho, em centavos com sinal; null se ausente. */
  saldoTotalCentavos: number | null;
}

export interface ItauParseResult {
  transactions: Transaction[];
  unread: UnreadLine[];
  cabecalho: ItauHeader;
  /** a prova do modulo comum (ENT-04): e ela que decide o aceite. */
  prova: ResultadoProva;
}

/* ── utilitarios ────────────────────────────────────────────────────────── */

function semAcento(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function limpa(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

const VALOR = String.raw`-?\d{1,3}(?:\.\d{3})*,\d{2}`;
const RE_DATA = /(\d{2})\/(\d{2})\/(\d{4})/;

function parseData(s: string): PlainDate | null {
  const m = s.match(RE_DATA);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/** "-1.552,00" -> -155200 */
function centavos(s: string): number {
  const negativo = s.trim().startsWith("-");
  const abs = Math.round(Number(s.replace(/[-\s.]/g, "").replace(",", ".")) * 100);
  return negativo ? -abs : abs;
}

/* ── reconhecimento ─────────────────────────────────────────────────────── */

const RE_PERIODO = /^lancamentos do periodo:/;
/** Cabecalho das colunas, ja sem acento e minusculo. */
const RE_CABECALHO_TABELA =
  /^data lancamentos razao social cnpj\/cpf valor \(r\$\) saldo \(r\$\)$/;

/**
 * Este texto e um extrato Itaú "Lançamentos do período"? (RN-07)
 *
 * Olha so a 1a pagina, e so o que vem ANTES da tabela: exige a linha
 * "Lançamentos do período:" seguida do cabecalho das colunas
 * "Data Lançamentos Razão Social CNPJ/CPF Valor (R$) Saldo (R$)". Um lancamento
 * antes do cabecalho invalida a assinatura.
 */
export function isItauStatement(input: string | string[]): boolean {
  const primeira = Array.isArray(input) ? (input[0] ?? "") : input;
  let periodo = false;
  for (const bruta of primeira.split(/\r?\n/)) {
    const original = limpa(bruta);
    const chave = semAcento(original);
    if (RE_CABECALHO_TABELA.test(chave)) return periodo;
    if (RE_DATA_INICIO.test(original) && RE_VALOR_FIM.test(original)) return false;
    if (RE_PERIODO.test(chave)) periodo = true;
  }
  return false;
}

/* ── cabecalho ──────────────────────────────────────────────────────────── */

export function readHeader(primeiraPagina: string): ItauHeader {
  const linhas = primeiraPagina.split(/\r?\n/).map(limpa);
  let agencia = "";
  let conta = "";
  let periodoInicio: PlainDate | null = null;
  let periodoFim: PlainDate | null = null;
  let saldoTotalCentavos: number | null = null;

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i];
    const chave = semAcento(l);
    if (RE_CABECALHO_TABELA.test(chave)) break; // a tabela comecou
    if (!agencia) agencia = l.match(/Ag[êe]ncia\s+([\d-]+)/i)?.[1] ?? "";
    if (!conta) conta = l.match(/\bConta\s+([\d.-]*\d[\d.-]*)/)?.[1] ?? "";
    if (RE_PERIODO.test(chave)) {
      const datas = [...l.matchAll(new RegExp(RE_DATA, "g"))].map((m) => parseData(m[0]));
      periodoInicio = datas[0] ?? null;
      periodoFim = datas[1] ?? null;
    }
    // "Saldo total Limite da conta ..." / "R$ 377,03 R$ 0,00 ..."
    if (/^saldo total\b/.test(chave) && saldoTotalCentavos === null) {
      const m = (linhas[i + 1] ?? "").match(new RegExp(String.raw`^(-)?\s*R\$\s*(${VALOR})`));
      if (m) {
        const v = centavos(m[2]);
        saldoTotalCentavos = m[1] === "-" ? -Math.abs(v) : v;
      }
    }
  }
  return {
    instituicao: "Itaú",
    agencia,
    conta,
    periodoInicio,
    periodoFim,
    saldoTotalCentavos,
  };
}

/* ── linhas da tabela ───────────────────────────────────────────────────── */

const RE_DATA_INICIO = /^\d{2}\/\d{2}\/\d{4}\b/;
const RE_VALOR_FIM = new RegExp(String.raw`(?:^|\s)${VALOR}$`);

/** `dd/mm/aaaa [texto] valor` — o texto pode faltar ("23/11/2026 0,01"). */
const RE_ANCORA = new RegExp(String.raw`^(\d{2}\/\d{2}\/\d{4})(?:\s+(.*?))?\s+(${VALOR})$`);

type TipoSaldo = "anterior" | "dia" | "conta";

/** Linha de saldo pela descricao (sem acento, minuscula). */
function tipoSaldo(descricao: string): TipoSaldo | "desconhecido" | null {
  const d = semAcento(descricao).trim();
  if (d === "saldo anterior") return "anterior";
  if (d === "saldo total disponivel dia") return "dia";
  if (d === "saldo em conta corrente") return "conta";
  if (/^saldo\b/.test(d)) return "desconhecido";
  return null;
}

/** Inicio do rodape do Itau (depois da tabela). */
const RE_RODAPE = /^aviso: os saldos acima/;

type Token =
  | {
      tipo: "ancora";
      pagina: number;
      linha: string;
      data: PlainDate;
      meio: string;
      valor: number;
      /** 1o item da tabela nesta pagina (ver `montarBlocos`). */
      primeiraDaPagina: boolean;
    }
  | { tipo: "saldo"; pagina: number; linha: string; data: PlainDate; saldo: TipoSaldo; valor: number }
  | { tipo: "solta"; pagina: number; linha: string };

/**
 * Divide as linhas soltas entre as ancoras.
 *
 * Regra do layout: cada lancamento tem 0 ou 1 linha acima e o MESMO numero
 * abaixo (a data fica no meio do bloco); linha de saldo nao tem descricao.
 * Excecao: a 1a ancora de uma pagina pode ter so uma das duas, porque o pdf.js
 * junta na mesma linha o que a virada de pagina deixou na mesma altura.
 *
 * Entre dois itens com `k` linhas soltas, `abaixo(anterior) + acima(seguinte)
 * = k`. As linhas de saldo fixam 0 e 0, entao cada trecho entre dois saldos se
 * resolve sozinho. O trecho e aceito so com UMA solucao. Sem solucao, a leitura
 * de cima para baixo marca o que sobra como linha nao lida. Com mais de uma, o
 * trecho e ambiguo: todas as linhas soltas dele viram nao lidas.
 */
interface Bloco {
  acima: Solta | null;
  abaixo: Solta | null;
}

type Ancora = Extract<Token, { tipo: "ancora" }>;
type Solta = Extract<Token, { tipo: "solta" }>;
type Par = [number, number]; // [acima, abaixo]

const SIMETRICOS: Par[] = [
  [0, 0],
  [1, 1],
];
const LIVRES: Par[] = [
  [0, 0],
  [0, 1],
  [1, 0],
  [1, 1],
];

/** Todas as solucoes do trecho (para no maximo 2: basta saber se e unica). */
function solucoes(ancoras: Ancora[], runs: number[]): Par[][] {
  const achadas: Par[][] = [];
  const atual: Par[] = [];
  const busca = (i: number, abaixoAnterior: number) => {
    if (achadas.length > 1) return;
    if (i === ancoras.length) {
      if (runs[i] === abaixoAnterior) achadas.push([...atual]);
      return;
    }
    for (const par of ancoras[i].primeiraDaPagina ? LIVRES : SIMETRICOS) {
      if (abaixoAnterior + par[0] !== runs[i]) continue;
      atual.push(par);
      busca(i + 1, par[1]);
      atual.pop();
    }
  };
  busca(0, 0);
  return achadas;
}

function montarTrecho(
  ancoras: Ancora[],
  grupos: Solta[][],
  blocos: Map<Ancora, Bloco>,
  unread: UnreadLine[],
): void {
  const naoLida = (s: Solta) => unread.push({ page: s.pagina, text: s.linha });
  const sol = solucoes(
    ancoras,
    grupos.map((g) => g.length),
  );
  if (sol.length === 1) {
    sol[0].forEach(([acima, abaixo], i) => {
      blocos.set(ancoras[i], {
        acima: acima ? grupos[i][grupos[i].length - 1] : null,
        abaixo: abaixo ? grupos[i + 1][0] : null,
      });
    });
    return;
  }
  if (sol.length > 1) {
    for (const a of ancoras) blocos.set(a, { acima: null, abaixo: null });
    grupos.flat().forEach(naoLida);
    return;
  }
  // sem solucao: de cima para baixo, blocos simetricos; o que sobra e nao lido
  let anterior: Bloco | null = null;
  grupos.forEach((grupo, i) => {
    let resto = grupo;
    if (anterior && anterior.acima) {
      if (resto.length > 0) {
        anterior.abaixo = resto[0];
        resto = resto.slice(1);
      } else {
        naoLida(anterior.acima); // a linha de cima ficou sem par embaixo
        anterior.acima = null;
      }
    }
    const ancora = ancoras[i];
    let acima: Solta | null = null;
    if (ancora && resto.length > 0) {
      acima = resto[resto.length - 1];
      resto = resto.slice(0, -1);
    }
    resto.forEach(naoLida);
    if (ancora) {
      anterior = { acima, abaixo: null };
      blocos.set(ancora, anterior);
    }
  });
}

function montarBlocos(tokens: Token[], unread: UnreadLine[]): Map<Ancora, Bloco> {
  const blocos = new Map<Ancora, Bloco>();
  let ancoras: Ancora[] = [];
  let grupos: Solta[][] = [[]];
  const fecharTrecho = () => {
    montarTrecho(ancoras, grupos, blocos, unread);
    ancoras = [];
    grupos = [[]];
  };
  for (const t of tokens) {
    if (t.tipo === "solta") {
      grupos[grupos.length - 1].push(t);
    } else if (t.tipo === "ancora") {
      ancoras.push(t);
      grupos.push([]);
    } else {
      fecharTrecho(); // saldo: fixa 0 linha acima e 0 abaixo
    }
  }
  fecharTrecho();
  return blocos;
}

/**
 * Le as paginas de texto de um extrato Itaú. Nao lanca: devolve o que
 * conseguiu ler MAIS a prova e as linhas nao lidas.
 */
export function parseItauPages(pages: string[]): ItauParseResult {
  const cabecalho = readHeader(pages[0] ?? "");
  const account = accountRefFor(cabecalho.instituicao, cabecalho.conta);

  const unread: UnreadLine[] = [];
  const tokens: Token[] = [];
  let saldoInicialDeclarado: number | null = null;
  /** "Saldo total" do cabecalho repetido nas paginas seguintes (ERR-19, M-06). */
  const outrosSaldosFinais: number[] = [];
  /** depois do SALDO ANTERIOR (ou do rodape), a tabela acabou. */
  let fimDaTabela = false;
  let noRodape = false;

  pages.forEach((pageText, pageIndex) => {
    const linhas = pageText.split(/\r?\n/).map(limpa);
    // Tudo o que vem ANTES do cabecalho das colunas e identificacao (ignorado
    // por posicao). Pagina sem cabecalho e tabela desde a primeira linha.
    const iCab = linhas.findIndex((l) => RE_CABECALHO_TABELA.test(semAcento(l)));
    const inicio = iCab >= 0 ? iCab + 1 : pageIndex === 0 ? linhas.length : 0;
    const noInicioDaPagina = tokens.length;
    // cabecalho repetido: o "Saldo total" dele vai para a prova (M-06)
    if (pageIndex > 0 && iCab >= 0) {
      const repetido = readHeader(linhas.slice(0, iCab).join("\n")).saldoTotalCentavos;
      if (repetido !== null) outrosSaldosFinais.push(repetido);
    }

    for (const linha of linhas.slice(inicio)) {
      if (linha === "") continue;
      const chave = semAcento(linha);
      if (RE_CABECALHO_TABELA.test(chave)) continue;

      if (fimDaTabela) {
        if (RE_RODAPE.test(chave)) noRodape = true;
        // no rodape, texto livre; fora dele, ou com cara de lancamento: sobra
        if (!noRodape || (RE_DATA_INICIO.test(linha) && RE_VALOR_FIM.test(linha))) {
          unread.push({ page: pageIndex, text: linha });
        }
        continue;
      }
      if (RE_RODAPE.test(chave)) {
        fimDaTabela = true;
        noRodape = true;
        continue;
      }

      const m = linha.match(RE_ANCORA);
      if (m) {
        const data = parseData(m[1]);
        const meio = limpa(m[2] ?? "");
        const valor = centavos(m[3]);
        const saldo = tipoSaldo(meio);
        if (!data || saldo === "desconhecido") {
          unread.push({ page: pageIndex, text: linha });
          continue;
        }
        if (saldo === "anterior") {
          if (saldoInicialDeclarado !== null) {
            unread.push({ page: pageIndex, text: linha });
            continue;
          }
          saldoInicialDeclarado = valor;
          tokens.push({ tipo: "saldo", pagina: pageIndex, linha, data, saldo, valor });
          fimDaTabela = true;
          continue;
        }
        if (saldo) {
          tokens.push({ tipo: "saldo", pagina: pageIndex, linha, data, saldo, valor });
          continue;
        }
        tokens.push({
          tipo: "ancora",
          pagina: pageIndex,
          linha,
          data,
          meio,
          valor,
          primeiraDaPagina: tokens.length === noInicioDaPagina,
        });
        continue;
      }
      // data no comeco ou valor no fim sem casar a ancora: nao e descricao
      if (RE_DATA_INICIO.test(linha) || RE_VALOR_FIM.test(linha)) {
        unread.push({ page: pageIndex, text: linha });
        continue;
      }
      tokens.push({ tipo: "solta", pagina: pageIndex, linha });
    }
  });

  const blocos = montarBlocos(tokens, unread);

  const transactions: Transaction[] = [];
  const itens: ItemPorData[] = [];
  for (const t of tokens) {
    if (t.tipo === "saldo") {
      if (t.saldo !== "anterior") {
        itens.push({ tipo: "saldo", data: t.data, saldoCentavos: t.valor });
      }
      continue;
    }
    if (t.tipo !== "ancora") continue;
    const b = blocos.get(t);
    const acima = b?.acima?.linha;
    const abaixo = b?.abaixo?.linha;
    const descricao = limpa([acima, t.meio, abaixo].filter(Boolean).join(" "));
    const rawLine = [acima, t.linha, abaixo].filter(Boolean).join("\n");
    itens.push({ tipo: "lancamento", data: t.data, valorCentavos: t.valor });
    transactions.push({
      date: t.data,
      description: descricao,
      direction: t.valor < 0 ? "debit" : "credit",
      amount: Money.fromCents(Math.abs(t.valor)),
      account,
      sourceOrder: transactions.length,
      rawLine,
    });
  }

  const prova = provarLeitura({
    grupos: gruposPorData(itens),
    linhasNaoLidas: unread.map((u) => ({ pagina: u.page, texto: u.text })),
    saldoInicialDeclarado,
    saldoFinalDeclarado: cabecalho.saldoTotalCentavos,
    outrosSaldosFinaisDeclarados: outrosSaldosFinais,
    periodoInicio: cabecalho.periodoInicio,
    periodoFim: cabecalho.periodoFim,
  });

  return { transactions, unread, cabecalho, prova };
}

/** A leitura pode ser aceita? Quem decide e o modulo comum da prova (RN-06). */
export function isTrustworthy(r: ItauParseResult): boolean {
  return leituraAceita(r.prova);
}

/** Motivo da recusa, com o codigo do catalogo no comeco (`LEITURA_...: frase`). */
export function rejectionReason(r: ItauParseResult): string | null {
  const recusa = motivoRecusa(r.prova);
  return recusa ? `${recusa.codigo}: ${recusa.mensagem}` : null;
}

/**
 * Entrada para o registro `PARSERS_PDF` do roteador (`hybrid.ts`, T6). Tem a
 * forma de `ParserPdfBanco`: `id`, `banco`, `reconhece(pages)`, `ler(pages)`.
 */
export const ITAU_PDF_PARSER = {
  id: ITAU_PARSER_ID,
  banco: "Itaú",
  reconhece: (pages: string[]): boolean => isItauStatement(pages),
  ler: (pages: string[]): { transactions: Transaction[]; prova: ResultadoProva } => {
    const r = parseItauPages(pages);
    return { transactions: r.transactions, prova: r.prova };
  },
} as const;
