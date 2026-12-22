// Decode CSV bytes into a normalised text string.
//
// Fixes two real-world bugs that silently break parsing of UK bank exports:
//
// 1. Encoding. Several UK bank CSV exports (Santander Edge Up and older HSBC
//    among them) are Windows-1252, not UTF-8. The £ sign is byte 0xA3, which
//    is invalid as a standalone byte in UTF-8 — so a UTF-8 decode turns every
//    £ into a U+FFFD replacement character and downstream parsers lose the
//    amounts. We try UTF-8 first and fall back to Windows-1252 only if
//    replacement characters appear.
//
// 2. Line endings. Some exports use bare \r (classic Mac) as the line
//    separator rather than \n or \r\n. A \n-only split on such a file
//    returns ONE giant line, causing the parser to find zero data rows.
//    normaliseLineEndings converts both \r\n and bare \r to \n.
//
// Both functions are shared by the CLI (agent.js), the server adapt layer
// (lib/csv-adapt.js), and — via a parallel TS copy at src/lib/decode-csv.ts
// that keeps browser-only APIs out of this file — the Next.js upload hook.

/**
 * Decode CSV bytes to a string. Tries UTF-8 first; if the result contains
 * replacement characters, retries as Windows-1252. Strips a leading UTF-8
 * BOM if present.
 *
 * Accepts a Node Buffer, a Uint8Array, or an ArrayBuffer.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer} input
 * @returns {string}
 */
function decodeCsvBytes(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;

  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let text = utf8.includes('\uFFFD')
    ? new TextDecoder('windows-1252').decode(bytes)
    : utf8;

  // Strip UTF-8 BOM if present (common in FreeAgent / Xero exports)
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

  return text;
}

/**
 * Normalise line endings to \n. Handles \r\n (Windows), bare \r
 * (classic Mac / some Santander exports), and \n (Unix).
 *
 * Order matters: \r\n must be replaced before bare \r, otherwise the \n
 * in \r\n would be double-handled.
 *
 * @param {string} text
 * @returns {string}
 */
function normaliseLineEndings(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * One-shot: decode bytes and normalise line endings. Equivalent to
 * `normaliseLineEndings(decodeCsvBytes(input))`. Used by the CLI's
 * raw-file read path, which always does both.
 *
 * @param {Buffer | Uint8Array | ArrayBuffer} input
 * @returns {string}
 */
function readCsvText(input) {
  return normaliseLineEndings(decodeCsvBytes(input));
}

module.exports = { decodeCsvBytes, normaliseLineEndings, readCsvText };
