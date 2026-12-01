/**
 * Wiring do MOTOR no WebView do desktop (Tauri). O pipeline completo, na ordem:
 *
 *   -1. PERFIL da planilha de destino  (workbookProfiler — deterministico, IA so se preciso)
 *    0a. ROTEAMENTO: layout conhecido e conferivel?  (parsers/hybrid)
 *    0. RECONHECIMENTO do layout do extrato        (aiStatementParser)
 *    1..3. EXTRACAO paginada + agregacao           (aiStatementParser)
 *    4. CATEGORIZACAO em prompt proprio            (aiCategorizer)
 *    5. CONCILIACAO: particiona, deduplica contra a aba, faz backup e grava
 *    6. AUTO-AJUSTE das larguras de coluna
 *    7. SERIALIZACAO sob demanda, com progresso (o download)
 *
 * Cada estagio tem um prompt so seu. O perfil (estagio -1) e o que torna o
 * sistema adaptavel: e dele que sai o layout de escrita, a lista de categorias
 * validas e o padrao de descricao repassado aos estagios seguintes.
 */
import { RawStatement, StatementHistoryRepository } from "../application/ports";
import {
  AiStatementParser,
  AiRuntimeConfig,
  AiPartitionState,
} from "../adapters/ai/aiStatementParser";
import { TauriAiClient } from "../adapters/ai/tauriAiClient";
import {
  HybridStatementParser,
  MemoPageTextExtractor,
  StrategyInfo,
} from "../adapters/parsers/hybrid";
import {
  AiCategorizer,
  DecisaoAuditada,
  ResumoCategorizacao,
} from "../adapters/ai/aiCategorizer";
import { IdentityAgent } from "../adapters/ai/identityAgent";
import { UserRule } from "../domain/userRules";
import { profileWorkbook, refineColumnRules } from "../adapters/ai/workbookProfiler";
import { PdfjsTextExtractor } from "../adapters/pdf/pdfText";
import { GoogleSheetsTarget } from "../adapters/sheets/googleSheetsTarget";
import { XlsxSurgicalWriter } from "../adapters/writers/xlsxSurgical";
import { createWorkbook } from "../adapters/writers/createWorkbook";
import { MemoryLedger } from "../adapters/repo/memoryLedger";
import { InMemoryBackup, SystemClock } from "../adapters/backup";
import { importStatement } from "../application/importStatement";
import { buildDashboard, Dashboard } from "../application/dashboard";
import {
  WorkbookProfile,
  layoutFromProfile,
  describeProfileForPrompt,
  defaultProfile,
} from "../domain/workbookProfile";
import { ruleForColumn } from "../domain/listColumns";
import { DEFAULT_CATEGORIES } from "../domain/category";
import { Money } from "../domain/money";
import { ImportReport } from "../application/report";
import { Transaction } from "../domain/transaction";
import { fileHash } from "../domain/fileHash";
import { HistoricoError, isHistoricoError } from "../domain/statementRecord";
import {
  AccountOverride,
  BuiltRecords,
  HistoryConflict,
  HistoryDecision,
  HistoryPlan,
  MissingAccount,
  accountKeyOf,
  buildStatementRecords,
  commitStatementHistory,
  planStatementHistory,
} from "../application/statementHistory";
import { MonthTotal, monthTotal } from "../application/monthTotals";
import { agoraIsoComFuso } from "./historyLedger";
import {
  HISTORICO_MENSAGENS,
  HistoricoMensagemCodigo,
  codigoDoHistorico,
  podeTentarDeNovo,
} from "./historyMessages";

export interface ReconcileInput {
  fileBytes: Uint8Array;
  fileName: string;
  xlsxBytes: Uint8Array | null;
  /** provedor/modelo de IA ativos (vindos das Configuracoes). */
  aiConfig: AiRuntimeConfig;
  /**
   * As regras do usuario da carteira desta planilha (estagio 4a). Vazio => o
   * comportamento e exatamente o de antes: regras da casa e depois o modelo.
   */
  regras?: UserRule[];
  /**
   * O perfil ja calculado pela pre-analise (quando o usuario soltou o .xlsx).
   * Reaproveitar evita repetir o estagio -1 — que na planilha fora do padrao
   * custa uma chamada de IA. Ausente, o perfil e calculado aqui, como antes.
   */
  profilePronto?: WorkbookProfile | null;
  /** se presente, tambem grava no Google Sheets (escrita independente). */
  googleSheetId?: string | null;
  /** liga o log da resposta crua por chamada (modo debug). */
  debug?: boolean;
  /**
   * Conferencia por IA em paralelo (§3.8). Ligada por padrao; desligada,
   * a leitura provada segue valendo — muda so a confianca declarada.
   */
  validarComIa?: boolean;
  /**
   * Historico de extratos (UC-02). Ausente: a conciliacao roda como antes, sem
   * historico (CMP-04 no estado `vazio`).
   */
  historico?: HistoryHooks;
  /** progresso 0..1 + rotulo + estado por particao, para a barra de loading. */
  onProgress?: (value: number, label: string, partitions?: AiPartitionState[]) => void;
}

export interface ReconcileOutput {
  report: ImportReport;
  dashboard: Dashboard;
  parsedCount: number;
  /** perfil da planilha de destino (exibido no relatorio). */
  profile: WorkbookProfile;
  /** quantos lancamentos sairam com categoria preenchida. */
  categorizedCount: number;
  /** quem decidiu a categoria de cada lancamento (painel do relatorio). */
  auditoriaCategoria: DecisaoAuditada[];
  /** contagem por decisor + custo do agente de identidade. */
  resumoCategoria: ResumoCategorizacao | null;
  /**
   * As regras com os aliases que o agente de identidade confirmou nesta
   * execucao. A UI grava isto na carteira — e o que faz a proxima conciliacao
   * do mesmo cliente nao gastar a chamada de novo.
   */
  regras: UserRule[];
  /** avisos do estagio de categorizacao (lote de identidade que falhou, etc.). */
  avisosCategoria: string[];
  /** como o extrato foi lido: layout conhecido (sem IA) ou extracao empirica. */
  strategy: StrategyInfo;
  /**
   * Serializa o .xlsx final. Fica SOB DEMANDA de proposito: compactar o ZIP e a
   * parte demorada, e e ela que alimenta a barra de progresso do download. O
   * resultado e memorizado — clicar duas vezes nao recompacta.
   */
  serialize: (onProgress?: (pct: number) => void) => Promise<Uint8Array>;
  /** o que aconteceu com o historico (CMP-04); nulo sem historico na execucao. */
  historico: HistoryOutcome | null;
  /**
   * "Tentar de novo" do ERR-07: chama SO a gravacao do historico, com o mesmo
   * plano e a mesma decisao. A planilha nao e gerada de novo. Nulo quando nao
   * ha o que tentar.
   */
  retryHistorico: (() => Promise<HistoryOutcome>) | null;
}

/**
 * Resultado da conciliacao. Alem do relatorio, o historico pode PARAR a
 * execucao antes da planilha: "Cancelar" no diálogo (FA-03) ou o mesmo
 * arquivo ja importado (FA-04). Nos dois casos nada e gravado.
 */
export type ReconcileResult =
  | ({ kind: "concluido" } & ReconcileOutput)
  | { kind: "cancelado" }
  | { kind: "mesmo-arquivo"; aviso: string; importadoEmData: string };

/* ── historico de extratos (UC-02) ───────────────────────────────────── */

/** Como o app conversa com o usuario e com o historico durante a conciliacao. */
export interface HistoryHooks {
  /** abre o historico (SQLite no Tauri, memoria no navegador); falha: ERR-09. */
  open: () => Promise<StatementHistoryRepository>;
  /** FA-02: chaves que ja existem; o usuario substitui ou cancela (CMP-02). */
  decidirReimportacao: (conflitos: HistoryConflict[]) => Promise<HistoryDecision>;
  /**
   * FA-11: contas sem banco ou numero (ERR-08). Devolve banco e conta por
   * `accountId`, ou `null` se o usuario desistiu (nada e gravado).
   */
  informarContas: (
    pendencias: MissingAccount[],
    mensagem: string,
  ) => Promise<Record<string, AccountOverride> | null>;
  /** ISO 8601 com fuso; padrao: agora, no fuso local. */
  agora?: () => string;
}

/** O que o selo do relatorio mostra (CMP-04). */
export type HistoryOutcome =
  | {
      kind: "registrado" | "substituido";
      /** total do mes de cada competencia tocada (RN-05). */
      totais: MonthTotal[];
    }
  | {
      kind: "erro";
      code: HistoricoMensagemCodigo;
      /** a mensagem do contrato (05-erros.md). */
      message: string;
      /** so ERR-07 (CMP-04). */
      podeTentarDeNovo: boolean;
    }
  | { kind: "nada-a-gravar" };

/** Passos 2 a 4 de UC-02: o que fazer antes de gravar a planilha. */
export type HistoryPreparation =
  | { kind: "seguir"; plan: HistoryPlan; decisao?: HistoryDecision }
  /** erro de validacao (FE-06 a FE-09): a planilha segue; o historico nao muda. */
  | { kind: "seguir-com-erro"; outcome: HistoryOutcome }
  | { kind: "cancelado" }
  | { kind: "mesmo-arquivo"; aviso: string; importadoEmData: string };

function erroOutcome(e: unknown): HistoryOutcome {
  const code = codigoDoHistorico(e);
  return {
    kind: "erro",
    code,
    message: HISTORICO_MENSAGENS[code],
    podeTentarDeNovo: podeTentarDeNovo(code),
  };
}

/**
 * UC-02 passos 2 a 4, antes da planilha: hash, registros, consulta e decisao.
 *
 * - ERR-10 a ERR-13, ERR-24, ERR-25: segue sem historico (FE-06 a FE-09).
 * - ERR-08: pede banco e conta e monta de novo (FA-11); desistir = cancelado.
 * - mesmo hash: para com o aviso (FA-04), sem abrir o diálogo.
 * - chave existente: pergunta (FA-02); "cancelar" para (FA-03).
 * - ERR-09 ao abrir ou consultar: SOBE (FE-05) — nada e gravado.
 */
export async function prepareHistory(
  hooks: HistoryHooks,
  arquivo: { bytes: Uint8Array; fileName: string; transactions: Transaction[]; strategy?: string | null },
): Promise<HistoryPreparation> {
  let hash: string;
  try {
    hash = await fileHash(arquivo.bytes);
  } catch (e) {
    return { kind: "seguir-com-erro", outcome: erroOutcome(e) };
  }

  const importedAt = (hooks.agora ?? agoraIsoComFuso)();
  let overrides: Record<string, AccountOverride> | undefined;
  let built: BuiltRecords;
  for (;;) {
    try {
      built = buildStatementRecords({
        transactions: arquivo.transactions,
        fileName: arquivo.fileName,
        fileHash: hash,
        strategy: arquivo.strategy ?? null,
        importedAt,
        accountOverrides: overrides,
      });
    } catch (e) {
      // ERR-08 (conta fora do formato lida do extrato ou digitada): pede banco e conta (FA-11)
      if (isHistoricoError(e, "EXTRATO_SEM_CONTA")) {
        const pendencias = pendenciasDasContasInformadas(arquivo.transactions, overrides);
        if (pendencias.length === 0) return { kind: "seguir-com-erro", outcome: erroOutcome(e) };
        const novos = await hooks.informarContas(pendencias, HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA);
        if (!novos) return { kind: "cancelado" };
        overrides = { ...overrides, ...novos };
        continue;
      }
      return { kind: "seguir-com-erro", outcome: erroOutcome(e) };
    }
    if (built.pendencias.length === 0) break;
    const novos = await hooks.informarContas(built.pendencias, HISTORICO_MENSAGENS.EXTRATO_SEM_CONTA);
    if (!novos) return { kind: "cancelado" };
    overrides = { ...overrides, ...novos };
  }

  const repo = await hooks.open();
  const plan = await planStatementHistory(repo, hash, built);
  if (plan.kind === "mesmo-arquivo") {
    return { kind: "mesmo-arquivo", aviso: plan.aviso, importadoEmData: plan.importadoEmData };
  }
  if (plan.conflitos.length > 0) {
    const decisao = await hooks.decidirReimportacao(plan.conflitos);
    if (decisao === "cancelar") return { kind: "cancelado" };
    return { kind: "seguir", plan, decisao };
  }
  return { kind: "seguir", plan };
}

/** A conta lida do extrato passa em ENT-02 (banco kebab-case de ate 40, conta de ate 30 algarismos)? */
function contaLidaValida(accountId: string): boolean {
  const k = accountKeyOf(accountId);
  return !!k && k.banco.length <= 40 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(k.banco) && k.conta.length <= 30;
}

/** As contas que o usuario informou, para perguntar de novo quando vieram invalidas. */
function pendenciasDasContasInformadas(
  transactions: Transaction[],
  overrides: Record<string, AccountOverride> | undefined,
): MissingAccount[] {
  const porConta = new Map<string, MissingAccount>();
  for (const tx of transactions) {
    // informada pelo usuario e invalida, ou lida do extrato e fora do formato (ERR-08)
    if (!(overrides && tx.account.id in overrides) && contaLidaValida(tx.account.id)) continue;
    const p = porConta.get(tx.account.id) ?? {
      code: "EXTRATO_SEM_CONTA" as const,
      accountId: tx.account.id,
      accountLabel: tx.account.label,
      competencias: [],
      ...(overrides?.[tx.account.id]
        ? { digitado: { banco: overrides[tx.account.id].banco, conta: overrides[tx.account.id].conta } }
        : {}),
    };
    const comp = `${tx.date.year}-${String(tx.date.month).padStart(2, "0")}`;
    if (!p.competencias.includes(comp)) p.competencias.push(comp);
    porConta.set(tx.account.id, p);
  }
  return [...porConta.values()];
}

/**
 * UC-02 passo 5 (depois da planilha): grava o plano e soma o total do mes de
 * cada competencia tocada. Nunca lanca: o erro vira o estado `erro` do selo.
 * Sem a decisao do diálogo, o caso de uso recusa a gravacao (ERR-14).
 */
export async function commitHistory(
  open: () => Promise<StatementHistoryRepository>,
  plan: HistoryPlan,
  decisao?: HistoryDecision,
): Promise<HistoryOutcome> {
  let repo: StatementHistoryRepository;
  try {
    repo = await open();
    const r = await commitStatementHistory(repo, plan, decisao);
    if (r.kind === "nada-a-gravar") return { kind: "nada-a-gravar" };
    if (r.kind !== "gravado") {
      // "cancelado" e "mesmo-arquivo" param antes da planilha (prepareHistory)
      throw new HistoricoError("REGISTRO_DUPLICADO", `gravacao do historico inesperada: ${r.kind}`);
    }
    const competencias = [...new Set([...r.inseridos, ...r.substituidos].map((k) => k.competencia))].sort();
    const totais: MonthTotal[] = [];
    for (const c of competencias) {
      try {
        totais.push(monthTotal(c, await repo.listByCompetence(c)));
      } catch {
        // gravado; so o total do mes nao veio — o historico mostra depois
      }
    }
    return { kind: r.substituidos.length > 0 ? "substituido" : "registrado", totais };
  } catch (e) {
    return erroOutcome(e);
  }
}

export async function reconcile(input: ReconcileInput): Promise<ReconcileResult> {
  const clock = new SystemClock();
  const emit = input.onProgress ?? (() => {});
  const client = new TauriAiClient();
  const resolveConfig = () => input.aiConfig;

  emit(0.02, "Lendo o arquivo…");

  // ── Estagio -1: perfil da planilha de destino ─────────────────────────────
  emit(0.04, "Analisando a estrutura da planilha de destino…");
  const generatedHere = input.xlsxBytes == null;
  const jaAnalisado = !generatedHere && input.profilePronto != null;
  const profile = generatedHere
    ? defaultProfile(DEFAULT_CATEGORIES.map((c) => c.name))
    : (input.profilePronto ?? (await profileWorkbook(input.xlsxBytes, { client, resolveConfig })));

  // ── Estagios -1b e -1c: regras das colunas por listagem e colunas calculadas
  // O perfil ja trouxe os FATOS (quais opcoes o dropdown aceita, quais colunas
  // tem formula). Estes dois estagios respondem o que o arquivo nao responde:
  // quando cada opcao se aplica, e o que fazer com a coluna cuja formula so
  // aparece em parte das linhas.
  // A pre-analise ja rodou -1b/-1c ao abrir a planilha; repetir aqui gastaria
  // as mesmas chamadas de novo para chegar no mesmo perfil.
  if (!generatedHere && !jaAnalisado) {
    emit(0.06, "Lendo as listas e as fórmulas da planilha…");
    await refineColumnRules(profile, { client, resolveConfig });
  }

  const layout = layoutFromProfile(profile);
  const destination = describeProfileForPrompt(profile);

  // ── Estagios 0..3: extracao ───────────────────────────────────────────────
  // O texto do PDF e extraido UMA vez e reaproveitado: o roteador precisa dele
  // para reconhecer o layout, e o pipeline de IA para paginar a extracao.
  const pdfText = new MemoPageTextExtractor(new PdfjsTextExtractor());
  const ai = new AiStatementParser({
    client,
    resolveConfig,
    pdfText,
    debug: input.debug,
    destination,
    onProgress: ({ phase, done, total, label, partitions }) => {
      let value: number;
      if (phase === "recognize") value = 0.08;
      else if (phase === "partition") value = 0.12;
      else if (phase === "done") value = 0.68;
      else value = 0.12 + 0.56 * (total > 0 ? done / total : 1);
      emit(value, label, partitions);
    },
  });
  // As DUAS vias de leitura, e uma arbitragem entre elas (§3.8): o parser
  // deterministico le e prova; a IA le em paralelo e serve de testemunha. A
  // prova vence sempre — a testemunha existe para CONFERIR, e a discordancia
  // dela vai para o relatorio em vez de mudar o resultado em silencio.
  let strategy: StrategyInfo = { kind: "ai", parserId: "ai", label: "Leitura por IA" };
  const parser = new HybridStatementParser({
    ai,
    pdfText,
    validacaoIa: { ativa: input.validarComIa !== false },
    onStrategy: (info) => {
      strategy = info;
      if (info.kind === "deterministic") {
        emit(0.68, `${info.label} — leitura ${info.nivel ?? "provada"}`);
      }
    },
  });
  const raw: RawStatement = { fileName: input.fileName, bytes: input.fileBytes };
  const allTx = (await parser.read(raw)).transactions;

  // ── Historico, passos 2 a 4 de UC-02: ANTES da planilha ───────────────────
  // A decisao do usuario (substituir ou cancelar) vem antes de qualquer
  // escrita: "Cancelar" nao pode deixar planilha gerada (FA-03), e o mesmo
  // arquivo nao gera nada (FA-04). Roda antes da categorizacao para nao gastar
  // chamada de IA numa execucao que vai parar.
  let historyPrep: HistoryPreparation | null = null;
  if (input.historico) {
    emit(0.69, "Consultando o histórico…");
    historyPrep = await prepareHistory(input.historico, {
      bytes: input.fileBytes,
      fileName: input.fileName,
      transactions: allTx,
      strategy: (strategy as StrategyInfo).parserId,
    });
    if (historyPrep.kind === "cancelado") return { kind: "cancelado" };
    if (historyPrep.kind === "mesmo-arquivo") {
      return { kind: "mesmo-arquivo", aviso: historyPrep.aviso, importadoEmData: historyPrep.importadoEmData };
    }
  }

  // ── Estagio 4: categorizacao (prompt proprio, nunca derruba a conciliacao) ─
  //    4a regras do usuario → 4b agente de identidade → 4c regras da casa → 4d IA
  let categorizedCount = 0;
  let auditoriaCategoria: DecisaoAuditada[] = [];
  let resumoCategoria: ResumoCategorizacao | null = null;
  let avisosCategoria: string[] = [];
  let regras = input.regras ?? [];
  if (profile.categories.length > 0 && allTx.length > 0) {
    emit(0.7, "Classificando os lançamentos…");
    // O agente de identidade so existe quando ha regra por NOME para conferir.
    // Sem isso ele nao teria pergunta nenhuma a fazer — e um estagio que nao
    // custa nada quando nao ha o que perguntar e melhor que um estagio opcional
    // que alguem esquece de ligar.
    const temRegraDeNome = regras.some((r) => r.ativo && r.quando.nome);
    const categorizer = new AiCategorizer({
      client,
      resolveConfig,
      destination,
      // regra da coluna de categoria (estagio -1b): opcoes na grafia da
      // planilha + quando cada uma se aplica, segundo o uso ja gravado
      rule: ruleForColumn(profile.listColumns, layout.columns.category),
      regras,
      identity: temRegraDeNome ? new IdentityAgent({ client, resolveConfig }) : null,
      onProgress: (done, total) =>
        emit(0.7 + 0.18 * (total > 0 ? done / total : 1), "Classificando os lançamentos…"),
    });
    const resultado = await categorizer.classificar(allTx, profile.categories);
    resultado.categorias.forEach((c, i) => {
      if (c) {
        allTx[i].category = c;
        categorizedCount++;
      }
    });
    auditoriaCategoria = resultado.auditoria;
    resumoCategoria = resultado.resumo;
    avisosCategoria = resultado.avisos;
    regras = resultado.regras;
  }

  emit(0.9, "Conciliando e gravando…");
  const dashboard = buildDashboard(allTx);

  // Planilha NOVA (gerada por nos) x planilha VIVA do usuario. So na nossa
  // podemos podar as formulas das linhas sem dados (ver finalize abaixo); no
  // template do usuario o contrato T-PRES/T-NOFORMULA proibe qualquer toque.
  const xlsxBytes = input.xlsxBytes ?? (await createWorkbook());
  const writer = await XlsxSurgicalWriter.load(xlsxBytes);
  const backup = new InMemoryBackup(clock, () => xlsxBytes);
  const ledger = new MemoryLedger();

  const sheets = input.googleSheetId ? new GoogleSheetsTarget(input.googleSheetId) : undefined;

  const report = await importStatement(raw, {
    parser: { id: "ai", canParse: () => true, parse: async () => allTx },
    local: writer,
    sheets,
    ledger,
    backup,
    clock,
    layout,
    localFileId: input.fileName.replace(/\.[^.]+$/, ".xlsx"),
  });

  // Fórmulas SÓ nas linhas que têm dados: a planilha nova nasce com E/H
  // pré-preenchidas em todo o range; depois de gravar, limpamos as que
  // sobraram vazias (senão o saldo se arrasta por centenas de linhas em branco).
  if (generatedHere) await writer.finalizeGeneratedTemplate(layout);

  // ── Estagio 6: larguras condizentes com o conteudo ────────────────────────
  // SEMPRE em modo "so alarga": na planilha do usuario isso preserva a largura
  // que ele escolheu, e na nossa preserva os pisos com que ela ja nasce — em
  // nenhum dos dois casos uma coluna encolhe por causa de um conteudo curto.
  emit(0.96, "Ajustando o layout da planilha…");
  await writer.autofitAllSheets(layout, { onlyExpand: true });

  // ── Historico, passo 5 de UC-02: DEPOIS da planilha ───────────────────────
  let historico: HistoryOutcome | null = null;
  let retryHistorico: (() => Promise<HistoryOutcome>) | null = null;
  if (input.historico && historyPrep) {
    if (historyPrep.kind === "seguir") {
      emit(0.98, "Gravando histórico…");
      const { plan, decisao } = historyPrep;
      const open = input.historico.open;
      const gravar = () => commitHistory(open, plan, decisao);
      historico = await gravar();
      retryHistorico = gravar;
    } else if (historyPrep.kind === "seguir-com-erro") {
      historico = historyPrep.outcome;
    }
  }

  emit(1, "Pronto");

  let cached: Uint8Array | null = null;
  const serialize = async (onProgress?: (pct: number) => void): Promise<Uint8Array> => {
    if (cached) {
      onProgress?.(1);
      return cached;
    }
    cached = await writer.toBytes(onProgress);
    return cached;
  };

  return {
    kind: "concluido",
    report,
    dashboard,
    parsedCount: allTx.length,
    profile,
    categorizedCount,
    auditoriaCategoria,
    resumoCategoria,
    regras,
    avisosCategoria,
    strategy,
    serialize,
    historico,
    retryHistorico,
  };
}

export async function createNewWorkbook(onProgress?: (pct: number) => void): Promise<Uint8Array> {
  return createWorkbook(undefined, onProgress);
}

export function formatCents(cents: number): string {
  return Money.fromCents(cents).format();
}
