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
 * PARSER DETERMINISTICO — extrato de conta PagBank / PagSeguro (PDF).
 *
 * Este layout nao precisa de modelo nenhum: cada lancamento ocupa UMA linha, no
 * formato `dd/mm/aaaa <descricao> R$ 0,00`, e a saida vem com sinal negativo.
 * Ler isso com IA e pagar latencia e incerteza por um trabalho que uma regex
 * faz sem errar — e sem variar de uma execucao para a outra.
 *
 * O que torna esta leitura CONFERIVEL, e nao apenas plausivel, sao as linhas
 * "Saldo do dia" que o extrato traz ao fim de cada data. Elas nao viram
 * lancamento: viram CONFERENCIA. A soma dos lancamentos do dia tem de explicar
 * exatamente a diferenca entre o saldo daquele dia e o do dia anterior. Se
 * fechar em todos os dias, a extracao esta provadamente completa — nenhum
 * lancamento a mais, nenhum a menos. Se nao fechar, o resultado e recusado e
 * quem le o arquivo passa a ser a IA (ver adapters/parsers/hybrid.ts).
 *
 * A regra de aceite NAO mora aqui: o parser so le e entrega os itens (lancamento
 * e saldo, por data) ao modulo comum da prova (`statementProof.ts`, ENT-04).
 */

/** Uma linha do extrato que nao virou lancamento nem conferencia. */
export interface UnreadLine {
  page: number;
  text: string;
}

/** Conferencia da extracao pela cadeia de "Saldo do dia". */
export interface BalanceAudit {
  /** dias com saldo declarado que foi possivel conferir contra o dia anterior. */
  conferidos: number;
  /** dias em que a soma dos lancamentos NAO explicou a variacao do saldo. */
  divergentes: number;
  /** lancamentos com data fora do periodo declarado no cabecalho. */
  foraDoPeriodo: number;
  /** detalhe das divergencias, para o log de diagnostico. */
  detalhes: string[];
}

export interface PagBankParseResult {
  transactions: Transaction[];
  audit: BalanceAudit;
  unread: UnreadLine[];
  cabecalho: PagBankHeader;
  /** a prova do modulo comum (ENT-04): e ela que decide o aceite. */
  prova: ResultadoProva;
}

export interface PagBankHeader {
  instituicao: string;
  agencia: string;
  conta: string;
  periodoInicio: PlainDate | null;
  periodoFim: PlainDate | null;
}

export const PAGBANK_PARSER_ID = "pagbank-pdf";

/* ── reconhecimento ─────────────────────────────────────────────────────── */

function semAcento(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * Este texto e um extrato PagBank/PagSeguro? (RN-07, assinatura do cabecalho)
 *
 * Olha so a 1a pagina, e so o que vem ANTES da tabela: o bloco de
 * identificacao do emissor. Exige as tres marcas juntas:
 *   - uma linha do emissor: "<codigo> - PagSeguro Internet ..." ou "PagBank ...";
 *   - a linha "Extrato da conta", sozinha;
 *   - o cabecalho das colunas da tabela ("Data ... Valor" / "Descrição").
 *
 * Por que antes da tabela: "PAGSEGURO INTERNET" aparece como CONTRAPARTE no
 * extrato da Stone, e "PagSeguro" numa descricao do iFood. Procurar o nome no
 * texto inteiro mandaria esses extratos para o parser errado (AC-29).
 *
 * Recebe as paginas ou o texto. No texto, o bloco antes do primeiro cabecalho
 * de tabela e o da 1a pagina, entao o resultado e o mesmo.
 */
export function isPagBankStatement(input: string | string[]): boolean {
  const primeira = Array.isArray(input) ? (input[0] ?? "") : input;
  let emissor = false;
  let documento = false;
  for (const bruta of primeira.split(/\r?\n/)) {
    const original = bruta.replace(/\s+/g, " ").trim();
    const linha = semAcento(original);
    if (RE_CABECALHO_TABELA.test(linha) || RE_LANCAMENTO.test(original)) {
      // a tabela comecou: so vale se for o cabecalho das colunas
      return emissor && documento && RE_CABECALHO_TABELA.test(linha);
    }
    if (RE_EMISSOR.some((re) => re.test(linha))) emissor = true;
    if (/^extrato da conta$/.test(linha)) documento = true;
  }
  return false;
}

/** Linha do emissor no bloco de identificacao (ja sem acento e minuscula). */
const RE_EMISSOR = [/^\d{3}\s*-\s*pagseguro internet\b/, /^pagbank\b/];

/* ── leitura do cabecalho ───────────────────────────────────────────────── */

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

export function readHeader(text: string): PagBankHeader {
  const linhas = text.split(/\r?\n/);
  const achar = (re: RegExp): string => {
    for (const l of linhas) {
      const m = l.match(re);
      if (m) return (m[1] ?? "").trim();
    }
    return "";
  };
  // "290 - PagSeguro Internet S/A" -> o nome vem depois do codigo do banco
  const emissor =
    achar(/^\s*\d{3}\s*-\s*(.+?)\s*$/) ||
    (/pagbank/i.test(text) ? "PagBank" : "PagSeguro Internet S/A");
  const periodo = linhas.find((l) => /per[ií]odo/i.test(l)) ?? "";
  const datasPeriodo = [...periodo.matchAll(new RegExp(RE_DATA, "g"))].map((m) => parseData(m[0]));
  return {
    instituicao: emissor,
    agencia: achar(/Ag[êe]ncia\s+([\d-]+)/i),
    conta: achar(/Conta\s+([\d.-]+)/i),
    periodoInicio: datasPeriodo[0] ?? null,
    periodoFim: datasPeriodo[1] ?? null,
  };
}

/* ── leitura das linhas ─────────────────────────────────────────────────── */

/**
 * `17/07/2026 Vendas - Disponivel PIX R$ 49,28`
 * `11/08/2026 QR Code Pix enviado - UMBU SOLUCOES LTDA -R$ 456,00`
 *
 * O sinal pode vir antes do "R$" (como neste extrato) ou depois; a descricao e
 * capturada de forma nao-gulosa e o valor esta ancorado no FIM da linha, entao
 * um "R$" que apareca no meio da descricao nao confunde a leitura.
 */
const RE_LANCAMENTO =
  /^(\d{2}\/\d{2}\/\d{4})\s+(.+?)\s+(-)?\s*R\$\s*(-)?\s*([\d.]+,\d{2})\s*$/;

/**
 * Cabecalho das colunas — marca onde a TABELA comeca em cada pagina. O pdf.js
 * agrupa por altura, entao "Data ... Valor" e "Descrição" caem em linhas
 * separadas; as duas formas contam.
 */
const RE_CABECALHO_TABELA = /^data\b.*\b(valor|descric)/i;

/**
 * Linhas estruturais que aparecem DENTRO da tabela e nao sao lancamento:
 * repeticao do cabecalho na virada de pagina, rodape, numero de pagina.
 *
 * O bloco de identificacao (nome do titular, CNPJ, agencia, conta, periodo) NAO
 * precisa estar aqui: ele fica ANTES do cabecalho da tabela, e tudo o que vem
 * antes e ignorado por posicao. Enumerar nome de empresa seria impossivel.
 */
const RE_RUIDO_NA_TABELA = [
  /^\s*$/,
  RE_CABECALHO_TABELA,
  /^descricao$/,
  /^valor$/,
  /^data$/,
  /^pagina\s+\d+/,
];

/** Descricao que representa SALDO — conferencia, nunca lancamento. */
function classificaSaldo(descricao: string): "dia" | "inicial" | "final" | "outro" | null {
  const d = semAcento(descricao).trim();
  if (/^saldo do dia\b/.test(d)) return "dia";
  if (/^saldo\s+(anterior|inicial)\b/.test(d)) return "inicial";
  if (/^saldo\s+final\b/.test(d)) return "final";
  if (/^saldo\s+(em conta|atual|disponivel)/.test(d)) return "outro";
  return null;
}

function parseValorBr(s: string): number {
  return Math.round(Number(s.replace(/\./g, "").replace(",", ".")) * 100);
}

/**
 * Le as paginas de texto de um extrato PagBank. Nao lanca: devolve o que
 * conseguiu ler MAIS a prova e as linhas nao lidas, para quem chamou decidir se
 * aceita o resultado.
 */
export function parsePagBankPages(pages: string[]): PagBankParseResult {
  const textoTodo = pages.join("\n");
  const cabecalho = readHeader(textoTodo);
  const account = accountRefFor(cabecalho.instituicao, cabecalho.conta);

  const transactions: Transaction[] = [];
  const unread: UnreadLine[] = [];
  const itens: ItemPorData[] = [];
  let saldoInicialDeclarado: number | null = null;
  let saldoFinalDeclarado: number | null = null;
  /** "Saldo final" repetido em outra linha ou pagina (ERR-19, M-06). */
  const outrosSaldosFinais: number[] = [];

  pages.forEach((pageText, pageIndex) => {
    // Cada pagina tem um bloco de identificacao antes da tabela (e o cabecalho
    // das colunas se repete na pagina 2). Tudo o que vem ANTES da tabela e
    // ignorado por POSICAO; dentro da tabela, o criterio passa a ser estrito —
    // linha que nao vira lancamento nem saldo conta como nao lida.
    let naTabela = false;
    for (const bruta of pageText.split(/\r?\n/)) {
      const linha = bruta.replace(/\s+/g, " ").trim();
      // as comparacoes estruturais rodam SEM acento: o pdf.js entrega
      // "Descrição", e um /^descric/ literal nao casa com o "ç".
      const chave = semAcento(linha);
      if (!naTabela) {
        if (RE_CABECALHO_TABELA.test(chave) || RE_LANCAMENTO.test(linha)) naTabela = true;
        else continue;
      }
      if (RE_RUIDO_NA_TABELA.some((re) => re.test(chave))) continue;

      const m = linha.match(RE_LANCAMENTO);
      if (!m) {
        unread.push({ page: pageIndex, text: linha });
        continue;
      }
      const data = parseData(m[1]);
      if (!data) {
        unread.push({ page: pageIndex, text: linha });
        continue;
      }
      const descricao = m[2].replace(/\s+/g, " ").trim();
      const negativo = m[3] === "-" || m[4] === "-";
      const cents = parseValorBr(m[5]);
      const comSinal = negativo ? -cents : cents;

      // A virada de pagina nao importa: neste extrato os lancamentos de 10/08
      // terminam numa pagina e o "Saldo do dia" da mesma data abre a seguinte.
      // A prova agrupa por DATA, nao por pagina.
      const saldo = classificaSaldo(descricao);
      if (saldo === "dia") {
        itens.push({ tipo: "saldo", data, saldoCentavos: comSinal });
        continue;
      }
      if (saldo === "inicial") {
        // saldo anterior/inicial serve de ancora, nao de lancamento
        if (saldoInicialDeclarado === null) saldoInicialDeclarado = comSinal;
        continue;
      }
      if (saldo === "final") {
        if (saldoFinalDeclarado === null) saldoFinalDeclarado = comSinal;
        else outrosSaldosFinais.push(comSinal);
        continue;
      }
      if (saldo === "outro") continue; // saldo informativo: nunca lancamento

      itens.push({ tipo: "lancamento", data, valorCentavos: comSinal });
      transactions.push({
        date: data,
        description: descricao,
        direction: negativo ? "debit" : "credit",
        amount: Money.fromCents(cents),
        account,
        sourceOrder: transactions.length,
        rawLine: linha,
      });
    }
  });

  const prova = provarLeitura({
    grupos: gruposPorData(itens),
    linhasNaoLidas: unread.map((u) => ({ pagina: u.page, texto: u.text })),
    saldoInicialDeclarado,
    saldoFinalDeclarado,
    outrosSaldosFinaisDeclarados: outrosSaldosFinais,
    periodoInicio: cabecalho.periodoInicio,
    periodoFim: cabecalho.periodoFim,
  });

  return {
    transactions,
    audit: {
      conferidos: prova.prova.elosConferidos,
      divergentes: prova.prova.divergencias,
      foraDoPeriodo: prova.prova.foraDoPeriodo,
      detalhes: prova.prova.detalhes,
    },
    unread,
    cabecalho,
    prova,
  };
}

/**
 * A leitura pode ser aceita? Quem decide e o modulo comum da prova (RN-06):
 * cadeia de saldo fechada, saldo declarado igual ao calculado, nenhuma data
 * fora do periodo e nada de sobra que o parser nao soube interpretar.
 *
 * O criterio e deliberadamente severo. Um parser deterministico que erra em
 * silencio e pior do que nao ter parser nenhum: o erro dele parece certeza. Na
 * duvida, recusamos e deixamos a IA ler o arquivo.
 *
 * LIMITE CONHECIDO: o PagBank nao declara saldo inicial, entao os lancamentos
 * do PRIMEIRO dia nao entram na conferencia de valor (FA-09,
 * `primeiroEloSemSaldoAnterior`). A falta de uma linha ali e pega pela regra de
 * linha nao lida. Do segundo dia em diante, todo lancamento esta coberto.
 */
export function isTrustworthy(r: PagBankParseResult): boolean {
  return leituraAceita(r.prova);
}

/**
 * Motivo da recusa, em uma frase, com o codigo do catalogo no comeco
 * (`LEITURA_...: frase`). Vai para o log e para o relatorio.
 */
export function rejectionReason(r: PagBankParseResult): string | null {
  const recusa = motivoRecusa(r.prova);
  return recusa ? `${recusa.codigo}: ${recusa.mensagem}` : null;
}
