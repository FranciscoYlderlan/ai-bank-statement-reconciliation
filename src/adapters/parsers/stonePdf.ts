import { Transaction } from "../../domain/transaction";
import { Money } from "../../domain/money";
import { PlainDate } from "../../domain/dateptbr";
import { accountRefFor } from "../../domain/accountRef";
import { descricaoDoMemo } from "./ofxStatement";
import { DESCRICAO_TARIFA } from "./tabularStatement";
import {
  LinhaComSaldo,
  ResultadoProva,
  gruposPorSaldo,
  leituraAceita,
  motivoRecusa,
  provarLeitura,
} from "./statementProof";

/**
 * PARSER DETERMINISTICO — extrato de conta corrente Stone (PDF).
 *
 * Cada lancamento tem uma linha ANCORA, no formato
 * `dd/mm/aa Entrada|Saída [trecho] [-] R$ valor R$ saldo [trecho]`. O pdf.js
 * junta o texto por altura, entao a descricao (nome + "Transferência | Pix") e
 * a contraparte (instituicao) se espalham pelas linhas de cima e de baixo da
 * ancora, misturadas na mesma linha quando ficam na mesma altura.
 *
 * O bloco de cada lancamento e centrado na ancora: ele tem tantas linhas acima
 * quanto abaixo. Por isso o texto entre duas ancoras se divide sem chute: as
 * primeiras N linhas sao o "abaixo" do lancamento anterior (N = linhas que ele
 * tinha acima), o resto e o "acima" do seguinte. Na pagina inteira, a conta
 * tem de fechar no fim; se nao fecha, sobrou ou faltou linha, e o parser marca
 * a linha como nao lida (ERR-17).
 *
 * A prova e a do modulo comum (`statementProof.ts`, ENT-04): o saldo vem em
 * cada linha, e linhas vizinhas de mesma data e mesmo saldo formam um grupo
 * (a tarifa sai junto com a venda). A Stone nao declara saldo inicial nem
 * final (FA-09): a prova usa so a cadeia.
 */

export const STONE_PARSER_ID = "stone-pdf";

/** Uma linha da tabela que nao virou lancamento nem parte de um. */
export interface UnreadLine {
  page: number;
  text: string;
}

export interface StoneHeader {
  instituicao: string;
  agencia: string;
  conta: string;
  periodoInicio: PlainDate | null;
  periodoFim: PlainDate | null;
}

/** O que o parser leu de cada lancamento, alem da Transaction. */
export interface StoneLancamento {
  data: PlainDate;
  tipo: "Entrada" | "Saída";
  /** texto da coluna DESCRIÇÃO: nome e meio ("Transferência | Pix"). */
  descricao: string;
  /** "Transferência | Pix", "Maestro | Débito", "Tarifa"... */
  meio: string;
  /** texto da coluna CONTRAPARTE (instituicao); vazio quando o extrato nao traz. */
  contraparte: string;
  valorCentavos: number;
  saldoCentavos: number;
  pagina: number;
}

export interface StoneParseResult {
  transactions: Transaction[];
  lancamentos: StoneLancamento[];
  unread: UnreadLine[];
  cabecalho: StoneHeader;
  /** a prova do modulo comum (ENT-04): e ela que decide o aceite. */
  prova: ResultadoProva;
}

/* ── utilitarios ────────────────────────────────────────────────────────── */

function semAcento(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Espacos e separadores especiais do pdf.js (area de uso privado) viram um espaco. */
function limpa(s: string): string {
  return s.replace(/[\uE000-\uF8FF]/g, " ").replace(/\s+/g, " ").trim();
}

function parseValorBr(s: string): number {
  return Math.round(Number(s.replace(/\./g, "").replace(",", ".")) * 100);
}

const RE_DATA4 = /(\d{2})\/(\d{2})\/(\d{4})/;

function data(day: number, month: number, year: number): PlainDate | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

/** `dd/mm/aa` -> 20aa. */
function parseData2(s: string): PlainDate | null {
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{2})$/);
  if (!m) return null;
  return data(Number(m[1]), Number(m[2]), 2000 + Number(m[3]));
}

function parseData4(s: string): PlainDate | null {
  const m = s.match(RE_DATA4);
  if (!m) return null;
  return data(Number(m[1]), Number(m[2]), Number(m[3]));
}

/* ── reconhecimento ─────────────────────────────────────────────────────── */

/** Cabecalho das colunas: marca onde a tabela comeca em cada pagina. */
const RE_CABECALHO_TABELA = /^data tipo descricao valor saldo contraparte$/;

/**
 * Este texto e um extrato de conta corrente da Stone? (RN-07)
 *
 * Olha so a 1a pagina, e so o bloco ANTES da tabela. Exige, nesta ordem:
 *   - a linha "Extrato de conta corrente", sozinha;
 *   - a linha "Dados da conta", sozinha;
 *   - depois dela, uma linha que comeca por "Stone Instituição de Pagamento"
 *     (a instituicao da conta, no bloco "Dados da conta");
 *   - o cabecalho das colunas "DATA TIPO DESCRIÇÃO VALOR SALDO CONTRAPARTE".
 *
 * Nenhum nome de banco solto conta: "STONE INSTITUIÇÃO DE" aparece como
 * contraparte em outros extratos, e "PAGSEGURO INTERNET" aparece como
 * contraparte neste (AC-29). Nada disso esta antes da tabela.
 */
export function isStoneStatement(input: string | string[]): boolean {
  const primeira = Array.isArray(input) ? (input[0] ?? "") : input;
  let documento = false;
  let dadosDaConta = false;
  let instituicao = false;
  for (const bruta of primeira.split(/\r?\n/)) {
    const linha = semAcento(limpa(bruta));
    if (RE_CABECALHO_TABELA.test(linha)) return documento && dadosDaConta && instituicao;
    if (RE_ANCORA.test(limpa(bruta))) return false; // tabela sem cabecalho
    if (linha === "extrato de conta corrente") documento = true;
    else if (linha === "dados da conta") dadosDaConta = true;
    else if (dadosDaConta && /^stone instituicao de pagamento\b/.test(linha)) instituicao = true;
  }
  return false;
}

/* ── cabecalho ──────────────────────────────────────────────────────────── */

/**
 * Le instituicao, agencia, conta e periodo da 1a pagina.
 * `Stone Instituição de Pagamento S.A. 0001 55443322 <sep> 1` -> conta `55443322-1`.
 */
export function readHeader(pages: string[]): StoneHeader {
  const linhas = (pages[0] ?? "").split(/\r?\n/);
  let instituicao = "Stone Instituição de Pagamento S.A.";
  let agencia = "";
  let conta = "";
  for (let i = 0; i < linhas.length; i++) {
    if (semAcento(limpa(linhas[i])) !== "instituicao agencia conta") continue;
    const prox = limpa(linhas[i + 1] ?? "");
    const m = prox.match(/^(.*?S\.A\.?)\s+(\d{3,5})\s+(\d[\d\s.-]*)$/);
    if (m) {
      instituicao = m[1];
      agencia = m[2];
      const partes = m[3].trim().split(/[\s.-]+/).filter(Boolean);
      conta = partes.length > 1 ? `${partes.slice(0, -1).join("")}-${partes[partes.length - 1]}` : partes[0];
    }
    break;
  }
  const periodo = pages
    .join("\n")
    .split(/\r?\n/)
    .find((l) => /^per[ií]odo\b/i.test(l.trim()));
  const datas = periodo ? [...periodo.matchAll(new RegExp(RE_DATA4, "g"))].map((m) => parseData4(m[0])) : [];
  return {
    instituicao,
    agencia,
    conta,
    periodoInicio: datas[0] ?? null,
    periodoFim: datas[1] ?? null,
  };
}

/* ── leitura da tabela ──────────────────────────────────────────────────── */

/**
 * Linha ancora. Grupos: 1 data, 2 tipo, 3 trecho entre o tipo e o valor
 * (pedaco da descricao, ou "Tarifa"), 4 sinal do valor, 5 valor, 6 sinal do
 * saldo, 7 saldo, 8 trecho depois do saldo (pedaco da contraparte).
 */
const RE_ANCORA =
  /^(\d{2}\/\d{2}\/\d{2}) (Entrada|Saída)\b ?(.*?) ?(-)? ?R\$ ?(-)?([\d.]+,\d{2}) R\$ ?(-)?([\d.]+,\d{2})(?: (.*))?$/;

/**
 * O meio de pagamento: `Transferência | Pix ...`, `Maestro | Débito`... So
 * letras antes da barra e uma palavra depois; o resto da linha e contraparte.
 * "Recarga (98) 9xxxx | Claro" tem algarismos: e nome, nao meio.
 */
const RE_MEIO = /^(\p{Lu}[\p{L} ]*? \| \p{Lu}\p{L}*)(?: (.*))?$/u;

/** Fim da tabela: o bloco do comprovante e o rodape da ultima pagina. */
const RE_FIM_TABELA = /^informacoes do comprovante$/;

/**
 * Onde comeca a contraparte numa linha misturada. A contraparte e a coluna da
 * direita, entao tudo o que vem depois do inicio dela e contraparte.
 * Heuristica de texto (o pdf.js nao entrega a coordenada x aqui): serve para
 * montar a descricao; a prova nao depende dela.
 */
const RE_INICIO_CONTRAPARTE = new RegExp(
  [
    // "NU PAGAMENTOS", "STONE INSTITUIÇÃO", "SUMUP SOCIEDADE", "99PAY INSTITUICAO"
    "(?:^|\\s)(?=[A-Z0-9À-Ý]+ (?:PAGAMENTOS|INSTITUI[CÇ][AÃ]O|INSTITUIçãO|SOCIEDADE)\\b)",
    "(?:^|\\s)(?=(?:MERCADO PAGO|SHPP BRASIL|CAIXA ECONOMICA|PAGSEGURO INTERNET|ITAÚ UNIBANCO)\\b)",
    "(?:^|\\s)(?=(?:BANCO|Banco|CIELO|MIDWAY)\\b)",
    // continuacao de contraparte que comeca a linha
    "^(?=(?:INSTITUI[CÇ][AÃ]O|INSTITUIçãO|DE PAGAMENTO|PAGAMENTO|PAGAMENTOS|S\\.A\\.|INVESTIMENTO|CRÉDITO|Ag:)(?:\\s|$|,))",
  ].join("|"),
);

function separaContraparte(linha: string): { descricao: string; contraparte: string } {
  const m = RE_INICIO_CONTRAPARTE.exec(linha);
  if (!m) return { descricao: linha, contraparte: "" };
  const corte = m.index + m[0].length;
  return { descricao: linha.slice(0, corte).trim(), contraparte: linha.slice(corte).trim() };
}

interface Ancora {
  linha: string;
  data: PlainDate;
  tipo: "Entrada" | "Saída";
  trecho: string;
  valorCentavos: number;
  saldoCentavos: number;
  contraparte: string;
}

function lerAncora(linha: string): Ancora | null {
  const m = linha.match(RE_ANCORA);
  if (!m) return null;
  const d = parseData2(m[1]);
  if (!d) return null;
  const tipo = m[2] as "Entrada" | "Saída";
  const negativo = m[4] === "-" || m[5] === "-";
  // o tipo tem de bater com o sinal: "Saída" sempre com "-", "Entrada" nunca
  if ((tipo === "Saída") !== negativo) return null;
  const valor = parseValorBr(m[6]);
  if (valor === 0) return null;
  const saldo = parseValorBr(m[8]);
  return {
    linha,
    data: d,
    tipo,
    trecho: (m[3] ?? "").trim(),
    valorCentavos: negativo ? -valor : valor,
    saldoCentavos: m[7] === "-" ? -saldo : saldo,
    contraparte: (m[9] ?? "").trim(),
  };
}

interface Bloco {
  ancora: Ancora;
  acima: string[];
  abaixo: string[];
}

/** Linha que nunca e pedaco de descricao nem de contraparte. */
function linhaSuspeita(linha: string): boolean {
  return /^\d{2}\/\d{2}\/\d{2,4}\b/.test(linha) || /R\$/.test(linha);
}

/** Linhas de meio de pagamento ("X | Y") num bloco. */
function meios(b: Bloco): number {
  return [...b.acima, ...b.abaixo].filter((l) => RE_MEIO.test(l)).length;
}

/**
 * Cada bloco tem a descricao certa? Tarifa: o meio e a propria palavra
 * "Tarifa" na ancora, sem linha de meio. Os demais: exatamente uma linha de
 * meio de pagamento. Nenhum "|" na ancora.
 */
function blocoValido(b: Bloco): boolean {
  if (b.ancora.linha.includes("|")) return false;
  if (b.ancora.trecho === "Tarifa") return meios(b) === 0;
  return meios(b) === 1;
}

/**
 * Divide as linhas de uma pagina em blocos centrados na ancora. Devolve null
 * quando a conta nao fecha (sobra ou falta linha) ou um bloco fica sem o meio
 * de pagamento certo.
 */
function montarBlocos(linhas: string[]): Bloco[] | null {
  const blocos: Bloco[] = [];
  let pendentes: string[] = [];
  for (const linha of linhas) {
    const ancora = lerAncora(linha);
    if (!ancora) {
      pendentes.push(linha);
      continue;
    }
    const anterior = blocos[blocos.length - 1];
    if (anterior) {
      const n = anterior.acima.length;
      if (pendentes.length < n) return null;
      anterior.abaixo = pendentes.slice(0, n);
      pendentes = pendentes.slice(n);
    }
    blocos.push({ ancora, acima: pendentes, abaixo: [] });
    pendentes = [];
  }
  const ultimo = blocos[blocos.length - 1];
  if (!ultimo) return pendentes.length === 0 ? [] : null;
  if (pendentes.length !== ultimo.acima.length) return null;
  ultimo.abaixo = pendentes;
  return blocos.every(blocoValido) ? blocos : null;
}

/**
 * Le a tabela de uma pagina. Quando a conta dos blocos nao fecha, procura a
 * linha que sobra: a primeira cuja retirada fecha a pagina. Essa linha vai
 * para as nao lidas, e os blocos sem ela seguem lidos. Sem essa linha unica,
 * todas as linhas soltas da pagina ficam como nao lidas.
 */
function lerPagina(linhas: string[], pagina: number): { blocos: Bloco[]; unread: UnreadLine[] } {
  const suspeitas = linhas.filter((l) => !lerAncora(l) && linhaSuspeita(l));
  const limpas = linhas.filter((l) => !suspeitas.includes(l));
  const unread: UnreadLine[] = suspeitas.map((text) => ({ page: pagina, text }));

  const direto = montarBlocos(limpas);
  if (direto) return { blocos: direto, unread };

  for (let i = 0; i < limpas.length; i++) {
    if (lerAncora(limpas[i])) continue;
    const sem = [...limpas.slice(0, i), ...limpas.slice(i + 1)];
    const blocos = montarBlocos(sem);
    if (blocos) return { blocos, unread: [...unread, { page: pagina, text: limpas[i] }] };
  }

  const blocos: Bloco[] = limpas
    .map(lerAncora)
    .filter((a): a is Ancora => a !== null)
    .map((ancora) => ({ ancora, acima: [], abaixo: [] }));
  const soltas = limpas.filter((l) => !lerAncora(l)).map((text) => ({ page: pagina, text }));
  return { blocos, unread: [...unread, ...(soltas.length ? soltas : [{ page: pagina, text: "(página sem conta de linhas)" }])] };
}

/** Descricao, meio e contraparte de um bloco. */
function montarLancamento(b: Bloco): { nome: string; descricao: string; meio: string; contraparte: string } {
  const nome: string[] = [];
  const contra: string[] = [];
  let meio = "";
  const vizinha = (linha: string) => {
    const m = linha.match(RE_MEIO);
    if (m) {
      meio = m[1];
      if (m[2]) contra.push(m[2]);
      return;
    }
    const s = separaContraparte(linha);
    if (s.descricao) nome.push(s.descricao);
    if (s.contraparte) contra.push(s.contraparte);
  };
  b.acima.forEach(vizinha);
  if (b.ancora.trecho === "Tarifa") meio = "Tarifa";
  else if (b.ancora.trecho) nome.push(b.ancora.trecho);
  if (b.ancora.contraparte) contra.push(b.ancora.contraparte);
  b.abaixo.forEach(vizinha);
  const nomeTexto = nome.join(" ").replace(/\s+/g, " ").trim();
  const descricao = [nomeTexto, meio === "Tarifa" ? "" : meio].filter(Boolean).join(" ");
  return {
    nome: nomeTexto,
    descricao: meio === "Tarifa" ? "Tarifa" : descricao,
    meio,
    contraparte: contra.join(" ").replace(/\s+-\s*$/, "").replace(/\s+/g, " ").trim(),
  };
}

/** A descricao da Transaction, no mesmo padrao do OFX e do CSV da Stone. */
function descricaoPlanilha(nome: string, meio: string, entrada: boolean): string {
  if (meio === "Tarifa") return DESCRICAO_TARIFA;
  return descricaoDoMemo(nome ? `${nome} - ${meio}` : meio, entrada);
}

/**
 * Le as paginas de texto de um extrato Stone. Nao lanca: devolve o que leu,
 * as linhas nao lidas e a prova, para o roteador decidir.
 */
export function parseStonePages(pages: string[]): StoneParseResult {
  const cabecalho = readHeader(pages);
  const account = accountRefFor(cabecalho.instituicao, cabecalho.conta);
  const transactions: Transaction[] = [];
  const lancamentos: StoneLancamento[] = [];
  const unread: UnreadLine[] = [];
  const linhasComSaldo: LinhaComSaldo[] = [];

  pages.forEach((pageText, pageIndex) => {
    // Antes do cabecalho das colunas fica a identificacao (ignorada por
    // posicao); depois do comprovante, o rodape. Dentro da tabela, toda linha
    // tem de caber num bloco.
    const tabela: string[] = [];
    let naTabela = false;
    for (const bruta of pageText.split(/\r?\n/)) {
      const linha = limpa(bruta);
      const chave = semAcento(linha);
      if (!naTabela) {
        if (RE_CABECALHO_TABELA.test(chave)) naTabela = true;
        else if (RE_ANCORA.test(linha)) {
          naTabela = true;
          tabela.push(linha);
        }
        continue;
      }
      if (RE_FIM_TABELA.test(chave)) break;
      if (!linha || RE_CABECALHO_TABELA.test(chave)) continue;
      tabela.push(linha);
    }

    const { blocos, unread: soltas } = lerPagina(tabela, pageIndex);
    unread.push(...soltas);
    for (const b of blocos) {
      const { nome, descricao, meio, contraparte } = montarLancamento(b);
      const a = b.ancora;
      const entrada = a.tipo === "Entrada";
      lancamentos.push({
        data: a.data,
        tipo: a.tipo,
        descricao,
        meio,
        contraparte,
        valorCentavos: a.valorCentavos,
        saldoCentavos: a.saldoCentavos,
        pagina: pageIndex,
      });
      linhasComSaldo.push({ data: a.data, valorCentavos: a.valorCentavos, saldoCentavos: a.saldoCentavos });
      transactions.push({
        date: a.data,
        description: descricaoPlanilha(nome, meio, entrada),
        direction: entrada ? "credit" : "debit",
        amount: Money.fromCents(Math.abs(a.valorCentavos)),
        account,
        sourceOrder: transactions.length,
        rawLine: [...b.acima, a.linha, ...b.abaixo].join(" / "),
      });
    }
  });

  const prova = provarLeitura({
    grupos: gruposPorSaldo(linhasComSaldo),
    linhasNaoLidas: unread.map((u) => ({ pagina: u.page, texto: u.text })),
    saldoInicialDeclarado: null,
    saldoFinalDeclarado: null,
    periodoInicio: cabecalho.periodoInicio,
    periodoFim: cabecalho.periodoFim,
  });

  return { transactions, lancamentos, unread, cabecalho, prova };
}

/** A leitura pode ser aceita? Quem decide e o modulo comum da prova (RN-06). */
export function isTrustworthy(r: StoneParseResult): boolean {
  return leituraAceita(r.prova);
}

/** Motivo da recusa, com o codigo do catalogo no comeco (`LEITURA_...: frase`). */
export function rejectionReason(r: StoneParseResult): string | null {
  const recusa = motivoRecusa(r.prova);
  return recusa ? `${recusa.codigo}: ${recusa.mensagem}` : null;
}

/**
 * A entrada do registro de parsers de PDF (`PARSERS_PDF` em `hybrid.ts`, T6).
 * Tem a forma de `ParserPdfBanco`: id, banco, assinatura e leitura com prova.
 */
export const STONE_PDF_PARSER = {
  id: STONE_PARSER_ID,
  banco: "Stone",
  reconhece: (pages: string[]): boolean => isStoneStatement(pages),
  ler: (pages: string[]): StoneParseResult => parseStonePages(pages),
};
