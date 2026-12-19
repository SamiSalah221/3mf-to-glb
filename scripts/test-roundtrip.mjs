// End-to-end smoke for the headless library, CLI, 3MF write-back, and the
// real-world-scale GLB export.
//
// For every fixture in samples/:
//   1. parse → produces ParseResult
//   2. recolor every filament to #FF00FF
//   3. exportRecolored3MF → fresh 3MF bytes
//   4. parse the rewritten 3MF → assert every filament's currentColor is #FF00FF
//   5. convertToGLB on the rewritten 3MF → assert GLB magic + version
//
// Plus a synthetic 100 mm-cube test (no on-disk fixture needed):
//   6. Build a minimal 3MF in memory with unit="millimeter" and an 8-vertex
//      cube whose coordinates are 0..100.
//   7. convertToGLB and parse the asset.extras + POSITION accessor min/max.
//      The bbox MUST be 0.1 x 0.1 x 0.1 meters within float tolerance and
//      asset.extras.dimensions_mm MUST report 100 x 100 x 100.

import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { resolve } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import '../dist-lib/cli/nodePolyfills.js';
import { readBgcode } from '../dist-lib/lib/gcode/readBgcode.js';
import {
  setDefaultDomParser,
  convertToGLB,
  parse3MF,
  applyRecolor,
  exportRecolored3MF,
  mixFilamentHex,
  parseGcode,
  isGcodeFile,
} from '../dist-lib/lib/index.js';

setDefaultDomParser(new DOMParser());

const GLB_MAGIC = 0x46546c67;
const TARGET = '#FF00FF';
const SAMPLES = readdirSync('samples').filter((n) => n.endsWith('.3mf'));

let pass = 0;
let fail = 0;

function reportPass(label) {
  console.log(`  PASS ${label}`);
  pass++;
}
function reportFail(label, err) {
  console.error(`  FAIL ${label}: ${(err && err.message) || err}`);
  fail++;
}

// ---------------------------------------------------------------------------
// Fixture round-trip
// ---------------------------------------------------------------------------

for (const name of SAMPLES) {
  const path = resolve('samples', name);
  const buf = await readFile(path);
  try {
    const parsed = await parse3MF(buf);
    if (name === 'forge-pause-keychain.3mf') {
      assert.equal(parsed.filaments.length, 2);
      const chunks = parsed.plates.flatMap(p => p.meshChunks);
      assert.deepStrictEqual(chunks.map(c => c.filamentIndex).sort((a, b) => a - b), [1, 2]);

      const zip = await JSZip.loadAsync(buf);
      let writtenTriangles = 0;
      for (const entry of Object.values(zip.files)) {
        if (entry.dir || !entry.name.endsWith('.model')) continue;
        const doc = new DOMParser().parseFromString(await entry.async('text'), 'application/xml');
        writtenTriangles += doc.getElementsByTagNameNS('*', 'triangle').length;
      }
      assert.ok(writtenTriangles > 0);
      assert.equal(chunks.reduce((sum, c) => sum + c.faceCount, 0), writtenTriangles);
      assert.equal(chunks.reduce((sum, c) => sum + c.positions.length / 9, 0), writtenTriangles);

      const metadataPath = 'Metadata/custom_gcode_per_layer.xml';
      const metadata = await zip.file(metadataPath).async('text');
      zip.remove(metadataPath);
      const withoutEntry = await parse3MF(await zip.generateAsync({ type: 'uint8array' }));
      const expectedChunks = withoutEntry.plates.map(p => p.meshChunks);
      assert.deepStrictEqual(parsed.plates.map(p => p.meshChunks), expectedChunks);
      for (const type of ['2', '3', '99', null]) {
        zip.file(metadataPath, metadata.replace(/type="1"/, type === null ? '' : `type="${type}"`));
        const ignored = await parse3MF(await zip.generateAsync({ type: 'uint8array' }));
        assert.deepStrictEqual(ignored.plates.map(p => p.meshChunks), expectedChunks);
      }
      reportPass(`${name}: chunks [1, 2], ${writtenTriangles} triangles match archive, ignored entries preserve chunks`);
    }
    const mapping = Object.fromEntries(parsed.filaments.map((f) => [f.index, TARGET]));

    const recolored = applyRecolor(parsed, mapping);
    for (const f of recolored.filaments) {
      if (f.currentColor !== TARGET) throw new Error(`in-memory recolor failed for filament ${f.index}`);
    }

    const rewritten = await exportRecolored3MF(buf, mapping);
    const reparsed = await parse3MF(rewritten);
    for (const f of reparsed.filaments) {
      if (f.currentColor.toUpperCase() !== TARGET) {
        throw new Error(`round-trip color lost for filament ${f.index}: ${f.currentColor}`);
      }
    }

    const bytes = await convertToGLB(rewritten);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error('GLB magic mismatch');
    if (view.getUint32(4, true) !== 2) throw new Error('GLB version != 2');

    reportPass(
      `${name}: ${parsed.plates.length}p / ${parsed.filaments.length}f, ` +
        `unit=${parsed.sourceUnit}, rewritten 3MF ${rewritten.byteLength.toLocaleString()}B, ` +
        `GLB ${bytes.byteLength.toLocaleString()}B`,
    );
  } catch (err) {
    reportFail(name, err);
  }
}

// ---------------------------------------------------------------------------
// 100 mm cube conformance: real-world scale + pivot survive the export.
//
// The cube source coords span 0..100mm. After the unit bake the cube is
// 0.1 m on each axis. The pivot mode controls where the origin sits.
// ---------------------------------------------------------------------------

const cubeBytes = await buildCube3MF(100);

async function checkCubePivot(label, opts, expect) {
  try {
    const glb = await convertToGLB(cubeBytes, opts);
    const { extras, posMin, posMax } = readGLBPositionInfo(glb);

    const size = [posMax[0] - posMin[0], posMax[1] - posMin[1], posMax[2] - posMin[2]];
    for (let i = 0; i < 3; i++) {
      if (Math.abs(size[i] - 0.1) > 1e-4) {
        throw new Error(`bbox axis ${i} = ${size[i]} m, expected 0.1 m`);
      }
    }

    if (!extras) throw new Error('asset.extras missing');
    if (extras.source_unit !== 'millimeter') {
      throw new Error(`source_unit = ${extras.source_unit}, expected "millimeter"`);
    }
    if (extras.pivot_mode !== expect.pivotMode) {
      throw new Error(`pivot_mode = ${extras.pivot_mode}, expected ${expect.pivotMode}`);
    }
    if (extras.up_axis !== expect.upAxis) {
      throw new Error(`up_axis = ${extras.up_axis}, expected ${expect.upAxis}`);
    }
    for (let i = 0; i < 3; i++) {
      if (Math.abs(posMin[i] - expect.posMin[i]) > 1e-5) {
        throw new Error(`posMin[${i}] = ${posMin[i]}, expected ${expect.posMin[i]}`);
      }
      if (Math.abs(posMax[i] - expect.posMax[i]) > 1e-5) {
        throw new Error(`posMax[${i}] = ${posMax[i]}, expected ${expect.posMax[i]}`);
      }
    }
    reportPass(
      `${label}: GLB POSITION min=[${posMin.map((v) => v.toFixed(3)).join(', ')}] ` +
        `max=[${posMax.map((v) => v.toFixed(3)).join(', ')}] m, ` +
        `pivot_offset_m=[${extras.pivot_offset_m.map((v) => v.toFixed(3)).join(', ')}]`,
    );
  } catch (err) {
    reportFail(label, err);
  }
}

// Default pivot (base-center). Export is now Y-up (−90°X baked at export time).
// X stays, new Y = old Z (height), new Z = −old Y. Model rests at Y=0.
await checkCubePivot('100 mm cube / base-center (default)', {}, {
  pivotMode: 'base-center',
  upAxis: 'y',
  posMin: [-0.05, 0, -0.05],
  posMax: [0.05, 0.1, 0.05],
});

// Explicit bbox-center: a symmetric cube is unchanged by the Y-up rotation.
await checkCubePivot('100 mm cube / bbox-center', { pivotMode: 'bbox-center' }, {
  pivotMode: 'bbox-center',
  upAxis: 'y',
  posMin: [-0.05, -0.05, -0.05],
  posMax: [0.05, 0.05, 0.05],
});

// Original: no translation, just meters scaling. After −90°X: new Y = old Z,
// new Z = −old Y → the cube spans [0..0.1, 0..0.1, −0.1..0].
await checkCubePivot('100 mm cube / original', { pivotMode: 'original' }, {
  pivotMode: 'original',
  upAxis: 'y',
  posMin: [0, 0, -0.1],
  posMax: [0.1, 0.1, 0],
});

// ---------------------------------------------------------------------------
// Rotation conformance: order of operations and snap composition.
//
// Tests the addendum that lets users reorient before export. The exported
// bbox must reflect: scale → rotate → recompute bbox → pivot. If the pivot
// is computed pre-rotation the model floats or sinks in AR.
// ---------------------------------------------------------------------------

// Flat plate: 100 mm wide on X, 100 mm wide on Y, 10 mm thin on Z. With
// a Z-up source, this represents a model "lying flat" — exactly the case
// the addendum was written for.
const plateBytes = await buildPlate3MF(100, 100, 10);

async function checkRotationCase(label, opts, expect) {
  try {
    const glb = await convertToGLB(plateBytes, opts);
    const { extras, posMin, posMax } = readGLBPositionInfo(glb);

    if (!extras) throw new Error('asset.extras missing');

    for (let i = 0; i < 3; i++) {
      if (Math.abs(posMin[i] - expect.posMin[i]) > 1e-4) {
        throw new Error(`posMin[${i}] = ${posMin[i]}, expected ${expect.posMin[i]}`);
      }
      if (Math.abs(posMax[i] - expect.posMax[i]) > 1e-4) {
        throw new Error(`posMax[${i}] = ${posMax[i]}, expected ${expect.posMax[i]}`);
      }
    }
    if (expect.eulerDeg) {
      const got = extras.applied_rotation_euler_deg;
      if (!got || got.length !== 3) throw new Error('applied_rotation_euler_deg missing');
      for (let i = 0; i < 3; i++) {
        if (Math.abs(got[i] - expect.eulerDeg[i]) > 1e-3) {
          throw new Error(`applied_rotation_euler_deg[${i}] = ${got[i]}, expected ${expect.eulerDeg[i]}`);
        }
      }
    }
    if (expect.quat) {
      const got = extras.applied_rotation_quat;
      if (!got || got.length !== 4) throw new Error('applied_rotation_quat missing');
      for (let i = 0; i < 4; i++) {
        if (Math.abs(got[i] - expect.quat[i]) > 1e-4) {
          throw new Error(`applied_rotation_quat[${i}] = ${got[i]}, expected ${expect.quat[i]}`);
        }
      }
    }
    reportPass(
      `${label}: bbox=[${posMin.map((v) => v.toFixed(3)).join(', ')}]..` +
        `[${posMax.map((v) => v.toFixed(3)).join(', ')}] m`,
    );
  } catch (err) {
    reportFail(label, err);
  }
}

// Identity rotation: flat plate (100×100×10 mm). Export is always Y-up (−90°X).
// After −90°X: new Y = old Z (height 10 mm), new Z = −old Y. Model rests at Y=0.
// extras carry Rx(−90°) — same as every other piece; no special isFlat branch.
await checkRotationCase('flat plate / no rotation (base-center)', {}, {
  posMin: [-0.05, 0, -0.05],
  posMax: [0.05, 0.01, 0.05],
  eulerDeg: [-90, 0, 0],
  quat: [-0.7071067811865476, 0, 0, 0.7071067811865476],
});

// +90°X user rotation in Z-up app: plate stands up (100 mm along Y in app).
// base-center puts Z-min at 0, then reorientCloneToYUp (−90°X) converts to Y-up.
// Net baked rotation = Rx(−90°) ∘ Rx(+90°) = identity → eulerDeg [0,0,0].
// Geometry: thin 10 mm on Z, tall 100 mm on Y.
await checkRotationCase('flat plate / +90 X (Y becomes up)', {
  rotationEulerDeg: [90, 0, 0],
}, {
  posMin: [-0.05, 0, -0.005],
  posMax: [0.05, 0.1, 0.005],
  eulerDeg: [0, 0, 0],
});

// Compose four +90° X snaps using the same world-space premultiply the UI
// uses, then export. Result must match identity within float tolerance —
// this is the "no drift" sanity check from the spec.
const fourSnaps = composeSnaps([
  ['x', 90],
  ['x', 90],
  ['x', 90],
  ['x', 90],
]);
await checkRotationCase('flat plate / 4 x +90 X composes to identity', {
  rotationQuat: fourSnaps,
}, {
  posMin: [-0.05, 0, -0.05],
  posMax: [0.05, 0.01, 0.05],
});

// ---------------------------------------------------------------------------
// Snapmaker U1 Full Spectrum: mixed-filament (virtual extruder) resolution.
//
// Virtual extruder ids count enabled + non-deleted rows only; field[4] is the
// share of component B (ratioA = (100 - mix_b) / 100); `r<k>/<wA>/<wB>` tokens
// override with explicit weights; blends use the FilamentMixer pigment model.
// ---------------------------------------------------------------------------

// Pigment-model anchors: navy + yellow -> green (not khaki), and self-mixes
// must round-trip exactly through the short-circuit.
try {
  const green = mixFilamentHex('#002185', '#FCD300', 0.5);
  if (green !== '#2F8D38') throw new Error(`navy+yellow @0.5 = ${green}, expected #2F8D38`);
  const self = mixFilamentHex('#FF00FF', '#FF00FF', 0.37);
  if (self !== '#FF00FF') throw new Error(`self-mix = ${self}, expected #FF00FF`);
  reportPass(`FilamentMixer anchors: navy+yellow=#2F8D38, self-mix exact`);
} catch (err) {
  reportFail('FilamentMixer anchors', err);
}

function findMix(filaments, index) {
  const f = filaments.find((s) => s.index === index);
  if (!f) throw new Error(`slot ${index} missing`);
  if (!f.mix) throw new Error(`slot ${index} has no mix`);
  return f;
}
function assertMix(filaments, index, a, b, ratioA) {
  const f = findMix(filaments, index);
  if (f.mix.sources[0] !== a || f.mix.sources[1] !== b) {
    throw new Error(`slot ${index} sources=(${f.mix.sources}) expected (${a},${b})`);
  }
  if (Math.abs(f.mix.ratioA - ratioA) > 1e-6) {
    throw new Error(`slot ${index} ratioA=${f.mix.ratioA} expected ${ratioA}`);
  }
}

const seaName = SAMPLES.find((n) => n.includes('sea'));
if (seaName) {
  try {
    const p = await parse3MF(await readFile(resolve('samples', seaName)));
    if (p.filaments.length !== 15) throw new Error(`slots=${p.filaments.length} expected 15`);
    assertMix(p.filaments, 5, 1, 2, 0.5);
    assertMix(p.filaments, 11, 1, 3, 0.35); // (1,3) @ mix_b 65
    assertMix(p.filaments, 12, 1, 2, 0.40); // (1,2) @ mix_b 60
    assertMix(p.filaments, 13, 3, 4, 0.90); // (3,4) @ mix_b 10
    assertMix(p.filaments, 14, 3, 1, 0.80); // r-token 0.8/0.2
    assertMix(p.filaments, 15, 3, 4, 0.80); // r-token 0.8/0.2
    const allowed = new Set([1, 2, 3, 5, 6, 7, 11, 12, 13, 14, 15]);
    const used = p.plates[0].filamentIndicesUsed;
    for (const i of used) if (!allowed.has(i)) throw new Error(`plate uses unexpected slot ${i}`);
    reportPass(`${seaName}: 15 slots, custom ratios + r-tokens resolved, plate used=[${used}]`);
  } catch (err) {
    reportFail(seaName, err);
  }
}

const parrotName = SAMPLES.find((n) => n.includes('U1') && !n.includes('sea'));
if (parrotName) {
  try {
    const p = await parse3MF(await readFile(resolve('samples', parrotName)));
    // 5 enabled rows + 4 base = 9 (the 6th row is enabled=0/d1 and consumes no id).
    if (p.filaments.length !== 9) throw new Error(`slots=${p.filaments.length} expected 9`);
    assertMix(p.filaments, 7, 1, 4, 0.5); // navy + yellow
    const c = findMix(p.filaments, 7).currentColor;
    const r = parseInt(c.slice(1, 3), 16);
    const g = parseInt(c.slice(3, 5), 16);
    const b = parseInt(c.slice(5, 7), 16);
    if (!(g > r && g > b)) throw new Error(`slot 7 = ${c} is not green-family (g must dominate)`);
    reportPass(`${parrotName}: 9 slots, slot 7 navy+yellow = ${c} (green-family)`);
  } catch (err) {
    reportFail(parrotName, err);
  }
}

// ---------------------------------------------------------------------------
// Plate counts on the Node path
//
// Vendors write Metadata/model_settings.config with undeclared namespace
// prefixes (slic3rpe:). @xmldom/xmldom rejects that where the browser
// DOMParser accepts it, and the parser used to swallow the error, so on Node
// every plate but the first silently disappeared. The parrot fixture is the
// one that carries such a prefix; it must report both of its plates, and
// converting the SECOND plate must work rather than throwing "Plate 2 not
// found". Fixtures absent from this checkout are skipped.
// ---------------------------------------------------------------------------

const EXPECTED_PLATES = [
  { match: (n) => n === 'kuwait.3mf', plates: 2 },
  { match: (n) => n === 'turkey.3mf', plates: 2 },
  { match: (n) => n === 'hijri-calendar.3mf', plates: 4 },
  { match: (n) => n === 'watchful-owl.3mf', plates: 1 },
  { match: (n) => n.includes('U1') && !n.includes('sea'), plates: 2 },
];

for (const { match, plates: expected } of EXPECTED_PLATES) {
  const name = SAMPLES.find(match);
  if (!name) continue;
  try {
    const buf = await readFile(resolve('samples', name));
    const parsed = await parse3MF(buf);
    if (parsed.plates.length !== expected) {
      throw new Error(`plates=${parsed.plates.length} expected ${expected}`);
    }
    // Converting the last plate proves plate selection works end to end, not
    // just that the count looks right.
    const lastId = parsed.plates[parsed.plates.length - 1].id;
    const glb = await convertToGLB(buf, { plateId: lastId });
    if (new DataView(glb.buffer, glb.byteOffset).getUint32(0, true) !== GLB_MAGIC) {
      throw new Error(`plate ${lastId} did not produce a GLB`);
    }
    reportPass(`${name}: ${expected} plate(s), plate ${lastId} converts`);
  } catch (err) {
    reportFail(`${name} plate count`, err);
  }
}

// ---------------------------------------------------------------------------
// G-code → as-printed model
//
// A sliced .gcode becomes geometry built from the toolpath (a bead swept along
// every extruding move). Checks:
//   - detection: every 3MF fixture is NOT G-code, G-code text is
//   - a real PrusaSlicer fixture (arc-fitted): size, sourceKind, welded GLB
//   - a synthetic Orca/Bambu-style multi-tool file: tool changes (and Bambu's
//     T1000 service code), filament colours, relative E after G90, G3 arcs,
//     ironing and prime tower dropped by default
// ---------------------------------------------------------------------------

try {
  for (const name of SAMPLES) {
    if (await isGcodeFile(await readFile(resolve('samples', name)))) {
      throw new Error(`${name} detected as G-code`);
    }
  }
  if (!(await isGcodeFile(new TextEncoder().encode('; generated by test\nG90\nM83\nG1 X1 Y1 E1\n')))) {
    throw new Error('G-code text not detected');
  }
  reportPass(`G-code detection: ${SAMPLES.length} 3MF fixtures are not G-code, G-code text is`);
} catch (err) {
  reportFail('G-code detection', err);
}

try {
  const buf = await readFile(resolve('samples', 'vase-prusaslicer.gcode'));
  const parsed = await parseGcode(buf);
  if (parsed.sourceKind !== 'gcode') throw new Error(`sourceKind=${parsed.sourceKind}`);
  if (parsed.plates.length !== 1) throw new Error(`plates=${parsed.plates.length}`);
  const chunks = parsed.plates[0].meshChunks;
  const faces = chunks.reduce((n, c) => n + c.faceCount, 0);
  if (faces < 10000) throw new Error(`only ${faces} faces`);
  if (!chunks.every((c) => c.smoothShaded && c.indices && c.indices.length === c.faceCount * 3)) {
    throw new Error('chunks must be smooth-shaded, indexed, faceCount*3 indices');
  }
  if (faces !== 149124) throw new Error(`vase swept to ${faces} faces, expected 149124 (full detail, no budget)`);
  // A tight budget must step the fidelity down, and say so.
  const reduced = await parseGcode(buf, { faceBudget: 50000 });
  const rFaces = reduced.plates[0].meshChunks.reduce((n, c) => n + c.faceCount, 0);
  if (!(rFaces < faces) || !reduced.printInfo?.reducedDetail) {
    throw new Error(`faceBudget did not reduce (${rFaces} faces, note=${reduced.printInfo?.reducedDetail})`);
  }
  if (!parsed.gcodeSource?.[0]?.segments?.count) throw new Error('gcodeSource segments missing');
  const glb = await convertToGLB(buf);
  const { extras, json } = readGLBJson(glb);
  const prims = json.meshes.flatMap((m) => m.primitives);
  if (!prims.every((p) => p.indices != null)) throw new Error('bead meshes should be welded (indexed) in the GLB');
  const h = extras.dimensions_mm.y; // Y-up: height of the vase
  if (h < 23.5 || h > 24.5) throw new Error(`height ${h} mm, expected ~24 mm (60 mm vase at 40%)`);
  reportPass(`vase-prusaslicer.gcode: ${faces.toLocaleString()} faces, ${h.toFixed(1)} mm tall, welded GLB`);
} catch (err) {
  reportFail('vase-prusaslicer.gcode', err);
}

// ---------------------------------------------------------------------------
// Binary G-code (.bgcode)
//
//   - a synthetic file built here (no fixture): CRC32 on, a Deflate slicer
//     block, a MeatPack no-spaces G-code block, a PNG-flagged thumbnail block;
//     must decode to text readGcode reads (space-free "G1X10Y5E.5" included),
//     and a flipped byte must be refused
//   - real Prusa files, when present (not committed): samples/bgcode/*.bgcode,
//     or the folder in PRINTPROOF_BGCODE_FIXTURES
// ---------------------------------------------------------------------------

function bgBlock(type, comp, params, data, rawLen = data.length, withCrc = true) {
  const head = Buffer.alloc(comp ? 12 : 8);
  head.writeUInt16LE(type, 0);
  head.writeUInt16LE(comp, 2);
  head.writeUInt32LE(rawLen, 4);
  if (comp) head.writeUInt32LE(data.length, 8);
  const body = Buffer.concat([head, Buffer.from(params), Buffer.from(data)]);
  if (!withCrc) return body;
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(body), 0);
  return Buffer.concat([body, crc]);
}

// MeatPack with the no-spaces mode on: spaces dropped, "0123456789.\nGX" packed, the rest escaped.
function meatpackNoSpaces(text) {
  const table = '0123456789. \nGX';
  const items = [];
  for (const ch of text.replace(/ /g, '')) {
    const n = table.indexOf(ch);
    items.push(n >= 0 && ch !== ' ' ? { n } : { n: 15, lit: ch.charCodeAt(0) });
  }
  const out = [0xff, 0xff, 251, 0xff, 0xff, 247];
  for (let i = 0; i < items.length; i += 2) {
    const a = items[i];
    const b = items[i + 1] ?? { n: 12 }; // pad an odd count with a newline
    out.push((b.n << 4) | a.n);
    if (a.lit !== undefined) out.push(a.lit);
    if (b.lit !== undefined) out.push(b.lit);
  }
  return Buffer.from(out);
}

function syntheticBgcode() {
  const file = Buffer.from('GCDE');
  const hdr = Buffer.alloc(6);
  hdr.writeUInt32LE(1, 0);
  hdr.writeUInt16LE(1, 4); // CRC32
  const printer = Buffer.from('printer_model=TEST\nnozzle_diameter=0.4\nlayer_height=0.2\n');
  const print = Buffer.from('estimated printing time (normal mode)=1m 2s\n');
  const slicerIni = Buffer.from('filament_colour=#112233;#445566\nfilament_diameter=1.75;1.75\n');
  const lines = ['G90', 'M83', 'G1 X10 Y10 Z0.2 F3000', 'G1 X20 Y10 E.5 F1800', 'G1 X20 Y20 E.5', 'G1 X10 Y20 E.5', 'T1', 'G1 X10 Y10 E.5'];
  const gcode = meatpackNoSpaces(lines.join('\n') + '\n');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const thumbParams = Buffer.alloc(6);
  thumbParams.writeUInt16LE(0, 0); // PNG
  thumbParams.writeUInt16LE(8, 2);
  thumbParams.writeUInt16LE(8, 4);
  return Buffer.concat([
    file, hdr,
    bgBlock(0, 0, [0, 0], Buffer.from('Producer=Synthetic 1.0\nProduced on=2026-01-01 at 00:00:00 UTC\n')),
    bgBlock(3, 0, [0, 0], printer),
    bgBlock(5, 0, thumbParams, png),
    bgBlock(4, 0, [0, 0], print),
    bgBlock(2, 1, [0, 0], deflateSync(slicerIni), slicerIni.length),
    bgBlock(1, 0, [1, 0], gcode, gcode.length),
  ]);
}

try {
  const bin = new Uint8Array(syntheticBgcode());
  if (!(await isGcodeFile(bin))) throw new Error('.bgcode not detected as G-code');
  const dec = await readBgcode(bin);
  if (!dec.text.includes('G1 X20 Y10 E.5 F1800')) throw new Error('G-code text did not come back with its spaces');
  if (!dec.text.includes('; generated by Synthetic 1.0 on 2026-01-01')) throw new Error('producer line missing');
  if (dec.thumbnails.length !== 1 || dec.thumbnails[0].format !== 'png' || dec.thumbnails[0].width !== 8) {
    throw new Error('thumbnail not read');
  }
  const parsed = await parseGcode(bin);
  const seg = parsed.gcodeSource?.[0]?.segments;
  if (!seg || seg.count !== 4) throw new Error(`expected 4 extruding moves, got ${seg?.count}`);
  if (parsed.filaments.length < 2 || parsed.filaments[0].originalColor !== '#112233') {
    throw new Error(`filament colours ${JSON.stringify(parsed.filaments.map((f) => f.originalColor))}`);
  }
  if (parsed.printInfo?.estimatedTime !== '1m 2s') throw new Error(`time ${parsed.printInfo?.estimatedTime}`);
  const bad = new Uint8Array(bin);
  bad[bad.length - 8] ^= 0x01;
  let refused = false;
  try { await readBgcode(bad); } catch { refused = true; }
  if (!refused) throw new Error('a damaged block passed its checksum');
  reportPass('bgcode (synthetic): MeatPack no-spaces + Deflate + CRC32 decode, parse, damage refused');
} catch (err) {
  reportFail('bgcode (synthetic)', err);
}

// Malformed .bgcode must fail fast with a plain message (no multi-gigabyte allocation, no hang).
try {
  const fileHead = (cksType) => {
    const h = Buffer.alloc(6);
    h.writeUInt32LE(1, 0);
    h.writeUInt16LE(cksType, 4);
    return Buffer.concat([Buffer.from('GCDE'), h]);
  };
  const okMeta = (crc) => [
    bgBlock(0, 0, [0, 0], Buffer.from('Producer=T\nProduced on=D\n'), undefined, crc),
    bgBlock(3, 0, [0, 0], Buffer.from('a=b\n'), undefined, crc),
  ];
  const good = syntheticBgcode();
  const cases = [
    ['huge Heatshrink size, no checksum', Buffer.concat([fileHead(0), ...okMeta(false), bgBlock(1, 3, [2, 0], Buffer.from([1, 2, 3, 4]), 0xfffffff0, false)]), /corrupt \(impossible size\)/],
    ['huge Deflate size', Buffer.concat([fileHead(1), ...okMeta(true), bgBlock(2, 1, [0, 0], deflateSync(Buffer.from('a=b\n')), 0x7fffffff)]), /corrupt \(impossible size\)/],
    ['huge size within the ratio, over the block cap', Buffer.concat([fileHead(0), ...okMeta(false), bgBlock(1, 3, [2, 0], Buffer.alloc(0x500000), 0x2000000, false)]), /corrupt \(impossible size\)/],
    ['uncompressed size past the end of file', Buffer.concat([fileHead(0), ...okMeta(false), bgBlock(1, 0, [0, 0], Buffer.from('G1 X1\n'), 0x7ffffff0, false)]), /cut off/],
    ['truncated file', good.subarray(0, good.length - 30), /cut off/],
    ['unknown compression', Buffer.concat([fileHead(0), ...okMeta(false), bgBlock(1, 9, [0, 0], Buffer.from([1, 2, 3, 4]), 8, false)]), /unknown compression/],
    ['damaged Deflate data', Buffer.concat([fileHead(1), ...okMeta(true), bgBlock(2, 1, [0, 0], Buffer.from('78 9c ff ff ff ff ff ff'.split(' ').map((h) => parseInt(h, 16))), 4)]), /cannot inflate/],
    ['Deflate data longer than declared', Buffer.concat([fileHead(1), ...okMeta(true), bgBlock(2, 1, [0, 0], deflateSync(Buffer.alloc(1000, 97)), 10)]), /cannot inflate/],
    ['unknown G-code encoding', Buffer.concat([fileHead(1), ...okMeta(true), bgBlock(1, 0, [7, 0], Buffer.from('G1 X1\n'))]), /encoding 7/],
  ];
  for (const [label, buf, re] of cases) {
    const t0 = Date.now();
    let msg = '';
    try { await readBgcode(new Uint8Array(buf)); } catch (e) { msg = e.message; }
    if (!re.test(msg)) throw new Error(`${label}: expected ${re}, got "${msg}"`);
    if (Date.now() - t0 > 2000) throw new Error(`${label}: took ${Date.now() - t0} ms`);
  }
  // A block type from a newer revision is skipped; word letters outside the set the encoder strips stay put.
  const parts = [fileHead(1), ...okMeta(true), bgBlock(9, 0, [0, 0], Buffer.from('future')),
    bgBlock(1, 0, [1, 0], meatpackNoSpaces('G1 X10 Y10B5D2\nG1 X20 E.5\n'))];
  const out = await readBgcode(new Uint8Array(Buffer.concat(parts)));
  if (!out.text.includes('G1 X10 Y10B5D2\n') || !out.text.includes('G1 X20 E.5\n')) {
    throw new Error(`skip/word-letter case decoded as ${JSON.stringify(out.text.slice(-60))}`);
  }
  reportPass(`bgcode (malformed): ${cases.length} bad files refused fast with a clear message; unknown block type skipped`);
} catch (err) {
  reportFail('bgcode (malformed)', err);
}

{
  const dir = process.env.PRINTPROOF_BGCODE_FIXTURES || resolve('samples', 'bgcode');
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.bgcode')) : [];
  if (!files.length) {
    console.log(`  SKIP bgcode fixtures (none in ${dir}; they are not committed)`);
  }
  for (const name of files) {
    try {
      const buf = await readFile(resolve(dir, name));
      const parsed = await parseGcode(buf);
      const seg = parsed.gcodeSource?.[0]?.segments;
      if (!seg?.count) throw new Error('no extruding moves');
      if (!parsed.printInfo?.layers) throw new Error('no layers');
      if (!parsed.plates[0].meshChunks.length) throw new Error('no geometry');
      reportPass(`${name}: ${seg.count.toLocaleString()} moves, ${parsed.printInfo.layers} layers, ${parsed.plates[0].meshChunks.length} chunks`);
    } catch (err) {
      reportFail(name, err);
    }
  }
}

try {
  const text = syntheticMultiToolGcode();
  const parsed = await parseGcode(new TextEncoder().encode(text));
  const cols = parsed.filaments.map((f) => f.originalColor).join(',');
  if (cols !== '#000000,#FD0304') throw new Error(`filaments ${cols}, expected #000000,#FD0304 (T1000 must not add a slot)`);
  const used = parsed.plates[0].filamentIndicesUsed.join(',');
  if (used !== '1,2') throw new Error(`plate uses ${used}, expected 1,2`);
  const byFil = Object.fromEntries(parsed.plates[0].meshChunks.map((c) => [c.filamentIndex, c]));
  const bbox = (c) => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < c.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], c.positions[i + k]);
        hi[k] = Math.max(hi[k], c.positions[i + k]);
      }
    }
    return { lo, hi };
  };
  const outer = bbox(byFil[1]);
  // 20 mm square walls, 0.45 mm wide: outside edge 20.45 mm; 5 layers of 0.2 mm.
  const w = outer.hi[0] - outer.lo[0];
  if (Math.abs(w - 20.45) > 0.1) throw new Error(`outer square ${w.toFixed(3)} mm wide, expected ~20.45`);
  if (Math.abs(outer.hi[2] - 1.0) > 1e-3 || Math.abs(outer.lo[2]) > 1e-3) {
    throw new Error(`Z range ${outer.lo[2]}..${outer.hi[2]}, expected 0..1 mm`);
  }
  // The red arc (G3, centre 100,100, r 5) stays on its circle: bead centre within r ± w/2.
  const red = bbox(byFil[2]);
  const rw = (red.hi[0] - red.lo[0]) / 2;
  if (Math.abs(rw - (5 + 0.225)) > 0.05) throw new Error(`arc radius+half width ${rw.toFixed(3)}, expected ~5.225`);
  // Ironing and the prime tower are dropped by default, kept on request.
  const withIroning = await parseGcode(new TextEncoder().encode(text), { ironing: true });
  const f0 = parsed.plates[0].meshChunks.reduce((n, c) => n + c.faceCount, 0);
  const f1 = withIroning.plates[0].meshChunks.reduce((n, c) => n + c.faceCount, 0);
  if (!(f1 > f0)) throw new Error('ironing option did not add the ironing pass');
  if (red.hi[0] > 120) throw new Error('prime tower geometry leaked into the model');
  reportPass('synthetic Orca-style G-code: tools, colours, relative E after G90, G3 arc, ironing/prime tower culled');
} catch (err) {
  reportFail('synthetic multi-tool G-code', err);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail === 0 ? 0 : 1);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal 3MF archive in memory containing one cubic mesh of the
 * given side length. unit="millimeter" is explicit so the unit parser path
 * is exercised end to end.
 */
async function buildCube3MF(sideMm) {
  const s = sideMm;
  const vertices = [
    [0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0],
    [0, 0, s], [s, 0, s], [s, s, s], [0, s, s],
  ];
  // Two triangles per face, outward winding.
  const triangles = [
    [0, 2, 1], [0, 3, 2], // bottom -Z
    [4, 5, 6], [4, 6, 7], // top +Z
    [0, 1, 5], [0, 5, 4], // front -Y
    [2, 3, 7], [2, 7, 6], // back +Y
    [1, 2, 6], [1, 6, 5], // right +X
    [0, 4, 7], [0, 7, 3], // left -X
  ];
  const vXml = vertices.map(([x, y, z]) => `      <vertex x="${x}" y="${y}" z="${z}"/>`).join('\n');
  const tXml = triangles.map(([a, b, c]) => `      <triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('\n');

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model">
      <mesh>
        <vertices>
${vXml}
        </vertices>
        <triangles>
${tXml}
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1"/>
  </build>
</model>
`;
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml);
  zip.file('_rels/.rels', relsXml);
  zip.file('3D/3dmodel.model', modelXml);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/**
 * Build a minimal cuboid 3MF with arbitrary X/Y/Z side lengths (mm). Used
 * to test rotation: a non-cubic plate makes axis swaps observable in the
 * exported bbox.
 */
async function buildPlate3MF(sx, sy, sz) {
  const vertices = [
    [0, 0, 0], [sx, 0, 0], [sx, sy, 0], [0, sy, 0],
    [0, 0, sz], [sx, 0, sz], [sx, sy, sz], [0, sy, sz],
  ];
  const triangles = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [2, 3, 7], [2, 7, 6],
    [1, 2, 6], [1, 6, 5],
    [0, 4, 7], [0, 7, 3],
  ];
  const vXml = vertices.map(([x, y, z]) => `      <vertex x="${x}" y="${y}" z="${z}"/>`).join('\n');
  const tXml = triangles.map(([a, b, c]) => `      <triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('\n');

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model">
      <mesh>
        <vertices>
${vXml}
        </vertices>
        <triangles>
${tXml}
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1"/>
  </build>
</model>
`;
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>
`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml);
  zip.file('_rels/.rels', relsXml);
  zip.file('3D/3dmodel.model', modelXml);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/**
 * Mirror of the UI's world-space snap composition: each (axis, deg) is
 * left-multiplied into the accumulating quaternion. Returns [x, y, z, w]
 * so it can be passed straight to convertToGLB({ rotationQuat }).
 */
function composeSnaps(steps) {
  const RAD = Math.PI / 180;
  let q = [0, 0, 0, 1];
  const axes = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
  for (const [axis, deg] of steps) {
    const a = axes[axis];
    const h = (deg * RAD) / 2;
    const s = Math.sin(h);
    const dx = a[0] * s, dy = a[1] * s, dz = a[2] * s, dw = Math.cos(h);
    // delta * q (Hamilton product, left-multiply).
    const x = dw * q[0] + dx * q[3] + dy * q[2] - dz * q[1];
    const y = dw * q[1] - dx * q[2] + dy * q[3] + dz * q[0];
    const z = dw * q[2] + dx * q[1] - dy * q[0] + dz * q[3];
    const w = dw * q[3] - dx * q[0] - dy * q[1] - dz * q[2];
    const len = Math.hypot(x, y, z, w) || 1;
    q = [x / len, y / len, z / len, w / len];
  }
  return q;
}

/**
 * Parse a GLB enough to read asset.extras and the first POSITION accessor's
 * min/max. We only need the JSON chunk; the binary chunk is ignored.
 */
function readGLBPositionInfo(glb) {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error('not a GLB');
  if (view.getUint32(4, true) !== 2) throw new Error('GLB version != 2');
  const totalLen = view.getUint32(8, true);
  if (totalLen !== glb.byteLength) throw new Error(`GLB total length mismatch ${totalLen} vs ${glb.byteLength}`);

  // Chunk 0: JSON
  const jsonLen = view.getUint32(12, true);
  const jsonType = view.getUint32(16, true);
  if (jsonType !== 0x4e4f534a) throw new Error('expected JSON chunk first');
  const jsonBytes = new Uint8Array(glb.buffer, glb.byteOffset + 20, jsonLen);
  const json = JSON.parse(new TextDecoder().decode(jsonBytes));

  let posMin = null;
  let posMax = null;
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const accIdx = prim.attributes?.POSITION;
      if (accIdx == null) continue;
      const acc = json.accessors[accIdx];
      if (acc?.min && acc?.max) {
        posMin = acc.min;
        posMax = acc.max;
        break;
      }
    }
    if (posMin) break;
  }
  if (!posMin) throw new Error('no POSITION accessor with min/max found');

  return { extras: json.asset?.extras ?? null, posMin, posMax };
}


/** Read the JSON chunk and asset.extras of a GLB. */
function readGLBJson(glb) {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error('not a GLB');
  const len = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len)));
  return { json, extras: json.asset?.extras ?? {} };
}

/**
 * A tiny two-tool print in Orca/Bambu style: a 20 mm black square (outer wall)
 * on 5 layers, a red circle printed with one G3 arc, an ironing pass, a prime
 * tower far off to the side, and Bambu's T1000 service tool code at the start.
 * Relative E (M83) is set before G90, which must not reset it.
 */
function syntheticMultiToolGcode() {
  const L = [
    '; HEADER_BLOCK_START',
    '; generated by synthetic test (OrcaSlicer style)',
    '; HEADER_BLOCK_END',
    '; filament_colour = #000000;#FD0304',
    '; filament_diameter = 1.75,1.75',
    'M83',
    'G90',
    'T1000',
    'G1 X90 Y90 Z0.2 F3000',
  ];
  // E for a 0.45 x 0.2 mm bead: area = (w - h) h + pi (h/2)^2
  const area = (0.45 - 0.2) * 0.2 + Math.PI * 0.01;
  const e = (len) => ((len * area) / (Math.PI * 0.875 * 0.875)).toFixed(5);
  for (let layer = 1; layer <= 5; layer++) {
    const z = (layer * 0.2).toFixed(2);
    L.push(`; CHANGE_LAYER`, `; Z_HEIGHT: ${z}`, `; LAYER_HEIGHT: 0.2`);
    L.push('T0', `G1 X90 Y90 Z${z}`, '; FEATURE: Outer wall', '; LINE_WIDTH: 0.45');
    L.push(`G1 X110 Y90 E${e(20)}`, `G1 X110 Y110 E${e(20)}`, `G1 X90 Y110 E${e(20)}`, `G1 X90 Y90 E${e(20)}`);
    L.push('T1', '; FEATURE: Outer wall', `G1 X105 Y100`, `G3 X105 Y100 I-5 J0 E${e(2 * Math.PI * 5)}`);
    L.push('; FEATURE: Prime tower', `G1 X150 Y150`, `G1 X160 Y150 E${e(10)}`);
  }
  L.push('; FEATURE: Ironing', 'G1 X91 Y91', `G1 X109 Y91 E0.01`, `G1 X109 Y109 E0.01`);
  return L.join('\n') + '\n';
}
