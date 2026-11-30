/**
 * HASH DO ARQUIVO (ENT-02 `hashArquivo`) — SHA-256 dos BYTES do extrato, em
 * hexadecimal minusculo (64 caracteres). Identifica "o mesmo arquivo" na
 * reimportacao (FA-04), independente do nome.
 *
 * Usa a Web Crypto (`crypto.subtle`), presente no WebView do Tauri e no Node 22
 * (vitest). Nao usa `sha256Hex` de `sha256.ts`, que hasheia TEXTO (UTF-8) e
 * percorreria um PDF de varios MB em JS puro.
 */
import { HistoricoError, isValidFileHash } from "./statementRecord";

export async function fileHash(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new HistoricoError("HASH_INVALIDO", "Web Crypto indisponivel para calcular o hash");
  }
  let digest: ArrayBuffer;
  try {
    // copia para um ArrayBuffer proprio (o tipo aceita SharedArrayBuffer; a Web Crypto nao)
    digest = await subtle.digest("SHA-256", new Uint8Array(bytes));
  } catch (e) {
    throw new HistoricoError("HASH_INVALIDO", "falha ao calcular o SHA-256 do arquivo", e);
  }
  let hex = "";
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, "0");
  if (!isValidFileHash(hex)) {
    throw new HistoricoError("HASH_INVALIDO", `hash fora do formato: ${hex}`);
  }
  return hex;
}
