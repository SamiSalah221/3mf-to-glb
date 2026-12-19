// Reads Prusa binary G-code (.bgcode) back into the G-code text a slicer would
// write, so readGcode can scan it unchanged.
//
// Written from the published format document (doc/specifications.md of the
// libbgcode project) and the public descriptions of the Heatshrink (LZSS) and
// MeatPack encodings. No code from libbgcode, PrusaSlicer or the printer
// firmware is used here.
//
// File layout: a 10 byte header (magic "GCDE", version, checksum type), then
// blocks. Every block is: header (type, compression, uncompressed size, and,
// when compressed, compressed size), parameters (2 bytes, or 6 for a
// thumbnail), data, and a CRC32 over all of the preceding block bytes when the
// file header asks for one.
//
// Memory: each G-code block is inflated and unpacked through two scratch
// buffers that are reused for the whole file and decoded to a string once per
// block (a block is 64 KB or so), so no copy of the decoded file exists as
// bytes. The result is the text pieces joined once.

export interface BgcodeThumbnail {
  format: 'png' | 'jpg' | 'qoi';
  width: number;
  height: number;
  bytes: Uint8Array;
}

export interface BgcodeResult {
  /** The G-code as a slicer writes it, with the metadata as `; key = value` comments. */
  text: string;
  thumbnails: BgcodeThumbnail[];
  /** File, printer, print and slicer metadata merged (later sections win on a repeated key). */
  metadata: Record<string, string>;
}

export interface ReadBgcodeOptions {
  /** Called with a short progress message while blocks are decoded. */
  onProgress?: (message: string) => void;
}

const FILE_HEADER = 10;
const T_FILE = 0, T_GCODE = 1, T_SLICER = 2, T_PRINTER = 3, T_PRINT = 4, T_THUMB = 5;
const COMP_NONE = 0, COMP_DEFLATE = 1, COMP_HS11 = 2, COMP_HS12 = 3;
const THUMB_FORMATS: BgcodeThumbnail['format'][] = ['png', 'jpg', 'qoi'];

// A compressed or MeatPack block holds a few tens of KB in real files (the writer's own limit is
// 64 KB); anything past this is a damaged size field, not a block worth allocating for.
const MAX_BLOCK_RAW = 16 * 1024 * 1024;
// Most output one compressed byte can stand for: Heatshrink copies at most 16 bytes per 16 or 17
// bits (8 to 1), Deflate stays under 1032 to 1.
const MAX_RATIO_HEATSHRINK = 8;
const MAX_RATIO_DEFLATE = 1100;

const DEBUG = false;
const debugLog = (...args: unknown[]) => { if (DEBUG) console.log(...args); };

const CORRUPT = 'Binary G-code block is corrupt';

/** True when the bytes start with the binary G-code magic "GCDE". */
export function isBgcode(b: Uint8Array): boolean {
  return b.length > 3 && b[0] === 0x47 && b[1] === 0x43 && b[2] === 0x44 && b[3] === 0x45;
}

// ---- CRC32 (IEEE, the zlib polynomial), slice-by-4 -------------------------

const CRC_T = (() => {
  const t = new Int32Array(256 * 4);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let n = 0; n < 256; n++) {
    let c = t[n];
    for (let k = 1; k < 4; k++) {
      c = t[c & 255] ^ (c >>> 8);
      t[k * 256 + n] = c;
    }
  }
  return t;
})();

function crc32(b: Uint8Array, start: number, end: number): number {
  let c = ~0;
  let i = start;
  for (; i + 4 <= end; i += 4) {
    c ^= b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
    c = CRC_T[768 + (c & 255)] ^ CRC_T[512 + ((c >>> 8) & 255)] ^ CRC_T[256 + ((c >>> 16) & 255)] ^ CRC_T[c >>> 24];
  }
  for (; i < end; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---- Heatshrink (LZSS with a bit stream, most significant bit first) --------
//
// Tag bit 1: a literal byte follows (8 bits). Tag bit 0: a back-reference
// follows, `windowBits` bits of (distance - 1) then `lookBits` bits of
// (length - 1). The window starts out zeroed, so a reference that reaches before
// the first byte reads zeros.

function heatshrinkDecode(
  src: Uint8Array, start: number, end: number,
  out: Uint8Array, outLen: number, windowBits: number, lookBits: number,
): void {
  const wMask = (1 << windowBits) - 1;
  const lMask = (1 << lookBits) - 1;
  const refBits = windowBits + lookBits;
  let o = 0;
  let i = start;
  let acc = 0; // holds the low `nb` bits still unread
  let nb = 0;
  while (o < outLen) {
    while (nb <= 23 && i < end) { acc = ((acc << 8) | src[i++]) >>> 0; nb += 8; }
    if (nb < 1) break;
    nb--;
    const tag = (acc >>> nb) & 1;
    acc &= (1 << nb) - 1;
    if (tag) {
      while (nb < 8 && i < end) { acc = ((acc << 8) | src[i++]) >>> 0; nb += 8; }
      if (nb < 8) break;
      nb -= 8;
      out[o++] = (acc >>> nb) & 255;
      acc &= (1 << nb) - 1;
    } else {
      while (nb < refBits && i < end) { acc = ((acc << 8) | src[i++]) >>> 0; nb += 8; }
      if (nb < refBits) break;
      nb -= windowBits;
      const dist = ((acc >>> nb) & wMask) + 1;
      acc &= (1 << nb) - 1;
      nb -= lookBits;
      const len = ((acc >>> nb) & lMask) + 1;
      acc &= (1 << nb) - 1;
      if (o + len > outLen) throw new Error(`${CORRUPT} (a back-reference runs past the block end).`);
      for (let k = 0; k < len; k++, o++) out[o] = o >= dist ? out[o - dist] : 0;
    }
  }
  if (o !== outLen) throw new Error(`${CORRUPT} (the compressed data ended early).`);
}

// ---- MeatPack ----------------------------------------------------------------
//
// A packed byte holds two characters, low nibble first, from the table
// "0123456789. \nGX" (nibble 11 is 'E' instead of a space while the no-spaces
// mode is on). A nibble of 15 means "this character is not packed": it is the
// next raw byte in the stream. The byte pair 0xFF 0xFF introduces a command byte.
// While packing is off, bytes pass through untouched, which is how the
// "keep comment lines" variant stores comments.

const MP_CMD_DISABLE_PACKING = 250;
const MP_CMD_ENABLE_PACKING = 251;
const MP_CMD_RESET_ALL = 249;
const MP_CMD_QUERY_CONFIG = 248;
const MP_CMD_ENABLE_NO_SPACES = 247;
const MP_CMD_DISABLE_NO_SPACES = 246;
const MP_CMD_TOGGLE_PACKING = 253;

const MP_TABLE = new Uint8Array(16);
'0123456789. \nGX'.split('').forEach((c, i) => { MP_TABLE[i] = c.charCodeAt(0); });

// Letters that start a word on a G line (A, C, E, F, G, H, I, J, P, R, S, W, X, Y, Z), as the
// encoder's no-spaces mode strips them. Found by feeding the reference converter space-free lines.
const WORD_LETTER = new Uint8Array(128);
for (const ch of 'ACEFGHIJPRSWXYZ') WORD_LETTER[ch.charCodeAt(0)] = 1;

/**
 * Closes the line out[ls..o): a line that is empty, only blanks, or a bare ";" is dropped
 * (the encoder pads with newlines and keeps empty comment lines); any other gets its newline.
 * Returns the new write position.
 */
function endLine(out: Uint8Array, ls: number, o: number): number {
  let k = ls;
  while (k < o && out[k] <= 32) k++;
  if (k === o) return ls;
  if (out[k] === 59 /* ; */) {
    let m = k + 1;
    while (m < o && out[m] <= 32) m++;
    if (m === o) return ls;
  }
  out[o] = 10;
  return o + 1;
}

/** Unpacks one block of MeatPack data into `out` (needs room for 4 bytes per input byte); returns the length. */
function meatpackDecode(src: Uint8Array, n: number, out: Uint8Array): number {
  let packing = false;
  let noSpaces = false;
  let o = 0;
  let i = 0;
  let ls = 0; // where the line being written starts in `out`
  let spaced = false; // a literal blank has been written on this line
  while (i < n) {
    const b = src[i++];
    if (b === 0xff && i < n && src[i] === 0xff) {
      if (i + 1 >= n) throw new Error(`${CORRUPT} (a MeatPack command is cut off).`);
      const cmd = src[i + 1];
      i += 2;
      switch (cmd) {
        case MP_CMD_ENABLE_PACKING: packing = true; break;
        case MP_CMD_DISABLE_PACKING: packing = false; break;
        case MP_CMD_TOGGLE_PACKING: packing = !packing; break;
        case MP_CMD_RESET_ALL: packing = false; noSpaces = false; break;
        case MP_CMD_ENABLE_NO_SPACES: noSpaces = true; break;
        case MP_CMD_DISABLE_NO_SPACES: noSpaces = false; break;
        case MP_CMD_QUERY_CONFIG: break;
        default: throw new Error(`Binary G-code uses an unknown MeatPack command (${cmd}).`);
      }
      continue;
    }
    if (!packing) {
      if (b === 10) {
        o = endLine(out, ls, o);
        ls = o;
        spaced = false;
      } else {
        out[o++] = b;
      }
      continue;
    }
    const lo = b & 15;
    const hi = b >> 4;
    for (let half = 0; half < 2; half++) {
      const nib = half === 0 ? lo : hi;
      let c: number;
      if (nib === 15) {
        if (i >= n) throw new Error(`${CORRUPT} (a MeatPack literal is cut off).`);
        c = src[i++];
      } else {
        c = nib === 11 && noSpaces ? 69 /* E */ : MP_TABLE[nib];
      }
      if (c === 10) {
        o = endLine(out, ls, o);
        ls = o;
        spaced = false;
        continue;
      }
      if (c === 32) spaced = true;
      // The encoder drops the blanks between the words of a G line ("G1X10Y5E.3") and the
      // reader puts one back before each word letter. Lines that keep any blank of their own,
      // and every non-G line ("M862.3 P "MK3S""), are left alone.
      if (!spaced && o - ls >= 2 && out[ls] === 71 /* G */ && WORD_LETTER[c] === 1) out[o++] = 32;
      out[o++] = c;
    }
  }
  return o;
}

// ---- Deflate -------------------------------------------------------------------

/** Inflates one block. The output is capped at the block's declared size; anything else is a damaged block. */
async function inflate(data: Uint8Array, rawLen: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot unpack binary G-code (no DecompressionStream). Update it, or export plain G-code from the slicer.');
  }
  // zlib wrapper: CM = 8 and a header checksum divisible by 31; otherwise raw deflate.
  const zlib = data.length > 2 && (data[0] & 15) === 8 && ((data[0] << 8) | data[1]) % 31 === 0;
  const out = new Uint8Array(rawLen);
  let n = 0;
  try {
    const reader = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(zlib ? 'deflate' : 'deflate-raw')).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > rawLen) {
        void reader.cancel();
        throw new Error('too large');
      }
      out.set(value, n);
      n += value.length;
    }
  } catch {
    throw new Error(`${CORRUPT} (cannot inflate).`);
  }
  if (n !== rawLen) throw new Error(`${CORRUPT} (it unpacked to the wrong size).`);
  return out;
}

// ---- Container -------------------------------------------------------------------

/** INI body ("key=value" per line) to ordered pairs; the key ends at the first '='. */
function parseIni(bytes: Uint8Array): [string, string][] {
  const text = new TextDecoder().decode(bytes);
  const pairs: [string, string][] = [];
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const eq = text.indexOf('=', start);
    if (eq > start && eq < end) {
      pairs.push([text.slice(start, eq).trim(), text.slice(eq + 1, end).trim()]);
    }
    start = end + 1;
  }
  return pairs;
}

function commentLines(pairs: [string, string][]): string {
  let s = '';
  for (const [k, v] of pairs) s += `; ${k} = ${v}\n`;
  return s;
}

/** Decode a .bgcode file to G-code text, thumbnails and metadata. Throws a plain-language error on a damaged file. */
export async function readBgcode(bytes: Uint8Array, opts: ReadBgcodeOptions = {}): Promise<BgcodeResult> {
  if (!isBgcode(bytes)) throw new Error('This is not a binary G-code file.');
  if (bytes.length < FILE_HEADER) throw new Error('Binary G-code file is cut off.');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== 1) throw new Error(`Binary G-code version ${version} is not supported (this reader knows version 1).`);
  const checksumType = dv.getUint16(8, true);
  if (checksumType > 1) throw new Error(`Binary G-code checksum type ${checksumType} is not supported.`);
  const crcSize = checksumType === 1 ? 4 : 0;

  const metadata: Record<string, string> = {};
  const thumbnails: BgcodeThumbnail[] = [];
  const meta: Record<number, [string, string][]> = {};
  const body: string[] = [];
  const dec = new TextDecoder();
  let rawBuf = new Uint8Array(1 << 16);
  let outBuf = new Uint8Array(1 << 17);
  let gcodeBlocks = 0;

  let p = FILE_HEADER;
  const total = bytes.length;
  let nextReport = 0;
  while (p < total) {
    if (p + 8 > total) throw new Error('Binary G-code file is cut off in a block header.');
    const type = dv.getUint16(p, true);
    const comp = dv.getUint16(p + 2, true);
    const rawLen = dv.getUint32(p + 4, true);
    let headerLen = 8;
    let dataLen = rawLen;
    if (comp !== COMP_NONE) {
      if (p + 12 > total) throw new Error('Binary G-code file is cut off in a block header.');
      headerLen = 12;
      dataLen = dv.getUint32(p + 8, true);
    }
    if (comp > COMP_HS12) throw new Error(`Binary G-code has an unknown compression type (${comp}).`);
    // A block type from a newer format revision is skipped. Its parameter size is not known, so
    // the common 2 bytes is assumed (every type but thumbnails uses it); with a checksum the
    // guess is checked below, and a wrong one stops the read.
    const known = type <= T_THUMB;
    const paramLen = type === T_THUMB ? 6 : 2;
    const dataStart = p + headerLen + paramLen;
    const dataEnd = dataStart + dataLen;
    const blockEnd = dataEnd + crcSize;
    if (blockEnd > total) throw new Error('Binary G-code file is cut off inside a block.');
    if (comp === COMP_DEFLATE && rawLen > dataLen * MAX_RATIO_DEFLATE + 64) throw new Error(`${CORRUPT} (impossible size).`);
    if ((comp === COMP_HS11 || comp === COMP_HS12) && rawLen > dataLen * MAX_RATIO_HEATSHRINK) throw new Error(`${CORRUPT} (impossible size).`);
    if (known && comp !== COMP_NONE && rawLen > MAX_BLOCK_RAW) throw new Error(`${CORRUPT} (impossible size).`);
    if (crcSize) {
      const want = dv.getUint32(dataEnd, true);
      const got = crc32(bytes, p, dataEnd);
      if (want !== got) {
        throw new Error(
          known
            ? `Binary G-code is damaged: the block at byte ${p} fails its checksum.`
            : `Binary G-code has a block type this reader does not know (${type}) and cannot skip.`,
        );
      }
    }
    if (!known) {
      debugLog(`[bgcode] skipping unknown block type ${type} (${dataLen} bytes) at byte ${p}`);
      p = blockEnd;
      continue;
    }

    // Block contents, unpacked from the compression layer.
    let data: Uint8Array;
    if (comp === COMP_NONE) {
      data = bytes.subarray(dataStart, dataEnd);
    } else if (comp === COMP_DEFLATE) {
      data = await inflate(bytes.subarray(dataStart, dataEnd), rawLen);
    } else {
      if (type === T_GCODE) {
        if (rawBuf.length < rawLen) rawBuf = new Uint8Array(rawLen);
        data = rawBuf;
      } else {
        data = new Uint8Array(rawLen);
      }
      heatshrinkDecode(bytes, dataStart, dataEnd, data, rawLen, comp === COMP_HS11 ? 11 : 12, 4);
    }

    const encoding = dv.getUint16(p + headerLen, true);
    switch (type) {
      case T_FILE:
      case T_PRINTER:
      case T_PRINT:
      case T_SLICER: {
        if (encoding !== 0) throw new Error(`Binary G-code metadata encoding ${encoding} is not supported.`);
        const pairs = parseIni(data.subarray(0, rawLen));
        for (const [k, v] of pairs) metadata[k] = v;
        meta[type] = (meta[type] ?? []).concat(pairs);
        break;
      }
      case T_THUMB: {
        const fmt = THUMB_FORMATS[encoding];
        if (fmt) {
          thumbnails.push({
            format: fmt,
            width: dv.getUint16(p + headerLen + 2, true),
            height: dv.getUint16(p + headerLen + 4, true),
            bytes: data.slice(0, rawLen),
          });
        }
        break;
      }
      case T_GCODE: {
        gcodeBlocks++;
        if (encoding === 0) {
          body.push(dec.decode(data.subarray(0, rawLen), { stream: true }));
        } else if (encoding === 1 || encoding === 2) {
          if (rawLen > MAX_BLOCK_RAW) throw new Error(`${CORRUPT} (impossible size).`);
          if (outBuf.length < rawLen * 4) outBuf = new Uint8Array(rawLen * 4);
          const n = meatpackDecode(data, rawLen, outBuf);
          body.push(dec.decode(outBuf.subarray(0, n), { stream: true }));
        } else {
          throw new Error(`Binary G-code encoding ${encoding} is not supported.`);
        }
        break;
      }
    }

    p = blockEnd;
    if (opts.onProgress && p >= nextReport) {
      opts.onProgress(`Unpacking binary G-code (${Math.round((p / total) * 100)}%)`);
      nextReport = p + (total >> 4);
    }
  }
  const tail = dec.decode();
  if (tail) body.push(tail);
  if (!gcodeBlocks) throw new Error('This binary G-code file holds no G-code blocks.');

  // Laid out the way PrusaSlicer writes plain G-code: the producer line and the printer
  // settings first, the G-code, then the print statistics and the slicer config block.
  const file = meta[T_FILE] ?? [];
  const producer = file.find(([k]) => k === 'Producer')?.[1];
  const producedOn = file.find(([k]) => k === 'Produced on')?.[1];
  let head = '';
  if (producer && producedOn) {
    head += `; generated by ${producer} on ${producedOn}\n\n\n`;
    head += commentLines(file.filter(([k]) => k !== 'Producer' && k !== 'Produced on'));
  } else {
    head += commentLines(file);
  }
  head += commentLines(meta[T_PRINTER] ?? []) + '\n';
  let foot = body.length && !body[body.length - 1].endsWith('\n') ? '\n' : '';
  foot += '\n' + commentLines(meta[T_PRINT] ?? []);
  if (meta[T_SLICER]) foot += `\n; prusaslicer_config = begin\n${commentLines(meta[T_SLICER])}; prusaslicer_config = end\n\n`;
  body.unshift(head);
  body.push(foot);
  return { text: body.join(''), thumbnails, metadata };
}
