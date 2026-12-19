/** A filament color slot (e.g. Filament 1 = #FFF144) */
export interface FilamentSlot {
  index: number;         // 1-based filament index
  originalColor: string; // hex from project settings
  currentColor: string;  // user-selected hex
  /**
   * Present only for Snapmaker U1 virtual "mixed" filaments. The U1's
   * multi-color tool blends two base filaments to make extra colors; such a
   * slot's color is DERIVED from its two sources, not edited directly.
   */
  mix?: {
    sources: [number, number]; // 1-based base filament indices (A, B)
    ratioA: number;            // fraction of source A in [0, 1]
  };
  /**
   * Mix slot only: the user set the main color directly, so the slot no longer
   * follows the blend of its sources and the submains are inert ("locked").
   * Cleared by `relinkMixedFilament` or a global reset.
   */
  mixOverridden?: boolean;
}

/** A single mesh chunk: geometry + its assigned filament */
export interface MeshChunk {
  name: string;
  filamentIndex: number; // 1-based
  positions: Float32Array;
  normals: Float32Array;
  faceCount: number;
  /**
   * Normals are smooth (shared by neighbouring faces), as in the beads built
   * from G-code. Exporters weld such chunks into indexed geometry, which is
   * several times smaller; flat-shaded 3MF chunks are left as they are.
   */
  smoothShaded?: boolean;
  /**
   * Triangle indices into positions/normals (three corners per face). Set for
   * the indexed beads built from G-code; absent for the non-indexed 3MF soup.
   */
  indices?: Uint32Array;
}

/** A plate containing multiple mesh chunks */
export interface Plate {
  id: number;
  name: string;
  thumbnailUrl: string | null; // data URL for plate thumbnail
  meshChunks: MeshChunk[];
  filamentIndicesUsed: number[]; // which filaments appear on this plate
}

/** Bounding-box dimensions of a plate in physical units. */
export interface Dimensions {
  mm: { x: number; y: number; z: number };
  m: { x: number; y: number; z: number };
  bboxMinM: [number, number, number];
  bboxMaxM: [number, number, number];
}

/** The 3MF <model unit="..."> values. */
export type SourceUnit = 'micron' | 'millimeter' | 'centimeter' | 'inch' | 'foot' | 'meter';

/** Conversion factor for each legal 3MF unit. */
export const UNIT_TO_METERS: Record<SourceUnit, number> = {
  micron: 1e-6,
  millimeter: 1e-3,
  centimeter: 1e-2,
  inch: 0.0254,
  foot: 0.3048,
  meter: 1,
};

/** Full parse result */
export interface ParseResult {
  plates: Plate[];
  filaments: FilamentSlot[];
  /** Unit declared on the root <model> element. Defaults to 'millimeter'. */
  sourceUnit: SourceUnit;
  /** Meters-per-source-unit conversion factor for the parsed file. */
  unitToMeters: number;
  /**
   * What the geometry was built from: the design mesh of a `.3mf` (default),
   * or the toolpath of sliced G-code (the as-printed model). 3MF write-back
   * only applies to '3mf'.
   */
  sourceKind?: '3mf' | 'gcode';
  /** G-code sources: what the slicer wrote about the print (first plate), for display. */
  printInfo?: {
    slicer?: string;
    nozzleMm?: number;
    layerHeightMm?: number;
    layers?: number;
    estimatedTime?: string;
    /** The file was Prusa binary G-code (.bgcode). */
    binary?: boolean;
    /**
     * Set when a face budget reduced the on-screen bead detail, e.g.
     * "reduced detail (0.05 mm, 4-sided beads)". Export re-sweeps at full
     * detail from `gcodeSource`.
     */
    reducedDetail?: string;
  };
  /**
   * G-code sources only: the extrusion segments each plate was swept from,
   * kept so export can re-sweep at full detail when the viewer was reduced.
   */
  gcodeSource?: { plateId: number; segments: import('../lib/gcode/readGcode.js').Segments; filamentDiameter: number }[];
}

/**
 * Pivot mode for export. The pivot is the point in the model that lands at
 * the glTF/USDZ origin (0,0,0). AR runtimes place the origin onto the
 * detected surface and rotate around it, so the pivot controls how the model
 * sits and spins in AR.
 *
 *  - `base-center`: center the two non-up axes and put the up-axis MIN at
 *    zero. Default and best for AR floor placement.
 *  - `bbox-center`: geometric center of the axis-aligned bounding box at the
 *    origin.
 *  - `centroid`: area-weighted centroid at the origin.
 *  - `original`: keep the source 3MF origin (no translation beyond the
 *    unit-to-meters scale).
 *  - `custom`: arbitrary X/Y/Z translation entered by the user.
 */
export type PivotMode = 'base-center' | 'bbox-center' | 'centroid' | 'original' | 'custom';

/**
 * User-applied orientation captured as a unit quaternion [x, y, z, w].
 * Identity is [0, 0, 0, 1].
 *
 * This is the rotation that gets baked into the exported geometry (positions
 * + normals) BEFORE the pivot translation, so the rotated bbox is what the
 * base-center pivot rests on the AR floor.
 */
export type RotationQuat = [number, number, number, number];
