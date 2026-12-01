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
 * PARSER DETERMINISTICO — extrato da Conta Digital iFood (PDF).
 *
 * O layout (texto do pdf.js, uma string por pagina):
 *
 *   Extrato da Conta Digital iFood <titular>
 *   Solicitado em dd/mm/aaaa CNPJ ...
 *   Conta 000000000-0
 *   Período selecionado dd/mm/aaaa a dd/mm/aaaa      (as vezes "--/--/----")
 *   Saldo disponível no final do período selecionado: R$ 253,54
 *   Data Movimentação Descrição da movimentação Valor
 *   27/11/2026 Pix Pix enviado
 *   -R$ 90,00                                         <- valor na linha seguinte
 *   13/11/2026 Pix Pix enviado -R$ 170,00             <- ou na mesma linha
 *   Saldo do dia 27/11/2026 R$ 253,54                 <- saldo, mesma linha
 *   Saldo do dia 25/11/2026
 *   R$ 603,54                                         <- ou na seguinte
 *   IFOOD.COM AGENCIA ... / Em caso de dúvida ... / 1 de 4   (rodape)
 *
 * A lista vem do mais novo para o mais antigo. Quem descobre isso e a prova
 * (RN-09), pelo saldo: o parser nao presume a ordem.
 *
 * "Saldo do dia" nunca vira lancamento: vira CONFERENCIA (ENT-03). O saldo do
 * cabecalho ("Saldo disponível no final do período") e o saldo final
 * declarado (RN-08). O extrato nao declara saldo inicial.
 *
 * A regra de aceite NAO mora aqui: o parser so le e entrega os itens ao modulo
 * comum da prova (`statementProof.ts`, ENT-04).
 */

/** Uma linha da tabela que nao virou lancamento nem conferencia. */
export interface UnreadLine {
  page: number;
  text: string;
}

export interface IfoodHeader {
  instituicao: string;
  conta: string;
  periodoInicio: PlainDate | null;
  periodoFim: PlainDate | null;
  /** "Saldo disponível no final do período selecionado", em centavos. */
  saldoFinalDeclarado: number | null;
}

export interface IfoodParseResult {
  transactions: Transaction[];
  unread: UnreadLine[];
  cabecalho: IfoodHeader;
  /** a prova do modulo comum (ENT-04): e ela que decide o aceite. */
  prova: ResultadoProva;
}

export const IFOOD_PARSER_ID = "ifood-pdf";
const INSTITUICAO = "iFood";

/* ── utilitarios ────────────────────────────────────────────────────────── */

function semAcento(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function limpa(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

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

function parseValorBr(s: string): number {
  return Number(s.replace(/\./g, "").replace(",", ""));
}

/* ── padroes de linha ───────────────────────────────────────────────────── */

/** Valor `-R$ 1.200,00`, `R$ 99,18` ou `R$ -5,00`. */
const VALOR = String.raw`(-)?\s*R\$\s*(-)?\s*(\d{1,3}(?:\.\d{3})*,\d{2})`;

/** Lancamento com o valor na mesma linha (valor ancorado no FIM da linha). */
const RE_LANCAMENTO_COM_VALOR = new RegExp(String.raw`^(\d{2}\/\d{2}\/\d{4})\s+(.+?)\s+${VALOR}$`);
/** Lancamento cujo valor vem na linha seguinte. */
const RE_LANCAMENTO_SEM_VALOR = /^(\d{2}\/\d{2}\/\d{4})\s+(\S.*)$/;
/** Linha que e so um valor: completa o lancamento ou o saldo da linha anterior. */
const RE_SO_VALOR = new RegExp(String.raw`^${VALOR}$`);
/** "Saldo do dia dd/mm/aaaa", com ou sem o valor na mesma linha (sem acento). */
const RE_SALDO_DO_DIA = new RegExp(
  String.raw`^saldo do dia (\d{2}\/\d{2}\/\d{4})(?:\s+${VALOR})?$`,
  "i",
);

/** Cabecalho das colunas (sem acento): marca onde a tabela comeca. */
const RE_CABECALHO_TABELA = /^data movimentacao descricao da movimentacao valor$/;

/**
 * Linhas estruturais DENTRO da tabela que nao sao lancamento: rodape e numero
 * da pagina. Cada linha do rodape tem o seu padrao, para que uma linha estranha
 * no meio da tabela nunca passe por rodape (ERR-17).
 */
const RE_RUIDO_NA_TABELA = [
  /^$/,
  RE_CABECALHO_TABELA,
  /^ifood\.com agencia de restaurantes online s\.a\., cnpj: [\d./-]+\.?$/,
  /^em caso de duvida, entre em contato com o nosso atendimento\b/,
  /^segunda a sexta, das \S+ as \S+ e aos sabados, das \S+ as \S+\.?$/,
  /^\d+ de \d+$/,
];

/* ── reconhecimento ─────────────────────────────────────────────────────── */

/**
 * Este texto e um extrato da Conta Digital iFood? (RN-07, assinatura do
 * cabecalho, UC-04 passo 3)
 *
 * Olha so a 1a pagina e exige as duas marcas:
 *   - a 1a linha comeca com "Extrato da Conta Digital iFood";
 *   - o cabecalho das colunas "Data Movimentação Descrição da movimentação
 *     Valor" aparece antes do primeiro lancamento.
 *
 * Por ser ancorado na 1a linha, "iFood" numa descricao de outro banco nao
 * casa, e "PagSeguro" numa descricao do iFood nao muda nada aqui (AC-29).
 */
export function isIfoodStatement(input: string | string[]): boolean {
  const primeira = Array.isArray(input) ? (input[0] ?? "") : input;
  const linhas = primeira
    .split(/\r?\n/)
    .map((l) => semAcento(limpa(l)))
    .filter((l) => l.length > 0);
  if (!/^extrato da conta digital ifood\b/.test(linhas[0] ?? "")) return false;
  for (const linha of linhas) {
    if (RE_CABECALHO_TABELA.test(linha)) return true;
    if (RE_LANCAMENTO_SEM_VALOR.test(linha) || RE_SALDO_DO_DIA.test(linha)) return false;
  }
  return false;
}

/* ── cabecalho ──────────────────────────────────────────────────────────── */

const RE_SALDO_FINAL_CABECALHO = new RegExp(
  String.raw`^saldo disponivel no final do periodo selecionado:?\s*${VALOR}$`,
  "i",
);

function valorComSinal(m: RegExpMatchArray, inicio: number): number {
  const cents = parseValorBr(m[inicio + 2]);
  return m[inicio] === "-" || m[inicio + 1] === "-" ? -cents : cents;
}

/** Le o bloco de identificacao de uma pagina (tudo antes da tabela). */
export function readHeader(pageText: string): IfoodHeader {
  let conta = "";
  let periodoInicio: PlainDate | null = null;
  let periodoFim: PlainDate | null = null;
  let saldoFinalDeclarado: number | null = null;
  for (const bruta of pageText.split(/\r?\n/)) {
    const linha = limpa(bruta);
    const chave = semAcento(linha);
    if (RE_CABECALHO_TABELA.test(chave)) break;
    const mConta = linha.match(/^Conta\s+([\d.-]+)$/i);
    if (mConta && !conta) conta = mConta[1];
    if (/^periodo selecionado\b/.test(chave)) {
      const datas = [...linha.matchAll(new RegExp(RE_DATA, "g"))].map((m) => parseData(m[0]));
      periodoInicio = datas[0] ?? null;
      periodoFim = datas[1] ?? null;
    }
    const mSaldo = chave.match(RE_SALDO_FINAL_CABECALHO);
    if (mSaldo) saldoFinalDeclarado = valorComSinal(mSaldo, 1);
  }
  return { instituicao: INSTITUICAO, conta, periodoInicio, periodoFim, saldoFinalDeclarado };
}

/* ── leitura ────────────────────────────────────────────────────────────── */

/** Linha de data ou de saldo que espera o valor na linha seguinte. */
type Pendente =
  | { tipo: "lancamento"; page: number; linha: string; data: PlainDate; descricao: string }
  | { tipo: "saldo"; page: number; linha: string; data: PlainDate };

/**
 * Le as paginas de texto de um extrato iFood. Nao lanca: devolve o que
 * conseguiu ler MAIS a prova e as linhas nao lidas, para quem chamou decidir se
 * aceita o resultado.
 *
 * Dentro da tabela o criterio e estrito: toda linha vira lancamento, saldo,
 * valor da linha anterior ou ruido conhecido (rodape, cabecalho repetido). O
 * resto conta como nao lida (ERR-17).
 */
export function parseIfoodPages(pages: string[]): IfoodParseResult {
  const cabecalho = readHeader(pages[0] ?? "");
  const account = accountRefFor(cabecalho.instituicao, cabecalho.conta);

  const transactions: Transaction[] = [];
  const unread: UnreadLine[] = [];
  const itens: ItemPorData[] = [];
  let pendente: Pendente | null = null;

  const lancar = (data: PlainDate, descricao: string, comSinal: number, rawLine: string) => {
    itens.push({ tipo: "lancamento", data, valorCentavos: comSinal });
    transactions.push({
      date: data,
      description: descricao,
      direction: comSinal < 0 ? "debit" : "credit",
      amount: Money.fromCents(Math.abs(comSinal)),
      account,
      sourceOrder: transactions.length,
      rawLine,
    });
  };
  const fecharPendente = (comSinal: number, linhaValor: string) => {
    const p = pendente as Pendente;
    if (p.tipo === "saldo") itens.push({ tipo: "saldo", data: p.data, saldoCentavos: comSinal });
    else lancar(p.data, p.descricao, comSinal, `${p.linha} ${linhaValor}`);
    pendente = null;
  };
  const outrosSaldosFinais: number[] = [];
  const largarPendente = () => {
    if (pendente) unread.push({ page: pendente.page, text: pendente.linha });
    pendente = null;
  };

  pages.forEach((pageText, pageIndex) => {
    // O cabecalho se repete em toda pagina. O saldo final de cada pagina
    // seguinte vai para a prova: valor diferente do calculado e ERR-19 (M-06).
    // Pagina sem o saldo no cabecalho conta como linha nao lida.
    if (pageIndex > 0) {
      const h = readHeader(pageText);
      if (h.saldoFinalDeclarado === null) {
        if (cabecalho.saldoFinalDeclarado !== null) {
          unread.push({ page: pageIndex, text: "saldo final do cabeçalho ausente" });
        }
      } else {
        outrosSaldosFinais.push(h.saldoFinalDeclarado);
      }
    }

    // Tudo antes da tabela e o bloco de identificacao: ignorado por POSICAO.
    let naTabela = false;
    for (const bruta of pageText.split(/\r?\n/)) {
      const linha = limpa(bruta);
      const chave = semAcento(linha);
      if (!naTabela) {
        if (
          RE_CABECALHO_TABELA.test(chave) ||
          RE_LANCAMENTO_SEM_VALOR.test(linha) ||
          RE_SALDO_DO_DIA.test(chave)
        ) {
          naTabela = true;
        } else continue;
      }
      // o rodape e o cabecalho repetido podem cair entre o rotulo e o valor
      if (RE_RUIDO_NA_TABELA.some((re) => re.test(chave))) continue;

      const soValor = linha.match(RE_SO_VALOR);
      if (soValor) {
        if (pendente) fecharPendente(valorComSinal(soValor, 1), linha);
        else unread.push({ page: pageIndex, text: linha });
        continue;
      }
      // qualquer outra linha: o rotulo pendente ficou sem valor
      largarPendente();

      const saldo = chave.match(RE_SALDO_DO_DIA);
      if (saldo) {
        const data = parseData(saldo[1]);
        if (!data) {
          unread.push({ page: pageIndex, text: linha });
        } else if (saldo[4] !== undefined) {
          itens.push({ tipo: "saldo", data, saldoCentavos: valorComSinal(saldo, 2) });
        } else {
          pendente = { tipo: "saldo", page: pageIndex, linha, data };
        }
        continue;
      }

      const comValor = linha.match(RE_LANCAMENTO_COM_VALOR);
      if (comValor) {
        const data = parseData(comValor[1]);
        if (!data) unread.push({ page: pageIndex, text: linha });
        else lancar(data, limpa(comValor[2]), valorComSinal(comValor, 3), linha);
        continue;
      }

      const semValor = linha.match(RE_LANCAMENTO_SEM_VALOR);
      if (semValor) {
        const data = parseData(semValor[1]);
        if (!data) unread.push({ page: pageIndex, text: linha });
        else
          pendente = {
            tipo: "lancamento",
            page: pageIndex,
            linha,
            data,
            descricao: limpa(semValor[2]),
          };
        continue;
      }

      unread.push({ page: pageIndex, text: linha });
    }
  });
  largarPendente();

  const prova = provarLeitura({
    grupos: gruposPorData(itens),
    linhasNaoLidas: unread.map((u) => ({ pagina: u.page, texto: u.text })),
    // o iFood nao declara saldo inicial; o final vem do cabecalho (RN-08)
    saldoInicialDeclarado: null,
    saldoFinalDeclarado: cabecalho.saldoFinalDeclarado,
    outrosSaldosFinaisDeclarados: outrosSaldosFinais,
    periodoInicio: cabecalho.periodoInicio,
    periodoFim: cabecalho.periodoFim,
  });

  return { transactions, unread, cabecalho, prova };
}

/** A leitura pode ser aceita? Quem decide e o modulo comum da prova (RN-06). */
export function isTrustworthy(r: IfoodParseResult): boolean {
  return leituraAceita(r.prova);
}

/** Motivo da recusa, com o codigo do catalogo no comeco (`LEITURA_...: frase`). */
export function rejectionReason(r: IfoodParseResult): string | null {
  const recusa = motivoRecusa(r.prova);
  return recusa ? `${recusa.codigo}: ${recusa.mensagem}` : null;
}

/**
 * Entrada do iFood no registro de parsers de PDF do roteador (`PARSERS_PDF`,
 * `hybrid.ts`, formato `ParserPdfBanco`). O registro em si e da T6.
 */
export const IFOOD_PDF_PARSER = {
  id: IFOOD_PARSER_ID,
  banco: INSTITUICAO,
  reconhece: (pages: string[]): boolean => isIfoodStatement(pages),
  ler: (pages: string[]): IfoodParseResult => parseIfoodPages(pages),
} as const;
