// Browser-side CSV decode. Mirrors lib/decode-csv.js (Node/CJS) but takes a
// File object and uses browser-only APIs. Kept as a separate file rather
// than cross-importing the CJS module, because the browser flow has its own
// shape (async File.arrayBuffer) and bundling CJS into the client is noisy.
//
// See lib/decode-csv.js for the bug history these functions address.

/**
 * Normalise line endings to \n. Handles \r\n (Windows), bare \r
 * (classic Mac / some Santander exports), and \n (Unix).
 */
export function normaliseLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Decode a File's bytes into a normalised text string.
 *
 * - Tries UTF-8 first; falls back to Windows-1252 if the UTF-8 decode
 *   produces replacement characters (common for Santander / older HSBC
 *   exports where £ is byte 0xA3).
 * - Strips a leading UTF-8 BOM if present (FreeAgent / Xero exports).
 * - Normalises all three line-ending styles to \n.
 *
 * Replaces an earlier `file.text()` call which defaulted to UTF-8 and
 * never normalised line endings — the combination silently returned
 * zero rows for Santander exports.
 */
export async function decodeCsvFile(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let text = utf8.includes('\uFFFD')
    ? new TextDecoder('windows-1252').decode(bytes)
    : utf8;

  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

  return normaliseLineEndings(text);
}
