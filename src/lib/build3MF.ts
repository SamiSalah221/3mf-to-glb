import JSZip from 'jszip';
import type { FilamentRecolorMap } from './recolor.js';

/**
 * Re-emit a recolored 3MF from the *original* archive buffer.
 *
 * Scope (deliberate):
 *
 *   We re-tint filament slots, not zones. The user picks new colors for
 *   filament 1, 2, 3, ... and we rewrite ONLY the small handful of fields
 *   that describe what those filament slots look like:
 *
 *   - `Metadata/project_settings.config` (Bambu / Orca / U1 family):
 *       filament_colour, filament_multi_colour, default_filament_colour.
 *   - `Metadata/Slic3r_PE.config` (PrusaSlicer, `; key = value` lines):
 *       extruder_colour and filament_colour. PrusaSlicer shows a slot's
 *       extruder_colour when it is non-empty, so a recolored slot is written
 *       to both lists.
 *   - `<basematerials><base displaycolor="..."/>` in any .model file (the
 *       standard 3MF path used by non-Bambu writers).
 *
 *   We deliberately leave geometry, `paint_color` subdivision trees,
 *   `model_settings.config`, `custom_gcode_per_layer.xml`, and slicer
 *   settings untouched. This is what makes the output a drop-in for
 *   OrcaSlicer / Snapmaker U1: every zone keeps the same filament
 *   assignment, every painted tree keeps the same vote, only the
 *   per-slot color shifts.
 *
 *   Re-painting zones (changing which extruder owns which face) is
 *   intentionally NOT in scope here. That would require emitting a new
 *   subdivision tree per modified triangle, which our current parser
 *   does not capture (the decoder voting flattens sub-triangle detail).
 *   That's tracked separately.
 *
 *   The user-applied orientation that gets baked into the GLB / USDZ at
 *   export is deliberately NOT baked into the 3MF write-back. Rotating
 *   for AR ("stand it up so it looks right on the floor") is the opposite
 *   of what a slicer wants ("keep my print-bed layout"). If the user ever
 *   needs a reoriented 3MF for re-slicing, that should be a separate,
 *   explicit "reorient for slicing" toggle (default off).
 *
 * The output is a fresh ZIP. JSZip's default DEFLATE settings are stable
 * across versions, so two consecutive write-backs of an unchanged input
 * produce identical bytes apart from the in-file modification dates.
 */
export async function exportRecolored3MF(
  originalBuffer: ArrayBuffer | Uint8Array,
  mapping: FilamentRecolorMap,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(originalBuffer);

  const psFile = zip.file('Metadata/project_settings.config');
  if (psFile) {
    const text = await psFile.async('text');
    const updated = rewriteProjectSettings(text, mapping);
    zip.file('Metadata/project_settings.config', updated);
  }

  // PrusaSlicer keeps slot colors in Metadata/Slic3r_PE.config instead. Only
  // touched when there is no Bambu project_settings.config, so Bambu output
  // stays byte-identical.
  const peFile = psFile ? null : zip.file('Metadata/Slic3r_PE.config');
  if (peFile) {
    const text = await peFile.async('text');
    zip.file('Metadata/Slic3r_PE.config', rewritePrusaConfig(text, mapping));
  }

  // Rewrite basematerials displaycolor on every .model file. We treat the
  // basematerials order as the filament order — that is the convention the
  // standard 3MF Materials Extension follows and what the parser assumes when
  // it builds filament slots from a non-Bambu file.
  for (const [path, file] of Object.entries(zip.files)) {
    if (!path.toLowerCase().endsWith('.model') || file.dir) continue;
    const xml = await file.async('text');
    const rewritten = rewriteBaseMaterials(xml, mapping);
    if (rewritten !== xml) zip.file(path, rewritten);
  }

  const out = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml',
  });
  return out;
}

// ---------------------------------------------------------------------------

function rewriteProjectSettings(text: string, mapping: FilamentRecolorMap): string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return text;
  }
  if (!json || typeof json !== 'object') return text;
  const obj = json as Record<string, unknown>;

  for (const key of ['filament_colour', 'filament_multi_colour', 'default_filament_colour']) {
    const arr = obj[key];
    if (!Array.isArray(arr)) continue;
    obj[key] = arr.map((existing, i) => {
      const replacement = mapping[i + 1];
      if (!replacement) return existing;
      return existing && typeof existing === 'string' && existing.length === 9
        ? toEightHex(replacement, existing)
        : replacement.toUpperCase();
    });
  }

  return JSON.stringify(obj, null, 2);
}

/**
 * Rewrite the `; extruder_colour = a;b;c` and `; filament_colour = a;b;c` lines
 * of a PrusaSlicer config. A recolored slot goes into both lists (extruder_colour
 * wins in PrusaSlicer whenever it is non-empty). A line where no slot changed is
 * left exactly as written, and every other line is left byte for byte.
 * PrusaSlicer quotes the entries it writes, so a replaced entry keeps the quotes
 * of the entry it replaces, and a list padded up to the slot count is padded with
 * `""`.
 */
function rewritePrusaConfig(text: string, mapping: FilamentRecolorMap): string {
  const slotCount = Math.max(
    prusaList(text, 'extruder_colour')?.length ?? 0,
    prusaList(text, 'filament_colour')?.length ?? 0,
  );
  for (const key of ['extruder_colour', 'filament_colour']) {
    const list = prusaList(text, key);
    if (!list) continue;
    const next = list.slice();
    while (next.length < slotCount) next.push('""');
    let changed = false;
    for (let i = 0; i < slotCount; i++) {
      const replacement = mapping[i + 1];
      if (!replacement) continue;
      const hex = (replacement.startsWith('#') ? replacement : '#' + replacement).slice(0, 7).toUpperCase();
      const quoted = i >= list.length || list[i].startsWith('"');
      next[i] = quoted ? `"${hex}"` : hex;
      changed = true;
    }
    if (!changed) continue;
    const re = new RegExp(`^(;\\s*${key}\\s*=).*$`, 'm');
    text = text.replace(re, (_whole, head: string) => `${head} ${next.join(';')}`);
  }
  return text;
}

function prusaList(text: string, key: string): string[] | null {
  const m = new RegExp(`^;\\s*${key}\\s*=(.*)$`, 'm').exec(text);
  return m ? m[1].split(';').map((c) => c.trim()) : null;
}

const BASE_TAG_RE = /<base\b[^>]*\bdisplaycolor="([^"]+)"[^>]*\/>/g;

function rewriteBaseMaterials(xml: string, mapping: FilamentRecolorMap): string {
  // We track basematerials position globally across the file (every <base>
  // element on the parser's side is a basematerial row; the Nth one maps to
  // filament N).
  let index = 0;
  return xml.replace(BASE_TAG_RE, (whole, oldColor: string) => {
    index += 1;
    const replacement = mapping[index];
    if (!replacement) return whole;
    const newColor = oldColor.length === 9 ? toEightHex(replacement, oldColor) : replacement.toUpperCase();
    return whole.replace(`displaycolor="${oldColor}"`, `displaycolor="${newColor}"`);
  });
}

/** Preserve the alpha channel of an #RRGGBBAA color when overwriting with a new #RRGGBB. */
function toEightHex(newHex: string, oldHex: string): string {
  const alpha = oldHex.slice(7, 9);
  const rgb = newHex.startsWith('#') ? newHex.slice(1, 7) : newHex.slice(0, 6);
  return `#${rgb.toUpperCase()}${alpha.toUpperCase()}`;
}
