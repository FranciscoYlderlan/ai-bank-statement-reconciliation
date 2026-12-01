/**
 * Extrai o texto POR PÁGINA de um PDF de extrato, com o MESMO extrator do
 * produto (PdfjsTextExtractor) e o carregador legacy do pdf.js para Node,
 * como em tests/arquivosReais.test.ts.
 *
 * A saída é TEXTO REAL: grave-a FORA do repositório (por exemplo, na pasta
 * dos PDFs). A fixture versionada sai só depois do anonimizar.py:
 *
 *   npx vite-node scripts/extrair-paginas-pdf.mjs <arquivo.pdf> <saida_bruta.json>
 *   python3 anonimizar.py --pdf <saida_bruta.json> tests/fixtures/<banco>_pages.json --apply
 *
 * Formato: array JSON de strings, uma por página, linhas separadas por "\n"
 * (o mesmo de tests/fixtures/pagbank_pages.json).
 */
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { resolve, relative, isAbsolute, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PdfjsTextExtractor } from "../src/adapters/pdf/pdfText";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function dentroDoRepo(p) {
  const abs = resolve(p);
  let alvo = abs;
  try {
    alvo = realpathSync(dirname(abs));
  } catch {
    alvo = dirname(abs);
  }
  const rel = relative(realpathSync(REPO), alvo);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function main() {
  const [entrada, saida] = process.argv.slice(2);
  if (!entrada || !saida) {
    console.error("uso: npx vite-node scripts/extrair-paginas-pdf.mjs <arquivo.pdf> <saida_bruta.json>");
    process.exit(2);
  }
  // O PDF real e o texto bruto não podem morar no repositório.
  if (dentroDoRepo(entrada)) {
    console.error("recusado: o PDF tem de estar numa pasta FORA do repositório.");
    process.exit(2);
  }
  if (dentroDoRepo(saida)) {
    console.error("recusado: o texto bruto tem dado real; grave-o FORA do repositório.");
    process.exit(2);
  }

  const bytes = new Uint8Array(readFileSync(entrada));
  const extrator = new PdfjsTextExtractor(async () => await import("pdfjs-dist/legacy/build/pdf.mjs"));
  const paginas = await extrator.extractPages(bytes);
  writeFileSync(saida, JSON.stringify(paginas, null, 0), "utf8");

  const linhas = paginas.map((p) => (p === "" ? 0 : p.split("\n").length));
  console.log(`páginas: ${paginas.length}; linhas por página: ${linhas.join(", ")}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
