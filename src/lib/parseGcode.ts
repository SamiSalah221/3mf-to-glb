// Sliced G-code (.gcode, or a sliced .gcode.3mf) → ParseResult.
//
// The as-printed counterpart of parse3MF: instead of the design mesh, the
// geometry is built from the toolpath, a bead of plastic swept along every
// extruding move (see gcode/beads.ts). The result has the same shape as
// parse3MF's (plates of per-filament MeshChunks in millimetres, plus filament
// slots), so scene building, recoloring, GLB / USDZ / OBJ export and AR all
// work on it unchanged.

import JSZip from 'jszip';
import type { FilamentSlot, ParseResult, Plate } from '../types/index.js';
import { UNIT_TO_METERS } from '../types/index.js';
import { readGcode } from './gcode/readGcode.js';
import { isBgcode, readBgcode, type BgcodeThumbnail } from './gcode/readBgcode.js';
import { buildBeadChunks, type BeadOptions, type FidelityTier } from './gcode/beads.js';

export type { BeadOptions, GcodeDetail } from './gcode/beads.js';

/** Short label for a reduced fidelity tier, for the UI. */
export function describeTier(t: FidelityTier): string {
  return `reduced detail (${t.simplifyMm} mm, ${2 * (t.smooth + 1)}-sided beads${t.innerWalls === 'none' ? ', outer walls only' : ''})`;
}

const DEFAULT_COLOURS = ['#D9D9D9', '#E84A4A', '#3A7BD5', '#F2C14E', '#4CAF50', '#9C27B0', '#FF9800', '#00BCD4'];

function normalizeHex(c: string): string {
  let s = c.trim();
  if (!s.startsWith('#')) s = '#' + s;
  return s.slice(0, 7).toUpperCase();
}

function isZip(b: Uint8Array): boolean {
  return b.length > 3 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

/** True when the bytes are G-code text, binary G-code, or a zip holding sliced plate G-code. */
export async function isGcodeFile(buffer: ArrayBuffer | Uint8Array): Promise<boolean> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (isBgcode(bytes)) return true;
  if (isZip(bytes)) {
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    if (!names.some((n) => /\.gcode$/i.test(n))) return false;
    // A saved project can carry plate G-code next to its design meshes; that is
    // still a design file. A sliced plate export (.gcode.3mf) holds no meshes.
    for (const n of names) {
      if (/^3D\/.*\.model$/i.test(n)) {
        const xml = await zip.file(n)!.async('string');
        if (/<vertex\b/.test(xml)) return false;
      }
    }
    return true;
  }
  // Plain text: look for G-code words near the top.
  const head = new TextDecoder().decode(bytes.subarray(0, 4096));
  return /^\s*(;|G[0-3]\b|G2[01]\b|G9[0-2]\b|M\d+)/m.test(head) && !/<\?xml|<model/i.test(head);
}

export interface ParseGcodeOptions extends BeadOptions {
  /** Called with a short progress message while plates are read and swept. */
  onProgress?: (message: string) => void;
}

/** The biggest PNG among a binary G-code file's thumbnails (the others are small icons or formats the browser cannot show). */
function pickPngThumbnail(thumbs: BgcodeThumbnail[]): BgcodeThumbnail | null {
  let best: BgcodeThumbnail | null = null;
  for (const t of thumbs) {
    if (t.format === 'png' && (!best || t.width * t.height > best.width * best.height)) best = t;
  }
  return best;
}

/** Parse sliced G-code (plain .gcode, binary .bgcode, or every plate of a .gcode.3mf). */
export async function parseGcode(
  buffer: ArrayBuffer | Uint8Array,
  opts: ParseGcodeOptions = {},
): Promise<ParseResult> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // Each plate's text is decoded only when its turn comes and released after
  // readGcode, so a multi-plate archive never holds every plate's text at once.
  let binary = false;
  const sources: { id: number; name: string; text: () => Promise<string>; thumb: (() => Promise<Blob | null>) | null }[] = [];
  if (isBgcode(bytes)) {
    binary = true;
    // One plate per file. The thumbnails come out of the same decode as the text.
    let pngThumb: BgcodeThumbnail | null = null;
    sources.push({
      id: 1,
      name: 'Plate 1',
      text: async () => {
        const decoded = await readBgcode(bytes, { onProgress: opts.onProgress });
        pngThumb = pickPngThumbnail(decoded.thumbnails);
        return decoded.text;
      },
      thumb: async () => (pngThumb ? new Blob([pngThumb.bytes as BlobPart], { type: 'image/png' }) : null),
    });
  } else if (isZip(bytes)) {
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files).filter((n) => /\.gcode$/i.test(n)).sort();
    if (!names.length) throw new Error('This archive holds no G-code. Slice it and export the plate sliced file.');
    for (const name of names) {
      const m = /plate_(\d+)\.gcode$/i.exec(name);
      const id = m ? parseInt(m[1], 10) : sources.length + 1;
      sources.push({
        id,
        name: `Plate ${id}`,
        text: () => zip.file(name)!.async('string'),
        thumb: (() => {
          const f = zip.file(name.replace(/\.gcode$/i, '.png'));
          return f ? () => f.async('blob') : null;
        })(),
      });
    }
  } else {
    sources.push({ id: 1, name: 'Plate 1', text: async () => new TextDecoder().decode(bytes), thumb: null });
  }

  const plates: Plate[] = [];
  let colours: string[] = [];
  let printInfo: ParseResult['printInfo'];
  let maxTool = 0;
  const gcodeSource: NonNullable<ParseResult['gcodeSource']> = [];
  for (const src of sources) {
    opts.onProgress?.(`Reading toolpath of ${src.name.toLowerCase()}`);
    const read = readGcode(await src.text());
    if (!read.segments.count) continue;
    if (!colours.length) colours = read.colours;
    if (!printInfo) printInfo = read.info;
    if (binary && printInfo) printInfo.binary = true;
    opts.onProgress?.(`Building beads for ${src.name.toLowerCase()}`);
    const { chunks, stats } = buildBeadChunks(read.segments, read.filamentDiameter, opts, `plate${src.id}`);
    if (!chunks.length) continue;
    for (const c of chunks) maxTool = Math.max(maxTool, c.filamentIndex - 1);
    gcodeSource.push({ plateId: src.id, segments: read.segments, filamentDiameter: read.filamentDiameter });
    if (stats.tier.reduced && printInfo && !printInfo.reducedDetail) printInfo.reducedDetail = describeTier(stats.tier);

    let thumbnailUrl: string | null = null;
    if (src.thumb && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') {
      try {
        const blob = await src.thumb();
        if (blob) thumbnailUrl = URL.createObjectURL(blob);
      } catch { /* no thumb */ }
    }
    plates.push({
      id: src.id,
      name: src.name,
      thumbnailUrl,
      meshChunks: chunks,
      filamentIndicesUsed: chunks.map((c) => c.filamentIndex),
    });
  }
  if (!plates.length) throw new Error('The G-code has no printing moves. Check the plate in your slicer and export again.');

  const count = Math.max(colours.length, maxTool + 1);
  const filaments: FilamentSlot[] = Array.from({ length: count }, (_, i) => {
    const hex = normalizeHex(colours[i] || DEFAULT_COLOURS[i % DEFAULT_COLOURS.length]);
    return { index: i + 1, originalColor: hex, currentColor: hex };
  });

  return {
    plates,
    filaments,
    sourceUnit: 'millimeter',
    unitToMeters: UNIT_TO_METERS.millimeter,
    sourceKind: 'gcode',
    printInfo,
    gcodeSource,
  };
}
