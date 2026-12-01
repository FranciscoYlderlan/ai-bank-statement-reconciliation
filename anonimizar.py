#!/usr/bin/env python3
"""
anonimizar.py — substitui dados reais (pessoas, empresas, CNPJ, conta, CPF)
por equivalentes fictícios nos fixtures e exemplos do conciliador-extratos.

Determinístico: o mesmo nome real vira SEMPRE o mesmo nome fictício, em todos
os arquivos — então os testes que cruzam fixtures continuam coerentes.
Preserva: prefixos/sufixos ("Pix - X", "Maquininha - X", "X - Pix"), estilo de
caixa (MAIÚSCULA / Título / minúscula) e número aproximado de caracteres.

    python3 anonimizar.py            # dry-run, só relata
    python3 anonimizar.py --apply    # grava

Modo PDF (texto por página do pdf.js, saída de scripts/extrair-paginas-pdf.mjs):

    python3 anonimizar.py --pdf <bruto.json> <fixture.json>          # dry-run
    python3 anonimizar.py --pdf <bruto.json> <fixture.json> --apply  # grava

Busca dos valores reais (relata só contagens, nunca os valores):

    python3 anonimizar.py --buscar-reais <arquivo> [<arquivo> ...]

A IDENTIDADE REAL do titular (CNPJ, razão social, conta, nomes) NÃO mora neste
código: vem de um JSON local fora do git. Caminho: variável de ambiente
ANONIMIZAR_IDENTIDADE ou, sem ela, `.anonimizar-identidade.json` na raiz do
repositório (ignorado pelo .gitignore). Chaves:

    substituicoes   {"valor real": "valor fictício", ...}
    termos_cliente  [regex que acha o nome do cliente; nunca vira rótulo blindado]
    nomes           [nomes reais que o modo PDF SEMPRE troca, token a token]
    buscar          [outros valores reais só para a busca: CPF, agência, conta]
    manter          [palavras extras de layout que o modo PDF não troca]
    xlsx            [planilhas do modo antigo]
    renomear        [[caminho antigo, caminho novo], ...]
"""

import hashlib
import json
import os
import re
import shutil
import sys
import unicodedata
import zipfile
from pathlib import Path

APPLY = "--apply" in sys.argv
ROOT = Path(__file__).resolve().parent

# ---------------------------------------------------------------- identidade
IDENTITY_PATH = Path(os.environ.get("ANONIMIZAR_IDENTIDADE")
                     or (ROOT / ".anonimizar-identidade.json"))


def _load_identity() -> dict:
    """Lê a identidade real do arquivo local. Sem ele, não há como anonimizar."""
    if not IDENTITY_PATH.is_file():
        sys.exit(f"identidade não encontrada: {IDENTITY_PATH}\n"
                 "crie o JSON local (fora do git) ou aponte ANONIMIZAR_IDENTIDADE.")
    data = json.loads(IDENTITY_PATH.read_text(encoding="utf8"))
    data.setdefault("substituicoes", {})
    for k in ("termos_cliente", "nomes", "buscar", "manter", "xlsx", "renomear"):
        data.setdefault(k, [])
    return data


IDENT: dict = {}
# real -> fictício; o mais longo primeiro, para "X LTDA" vencer "X"
IDENTITY: dict[str, str] = {}
CLIENT_RE: list = []


def _init_identity():
    global IDENT, IDENTITY, CLIENT_RE
    IDENT = _load_identity()
    pares = sorted(IDENT["substituicoes"].items(), key=lambda kv: -len(kv[0]))
    IDENTITY = dict(pares)
    CLIENT_RE = [re.compile(t) for t in IDENT["termos_cliente"]]


def _is_client(s: str) -> bool:
    return any(r.search(s) for r in CLIENT_RE)


# CPFs soltos que aparecem colados a nomes
CPF_RE = re.compile(r"\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b|\b\d{11}\b")
CNPJ_FRAG_RE = re.compile(r"\b\d{2}\.\d{3}\.\d{3}\b")

# ------------------------------------------------------- pools de fictícios
FIRST = """Ana Beatriz Carlos Daniel Eduarda Felipe Gabriela Heitor Isabela João
Karina Lucas Mariana Nicolas Olivia Paulo Queila Rafael Sofia Thiago Ursula
Vinicius Yasmin Zeca Amanda Bruno Camila Diego Elisa Fabio Giovana Hugo Ines
Julio Larissa Marcelo Natalia Otavio Priscila Renato Silvia Tomas Valeria
Wagner Alice Bernardo Clara Davi Emanuel Flavia Gustavo Helena Igor Juliana
Kevin Leticia Matheus Nadia Oscar Patricia Rodrigo Simone Tatiana Ulisses
Vitor Wanda Alexandre Bianca Cesar Denise Everton Fernanda""".split()

LAST = """Almeida Barbosa Cardoso Dias Esteves Fernandes Gomes Henriques Ibrahim
Jardim Klein Lacerda Macedo Nogueira Oliveira Pacheco Quadros Ramos Siqueira
Tavares Uchoa Vasconcelos Xavier Zanetti Andrade Bastos Caldeira Duarte
Fontes Guimaraes Horta Junqueira Lemos Moraes Neves Prado Queiroz Rocha
Salgado Teixeira Valente Amaral Braga Coutinho Dantas Freire Galvao""".split()

COMPANY_A = """AURORA BOREAL CEDRO DELTA ESTRELA FAROL GIRASSOL HORIZONTE
IPE JATOBA LUMIAR MERIDIANO NORTE ORION PRIMAVERA QUARTZO RIACHO SERRA
TRAMONTANA UMBU VERTENTE""".split()
COMPANY_B = """COMERCIO SERVICOS DISTRIBUIDORA SUPRIMENTOS LOGISTICA ALIMENTOS
TRANSPORTES MATERIAIS SOLUCOES PARTICIPACOES""".split()
COMPANY_C = ["LTDA", "ME", "EIRELI", "S/A", "LTDA"]

# ------------------------------------------- rótulos que NÃO são identidade
KEEP_EXACT = {
    "Desconhecido", "Stone Principal", "DESPESA", "Tarifa", "Tarifa bancária",
    "Antecipação de Crédito", "RECEBIBMENTO ANTECIPAÇÃO VENDAS",
    "compra insumos feira", "Transferêncisa saldo conta PF ", "BANCO 1: ",
    "taxa são joão vila embratel", "MERCADO PAGO", "BANCO DO BRASIL:",
}
KEEP_RE = [
    re.compile(r"^\d{2}/\d{2}/\d{4}$"),                 # datas
    re.compile(r"^Cartão Débito - "),                   # bandeiras
    re.compile(r"^Recebimento vendas "),
    re.compile(r"^(Maquininha|Pix)$"),
]

PREFIXES = ["Pix - ", "Maquininha - ", "PIX - ", "MAQUININHA - "]
SUFFIXES = [" - Pix", " - PIX"]

_cache: dict[str, str] = {}


def _load_keep():
    """
    Blinda tudo que é ESTRUTURA da planilha, não identidade: categorias,
    cabeçalhos, rótulos de seção, opções de dropdown. Trocar qualquer um deles
    quebraria as regras da casa, o casamento de listagem e os testes.

    Duas fontes, ambas do próprio projeto:
      1. as 143 primeiras sharedStrings do template (bloco de rótulos, que vem
         antes da primeira contraparte) — menos as que citam o cliente;
      2. toda string literal de category.ts / listColumns.ts / houseRules.ts.
    """
    tpls = [ROOT / old for old, _ in IDENT["renomear"] if old.endswith(".xlsx")]
    tpls.append(ROOT / "tests/fixtures/template_bomprato.xlsx")
    tpl = next((t for t in tpls if t.exists()), None)
    if tpl is not None:
        try:
            z = zipfile.ZipFile(tpl)
            s = z.read("xl/sharedStrings.xml").decode("utf8")
            for v in re.findall(r"<t[^>]*>([^<]*)</t>", s)[:143]:
                if v and not _is_client(v):
                    KEEP_EXACT.add(v)
                    KEEP_EXACT.add(v.strip())
        except (KeyError, OSError):
            pass

    for rel in ("src/domain/category.ts", "src/domain/listColumns.ts",
                "src/domain/houseRules.ts", "src/domain/layout.ts"):
        fp = ROOT / rel
        if not fp.exists():
            continue
        try:
            src = fp.read_text(encoding="utf8")
        except (UnicodeDecodeError, OSError):
            continue
        for lit in re.findall(r"""["'`]([^"'`\n]{3,60})["'`]""", src):
            if _is_client(lit):
                continue
            KEEP_EXACT.add(lit)
            KEEP_EXACT.add(lit.strip())


def _pick(seed: str, pool: list) -> str:
    h = int(hashlib.sha256(seed.encode("utf8")).hexdigest(), 16)
    return pool[h % len(pool)]


def _looks_like_company(name: str) -> bool:
    return bool(re.search(r"\b(LTDA|ME|EIRELI|S/?A|COM|COMERCIO|DISTRIBUIDORA|"
                          r"INSTITUI|CONSULTORIA|TELECOM|DERIVADOS|AGENCIA|"
                          r"BENEFICENTE|PAGAMENTO)\b", name.upper()))


def _match_case(original: str, novo: str) -> str:
    letters = [c for c in original if c.isalpha()]
    if letters and all(c.isupper() for c in letters):
        return novo.upper()
    if letters and all(c.islower() for c in letters):
        return novo.lower()
    return novo


def _seed_key(core: str) -> str:
    """
    Semente NORMALIZADA: caixa e acento não podem gerar fictícios diferentes.
    "Fulano de tal" e "FULANO DE TAL" são o mesmo nome real
    e precisam virar o mesmo nome fictício — os testes comparam uma forma com a
    outra (nomeKey("Maquininha - X") === X.toUpperCase()).
    """
    s = unicodedata.normalize("NFKD", core)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", s).strip().casefold()


def fake_name(real: str) -> str:
    """Nome fictício estável para um nome real, com caixa e tamanho parecidos."""
    if real in _cache:
        return _cache[real]

    core = CPF_RE.sub("", real)
    core = CNPJ_FRAG_RE.sub("", core).strip(" .-")
    seed = _seed_key(core)

    if _looks_like_company(core):
        novo = f"{_pick(seed + 'a', COMPANY_A)} {_pick(seed + 'b', COMPANY_B)} {_pick(seed + 'c', COMPANY_C)}"
    else:
        # mantém a quantidade de palavras (2 a 4), para largura de coluna parecida
        n = max(2, min(4, len(core.split())))
        parts = [_pick(seed + "f", FIRST)]
        for k in range(n - 1):
            parts.append(_pick(f"{seed}l{k}", LAST))
        novo = " ".join(parts)

    novo = _match_case(real, novo)
    _cache[real] = novo
    return novo


def anonymize_text(s: str) -> str:
    """Aplica identidade + nomes a uma string livre."""
    out = s
    for real, novo in IDENTITY.items():
        out = out.replace(real, novo)
    return out


def anonymize_label(s: str) -> str:
    """Anonimiza um rótulo de planilha (contraparte), preservando estrutura."""
    if s in KEEP_EXACT or any(r.search(s) for r in KEEP_RE):
        return anonymize_text(s)

    base = anonymize_text(s)
    if base != s:                      # era identidade do cliente
        return base

    prefix = suffix = ""
    core = s
    for p in PREFIXES:
        if core.startswith(p):
            prefix, core = p, core[len(p):]
            break
    for x in SUFFIXES:
        if core.endswith(x):
            core, suffix = core[: -len(x)], x
            break

    # precisa parecer nome: >= 2 tokens alfabéticos
    tokens = [t for t in re.split(r"[\s.]+", core) if t and any(c.isalpha() for c in t)]
    if len(tokens) < 2:
        return s
    if not re.search(r"[A-Za-zÀ-ÿ]", core):
        return s

    return f"{prefix}{fake_name(core)}{suffix}"


# ----------------------------------------------------------------- arquivos
def do_xlsx(path: Path, report: list):
    z = zipfile.ZipFile(path)
    items = {n: z.read(n) for n in z.namelist()}
    z.close()
    changed = 0

    for name, data in list(items.items()):
        if not (name.endswith(".xml") and ("sharedStrings" in name or "worksheets/" in name)):
            continue
        try:
            xml = data.decode("utf8")
        except UnicodeDecodeError:
            continue

        def repl(m):
            nonlocal changed
            novo = anonymize_label(m.group(2))
            if novo != m.group(2):
                changed += 1
            return f"{m.group(1)}{novo}</t>"

        new_xml = re.sub(r"(<t[^>]*>)([^<]*)</t>", repl, xml)
        if new_xml != xml:
            items[name] = new_xml.encode("utf8")

    report.append((str(path), changed))
    if APPLY and changed:
        shutil.copy2(path, str(path) + ".bak")
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as out:
            for n, d in items.items():
                out.writestr(n, d)


def do_json(path: Path, report: list, identity_only: bool = False):
    """
    identity_only=True para fixtures que são TEXTO BRUTO DE PDF (linhas e
    palavras extraídas). Ali cada string é uma linha de extrato — "17/07/2026
    Vendas - Disponivel DEBITO MASTERCARD R$ 49,28" — e tratá-la como nome
    destrói o layout que o parser determinístico lê. Nesses arquivos trocamos
    só CNPJ, conta e razão social.
    """
    raw = path.read_text(encoding="utf8")
    data = json.loads(raw)
    changed = [0]

    def walk(o):
        if isinstance(o, str):
            if identity_only:
                novo = anonymize_text(o)
            else:
                novo = anonymize_label(o) if len(o) > 3 else anonymize_text(o)
            if novo != o:
                changed[0] += 1
            return novo
        if isinstance(o, list):
            return [walk(x) for x in o]
        if isinstance(o, dict):
            return {k: walk(v) for k, v in o.items()}
        return o

    new = walk(data)
    report.append((str(path), changed[0]))
    if APPLY and changed[0]:
        shutil.copy2(path, str(path) + ".bak")
        path.write_text(json.dumps(new, ensure_ascii=False, indent=None), encoding="utf8")


def do_plain(path: Path, report: list):
    raw = path.read_text(encoding="utf8")
    new = anonymize_text(raw)
    n = sum(1 for real in IDENTITY if real in raw)
    report.append((str(path), n))
    if APPLY and new != raw:
        shutil.copy2(path, str(path) + ".bak")
        path.write_text(new, encoding="utf8")


# Texto bruto extraído de PDF: cada string é uma LINHA de extrato, não um nome.
# Aqui só trocamos identidade — ver do_json.
# (stone_transactions.json fica de fora: já vinha anonimizado com NOME<n>.)
TARGETS_JSON = [
    "tests/fixtures/pagbank_pages.json",
    "tests/fixtures/pagseguro_lines.json",
    "tests/fixtures/stone_full_words.json",
    "tests/fixtures/stone_words_p0_p1.json",
]

def do_renames(report: list):
    for old, new in IDENT["renomear"]:
        src, dst = ROOT / old, ROOT / new
        if src.exists():
            report.append((f"{old}  ->  {new}", 1))
            if APPLY:
                shutil.move(str(src), str(dst))


def main_legado():
    _load_keep()
    print(f"rótulos blindados (categorias, cabeçalhos, opções de lista): {len(KEEP_EXACT)}\n")
    report = []
    for p in IDENT["xlsx"]:
        fp = ROOT / p
        if fp.exists():
            do_xlsx(fp, report)
    for p in TARGETS_JSON:
        fp = ROOT / p
        if fp.exists():
            do_json(fp, report, identity_only=True)

    # qualquer arquivo versionado que cite CNPJ/conta/nome do cliente.
    # Varredura explícita: rglob a partir da raiz entraria em node_modules e
    # src-tauri/target, que têm centenas de milhares de arquivos.
    scan_dirs = ["src", "src-tauri/src", "src-tauri/capabilities", "tests", "docs"]
    candidates = [p for p in ROOT.iterdir() if p.is_file()]
    for d in scan_dirs:
        base = ROOT / d
        if base.is_dir():
            candidates += [p for p in base.rglob("*") if p.is_file()]
    for extra in ("src-tauri/tauri.conf.json", "src-tauri/Cargo.toml"):
        fp = ROOT / extra
        if fp.is_file():
            candidates.append(fp)

    for fp in candidates:
        rel = fp.relative_to(ROOT).as_posix()
        if fp.suffix not in (".ts", ".tsx", ".rs", ".md", ".json", ".html", ".toml"):
            continue
        if rel in TARGETS_JSON:
            continue
        if fp.resolve() == IDENTITY_PATH.resolve():   # a própria identidade real
            continue
        try:
            raw = fp.read_text(encoding="utf8")
        except (UnicodeDecodeError, OSError):
            continue
        if any(real in raw for real in IDENTITY):
            do_plain(fp, report)

    do_renames(report)

    print(f"{'ARQUIVO':<52} SUBSTITUICOES")
    print("-" * 70)
    total = 0
    for path, n in report:
        if not n:
            continue
        try:
            label = Path(path).relative_to(ROOT).as_posix()
        except ValueError:
            label = path            # linha de rename, não é caminho absoluto
        print(f"{label:<52} {n}")
        total += n
    print("-" * 70)
    print(f"{'TOTAL':<52} {total}")
    print(f"\nnomes fictícios distintos gerados: {len(set(_cache.values()))}"
          f" (para {len(_cache)} nomes reais)")
    colisoes = len(_cache) - len(set(_cache.values()))
    if colisoes:
        print(f"AVISO: {colisoes} colisões (nomes reais diferentes -> mesmo fictício)")
    print("\nDRY-RUN — nada foi gravado. Use --apply." if not APPLY
          else "\nGRAVADO. Originais preservados com sufixo .bak")


# ======================================================= modo PDF (T1)
# Entrada: array JSON de strings, uma por página, linhas com "\n" (saída de
# scripts/extrair-paginas-pdf.mjs). Cada linha é anonimizada SOZINHA, token a
# token: o número de linhas por página e o número de tokens por linha não mudam,
# e datas, valores, saldos e rótulos de layout ficam como estão.

# Rótulos de layout, termos bancários e nomes de instituição: NÃO são identidade.
# Comparação sem acento e sem caixa. Extras por arquivo local: chave "manter".
PDF_KEEP_WORDS = set("""
a o as os e de da do das dos du di em no na nos nas ao aos por para pra com sem
ou que se sob sobre entre ate apos via pelo pela pelos pelas um uma
extrato extratos conta contas digital corrente poupanca pagamento pagamentos
instituicao instituicoes saldo saldos dia dias data datas descricao descricoes
valor valores entrada entradas saida saidas lancamento lancamentos periodo
total totais disponivel disponiveis anterior final inicial atual tipo tipos
movimentacao movimentacoes contraparte dados agencia banco bancos bancario
bancaria transferencia transferencias recebida recebido recebidas recebidos
enviada enviado enviadas enviados pix ted doc tev boleto boletos tarifa tarifas
venda vendas debito debitos credito creditos cartao cartoes maquininha
antecipacao antecipacoes rendimento rendimentos aplicacao aplicacoes resgate
resgates estorno estornos compra compras pagto pag pgto rec transf trans
recebimento recebimentos cobranca juros iof taxa taxas mensalidade cpf cnpj
cliente clientes nome razao social pagina paginas gerado gerada emitido emitida
emissao horario hora ouvidoria sac atendimento central capitais regioes demais
localidades deficientes auditivos fala informacoes informacao duvidas
reclamacoes cancelamentos suporte canal canais telefone site www com br
loja lojas pedido pedidos repasse repasses ajuste ajustes ajustado outros outras
servico servicos operacao operacoes liquido bruto liquidacao prevista previsto
bloqueado bloqueio desbloqueio limite cheque especial investimento investimentos
automatico automatica programado programada agendado agendada agendamento
devolucao devolvido devolvida reembolso pendente efetivado efetivada
mesma titularidade titular favorecido favorecida destino origem pagador
recebedor beneficiario beneficiaria remetente chave aleatoria telefone email
qr code dinamico estatico identificador autenticacao codigo numero n no nr
mes ano semana hoje ontem janeiro fevereiro marco abril maio junho julho agosto
setembro outubro novembro dezembro jan fev mar abr mai jun jul ago set out nov dez
segunda terca quarta quinta sexta sabado domingo
sa s/a ltda me mei eireli epp cia companhia grupo holding participacoes
ifood stone itau unibanco pagseguro pagbank uol internet nubank nu bradesco
santander caixa economica federal inter mercado pago sicoob sicredi c6 btg
pactual safra original neon picpay cielo rede getnet sumup ton infinitepay
brasil bb mastercard master visa elo hipercard amex american express cabal
diners discover sorocred banescard alelo sodexo ticket vr pluxee ben
empresas empresa pessoa juridica fisica pj pf
""".split())

PDF_CONNECTORS = {"da", "de", "do", "das", "dos", "e", "d", "du", "di", "del"}

# CPF/CNPJ, inclusive mascarados ("***.123.456-**")
PDF_CNPJ_RE = re.compile(r"(?<![\d*])[\d*]{2}\.[\d*]{3}\.[\d*]{3}/[\d*]{4}-[\d*]{2}(?![\d*])|(?<!\d)\d{14}(?!\d)")
PDF_CPF_RE = re.compile(r"(?<![\d*])[\d*]{3}\.[\d*]{3}\.[\d*]{3}-[\d*]{2}(?![\d*])|(?<!\d)\d{11}(?!\d)")
# agência e conta só com rótulo; o valor real do titular também vem do arquivo local.
# Valor seguido de vírgula é dinheiro ("SALDO EM CONTA CORRENTE 377,03"), não conta.
PDF_AGCONTA_RE = re.compile(
    r"(?i)(\b(?:ag[eê]ncia|ag\.?|conta(?:\s+corrente)?|c/c|cc)\s*(?:n[º°o.]*)?\s*[:\-]?\s*)(\d[\d.\-]*\d|\d)(?![\d,])")
# código de autenticação, id E2E de Pix, UUID: alfanumérico longo com dígito
PDF_CODE_RE = re.compile(r"(?<![\w-])(?=[\w-]*\d)[A-Za-z0-9][A-Za-z0-9-]{15,}(?![\w-])")
PDF_AUTH_LINE_RE = re.compile(r"(?i)autentica")
# invariantes da prova: datas e valores, na mesma ordem
PDF_DATE_RE = re.compile(r"(?<![\d./])\d{2}/\d{2}(?:/\d{2,4})?(?![\d/])")
PDF_MONEY_RE = re.compile(r"(?<![\d.,])\d{1,3}(?:\.\d{3})*,\d{2}(?!\d)")

PDF_TOKEN_POOL = FIRST + LAST + COMPANY_A
_tok_cache: dict[str, str] = {}
_digit_cache: dict[str, str] = {}


def _norm(t: str) -> str:
    t = unicodedata.normalize("NFKD", t)
    t = "".join(c for c in t if not unicodedata.combining(c))
    return t.casefold()


def _fake_digits(real: str, salt: str) -> str:
    """Troca cada dígito por outro, estável; mantém pontuação e máscara '*'."""
    key = salt + real
    if key in _digit_cache:
        return _digit_cache[key]
    h = hashlib.sha256(key.encode("utf8")).hexdigest()
    out, i = [], 0
    for c in real:
        if c.isdigit():
            d = str(int(h[i % len(h)], 16) % 10)
            if d == c:                       # nunca o dígito real na mesma posição
                d = str((int(d) + 1) % 10)
            out.append(d)
            i += 1
        else:
            out.append(c)
    novo = "".join(out)
    _digit_cache[key] = novo
    return novo


def _fake_code(real: str) -> str:
    """Código alfanumérico fictício, mesmo tamanho, mesma classe por posição."""
    key = "code:" + real
    if key in _digit_cache:
        return _digit_cache[key]
    h = hashlib.sha256(key.encode("utf8")).digest()
    out = []
    for i, c in enumerate(real):
        b = h[i % len(h)] + i
        if c.isdigit():
            out.append(str(b % 10))
        elif c.isupper():
            out.append(chr(ord("A") + b % 26))
        elif c.islower():
            out.append(chr(ord("a") + b % 26))
        else:
            out.append(c)
    novo = "".join(out)
    _digit_cache[key] = novo
    return novo


_FORCED: set = set()   # tokens de nomes reais: o fictício nunca pode ser um deles
_POOL_LIVRE: list = []


def _pool_livre() -> list:
    """Pool sem token real, nem igual nem contido (ex.: um fictício que contém o real)."""
    if not _POOL_LIVRE:
        _POOL_LIVRE.extend(t for t in PDF_TOKEN_POOL
                           if not any(f == _norm(t) or (len(f) >= 4 and f in _norm(t)) for f in _FORCED))
    return _POOL_LIVRE


def _fake_token(real: str) -> str:
    """Token de nome fictício, estável (mesmo real -> mesmo fictício), com a caixa do real.
    Nunca devolve um token de nome real do arquivo local (senão a busca acusaria vazamento)."""
    key = _norm(real)
    if key not in _tok_cache:
        livres = [t for t in _pool_livre() if _norm(t) != key]
        _tok_cache[key] = _pick("tok:" + key, livres or PDF_TOKEN_POOL)
    novo = _match_case(real, _tok_cache[key])
    if novo == _tok_cache[key] and real[:1].isupper():   # caixa mista: Título
        novo = novo.capitalize()
    return novo


_TOKEN_SPLIT = re.compile(r"(\s+)")
# pedaço de nome colado a uma data curta, como na descrição do Itaú: "NOME27/09"
_NAME_DATE_FRAG = re.compile(r"^([A-Za-zÀ-ÿ]{2,})(\d{2}/\d{2})$")
_WORD_CORE = re.compile(r"^([^\wÀ-ÿ]*)([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’]*)([^\wÀ-ÿ]*)$")


def _pdf_keep_words() -> set:
    extra = {_norm(w) for w in IDENT.get("manter", [])}
    return PDF_KEEP_WORDS | extra


def _pdf_forced_tokens() -> set:
    """Tokens de nomes reais (arquivo local) que SEMPRE trocam, mesmo sozinhos."""
    out = set()
    for nome in IDENT.get("nomes", []):
        for t in re.split(r"[\s.,;/()-]+", nome):
            if len(t) >= 2 and _norm(t) not in PDF_CONNECTORS:
                out.add(_norm(t))
    return out


def anonymize_pdf_line(line: str, keep: set, forced: set) -> str:
    # 1) identidade do titular (texto exato, mais longo primeiro, e variantes de caixa)
    out = line
    for real, novo in IDENTITY.items():
        for r, n in ((real, novo), (real.upper(), novo.upper()), (real.lower(), novo.lower())):
            if r and r in out:
                out = out.replace(r, n)

    # 2) documentos e códigos
    out = PDF_CNPJ_RE.sub(lambda m: _fake_digits(m.group(0), "cnpj"), out)
    out = PDF_CPF_RE.sub(lambda m: _fake_digits(m.group(0), "cpf"), out)
    out = PDF_AGCONTA_RE.sub(lambda m: m.group(1) + _fake_digits(m.group(2), "conta"), out)
    out = PDF_CODE_RE.sub(lambda m: m.group(0) if re.fullmatch(r"\d{1,3}(\.\d{3})*,\d{2}", m.group(0))
                          else _fake_code(m.group(0)), out)
    if PDF_AUTH_LINE_RE.search(out):
        # na linha de autenticação, todo bloco de 4+ dígitos é código
        out = re.sub(r"(?<![\d,.])\d{4,}(?![\d,])", lambda m: _fake_digits(m.group(0), "auth"), out)

    # 3) nomes de pessoa e de empresa, token a token
    parts = _TOKEN_SPLIT.split(out)          # [tok, sep, tok, sep, ...]
    toks = parts[0::2]
    info = []                                # (é_nome, é_conector, forçado)
    for t in toks:
        m = _WORD_CORE.match(t)
        if not m or t.endswith(":"):
            info.append((False, False, False))
            continue
        w = _norm(m.group(2))
        if w in PDF_CONNECTORS:
            info.append((False, True, False))
        elif w in forced:
            info.append((True, False, True))
        elif len(w) >= 2 and w not in keep:
            info.append((True, False, False))
        else:
            info.append((False, False, False))

    trocar = [False] * len(toks)
    i = 0
    while i < len(toks):
        if not info[i][0]:
            i += 1
            continue
        j, nomes, forc = i, 0, False
        while j < len(toks) and (info[j][0] or (info[j][1] and j + 1 < len(toks) and info[j + 1][0])):
            if info[j][0]:
                nomes += 1
                forc = forc or info[j][2]
            j += 1
        if nomes >= 2 or forc:               # nome = 2+ palavras fora do layout, ou nome real conhecido
            for k in range(i, j):
                if info[k][0]:
                    trocar[k] = True
        i = j

    for k, t in enumerate(toks):
        frag = _NAME_DATE_FRAG.match(t)
        if not trocar[k] and frag and _norm(frag.group(1)) in forced:
            toks[k] = _fake_token(frag.group(1)) + frag.group(2)
            continue
        if trocar[k]:
            m = _WORD_CORE.match(t)
            toks[k] = m.group(1) + _fake_token(m.group(2)) + m.group(3)
    parts[0::2] = toks
    return "".join(parts)


def _invariantes(page: str) -> tuple:
    linhas = page.split("\n")
    return (len(linhas),
            [len(_TOKEN_SPLIT.split(l)[0::2]) for l in linhas],
            [PDF_DATE_RE.findall(l) for l in linhas],
            [PDF_MONEY_RE.findall(l) for l in linhas])


def anonymize_pdf_pages(pages: list) -> tuple:
    keep, forced = _pdf_keep_words(), _pdf_forced_tokens()
    _FORCED.clear()
    _FORCED.update(forced)
    _POOL_LIVRE.clear()
    novas, problemas = [], []
    for n, page in enumerate(pages):
        nova = "\n".join(anonymize_pdf_line(l, keep, forced) for l in page.split("\n"))
        a, b = _invariantes(page), _invariantes(nova)
        nomes = ("linhas", "tokens por linha", "datas", "valores")
        for nome, x, y in zip(nomes, a, b):
            if x != y:
                problemas.append(f"página {n + 1}: {nome} mudou")
        novas.append(nova)
    return novas, problemas


def _real_values() -> list:
    vals = set(IDENTITY.keys()) | set(IDENT.get("nomes", [])) | set(IDENT.get("buscar", []))
    return sorted(v for v in vals if v and len(v.strip()) >= 4)


def buscar_reais(arquivos: list) -> int:
    """Conta valores reais (arquivo local) nos arquivos: sem caixa, sem acento e
    também só pelos dígitos. Relata contagens, NUNCA os valores."""
    reais = _real_values()
    total = 0
    for a in arquivos:
        raw = Path(a).read_text(encoding="utf8", errors="replace")
        txt, dig = _norm(raw), re.sub(r"\D", "", raw)
        n = 0
        for v in reais:
            nv = _norm(v)
            n += _conta_real(txt, nv)
            dv = re.sub(r"\D", "", v)
            if len(dv) >= 8 and dv != nv:
                n += dig.count(dv)
        print(f"{a}: {n} ocorrência(s) de valores reais")
        total += n
    print(f"TOTAL: {total} ocorrência(s) ({len(reais)} valores reais procurados)")
    return total


def main_pdf(entrada: str, saida: str):
    pages = json.loads(Path(entrada).read_text(encoding="utf8"))
    if not isinstance(pages, list) or not all(isinstance(p, str) for p in pages):
        sys.exit("entrada inválida: esperado array JSON de strings (uma por página)")
    novas, problemas = anonymize_pdf_pages(pages)
    linhas = [p.count("\n") + 1 for p in pages]
    print(f"páginas: {len(pages)}; linhas por página: {', '.join(map(str, linhas))}")
    print(f"tokens de nome trocados (distintos): {len(_tok_cache)}; "
          f"números/códigos trocados (distintos): {len(_digit_cache)}")
    if problemas:
        print("FALHA nas invariantes:\n  " + "\n  ".join(problemas))
        sys.exit(1)
    print("invariantes ok: linhas, tokens por linha, datas e valores iguais em toda página")
    vazou = buscar_reais_textos(novas)
    if vazou:
        print(f"FALHA: {vazou} valor(es) real(is) na saída")
        sys.exit(1)
    if APPLY:
        Path(saida).write_text(json.dumps(novas, ensure_ascii=False, indent=None), encoding="utf8")
        print(f"GRAVADO: {saida}")
    else:
        print("DRY-RUN — nada foi gravado. Use --apply.")


def _conta_real(txt: str, nv: str) -> int:
    """Ocorrências de nv em txt sem letra colada antes ou depois."""
    return len(re.findall(r"(?<![a-z])" + re.escape(nv) + r"(?![a-z])", txt))


def buscar_reais_textos(textos: list) -> int:
    raw = "\n".join(textos)
    txt, dig = _norm(raw), re.sub(r"\D", "", raw)
    n = 0
    for v in _real_values():
        nv = _norm(v)
        n += _conta_real(txt, nv)
        dv = re.sub(r"\D", "", v)
        if len(dv) >= 8 and dv != nv:
            n += dig.count(dv)
    return n


def main():
    _init_identity()
    args = [a for a in sys.argv[1:] if a != "--apply"]
    if args[:1] == ["--pdf"]:
        if len(args) != 3:
            sys.exit("uso: python3 anonimizar.py --pdf <bruto.json> <fixture.json> [--apply]")
        main_pdf(args[1], args[2])
    elif args[:1] == ["--buscar-reais"]:
        if len(args) < 2:
            sys.exit("uso: python3 anonimizar.py --buscar-reais <arquivo> [...]")
        sys.exit(1 if buscar_reais(args[1:]) else 0)
    else:
        main_legado()


if __name__ == "__main__":
    main()
