'use strict';

const zlib = require('node:zlib');

/**
 * Normalize HTTP Content-Encoding header value.
 * @param {string | undefined} header
 * @returns {string}
 */
function normalizeEncoding(header) {
  if (!header || typeof header !== 'string') return '';
  return header.split(',')[0].trim().toLowerCase();
}

/**
 * Whether we can decode and re-encode the given Content-Encoding.
 * @param {string | undefined} header
 * @returns {boolean}
 */
function canTransform(header) {
  const enc = normalizeEncoding(header);
  return enc === '' || enc === 'identity' || enc === 'gzip' || enc === 'deflate' || enc === 'br';
}

/**
 * Decompress a response buffer according to Content-Encoding.
 * @param {Buffer} buffer
 * @param {string | undefined} header
 * @returns {Buffer}
 */
function decompress(buffer, header) {
  const enc = normalizeEncoding(header);
  if (!enc || enc === 'identity') return buffer;
  if (enc === 'gzip') return zlib.gunzipSync(buffer);
  if (enc === 'deflate') return zlib.inflateSync(buffer);
  if (enc === 'br') return zlib.brotliDecompressSync(buffer);
  throw new Error(`Unsupported encoding: ${enc}`);
}

/**
 * Re-compress a buffer according to Content-Encoding.
 * @param {Buffer} buffer
 * @param {string | undefined} header
 * @returns {Buffer}
 */
function compress(buffer, header) {
  const enc = normalizeEncoding(header);
  if (!enc || enc === 'identity') return buffer;
  if (enc === 'gzip') return zlib.gzipSync(buffer);
  if (enc === 'deflate') return zlib.deflateSync(buffer);
  if (enc === 'br') return zlib.brotliCompressSync(buffer);
  throw new Error(`Unsupported encoding: ${enc}`);
}

module.exports = {
  normalizeEncoding,
  canTransform,
  decompress,
  compress,
};
