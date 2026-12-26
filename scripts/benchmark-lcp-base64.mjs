import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deflateSync, gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const distLibDir = resolve(repoRoot, 'dist-library');
const pkgJson = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));

function round(value, digits = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

// Nearest-rank percentiles, matching the repository benchmark convention.
function summarize(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const q = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return {
    n: sorted.length,
    medianMs: round(q(0.5)),
    p50Ms: round(q(0.5)),
    p95Ms: round(q(0.95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted.at(-1)),
  };
}

function summarizeCount(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const q = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return { n: sorted.length, median: q(0.5), p50: q(0.5), p95: q(0.95), min: sorted[0], max: sorted.at(-1) };
}

function toKiB(bytes) {
  return Number((bytes / 1024).toFixed(2));
}

// Read budget constants straight from src/contracts/limits.ts so limits are
// never duplicated or guessed in benchmark code.
async function readContractLimits() {
  const text = await readFile(resolve(repoRoot, 'src/contracts/limits.ts'), 'utf8');
  const names = [
    'MAX_LOCAL_DOCUMENT_LENGTH',
    'MAX_INLINE_IMAGE_BYTES',
    'MAX_INLINE_TOTAL_BYTES',
    'DEFAULT_MAX_LOCAL_SYNTAX_NODES',
    'MAX_LOCAL_STRING_LENGTH',
  ];
  const out = {};
  for (const name of names) {
    const match = new RegExp(`export const ${name}\\s*=\\s*([^;]+);`).exec(text);
    assert.ok(match, `Missing ${name} in src/contracts/limits.ts`);
    const expr = match[1].replaceAll('_', '').trim();
    assert.ok(/^[\d\s*+/().-]+$/.test(expr), `Unexpected expression for ${name}: ${match[1]}`);
    const value = Function(`"use strict"; return (${expr});`)();
    assert.ok(Number.isSafeInteger(value) && value > 0, `Invalid limit ${name}`);
    out[name] = value;
  }
  return out;
}

const LIMITS = await readContractLimits();
// Mirror src/compiler/core/syntax/inline-images.ts constants:
// REFERENCE_PREFIX = 'rhm-image:' and MAX_SOURCE leaves room for max-total payload.
const REFERENCE_PREFIX = 'rhm-image:';
const MAX_SOURCE_CHARS = LIMITS.MAX_LOCAL_DOCUMENT_LENGTH * 2
  + Math.ceil((LIMITS.MAX_INLINE_TOTAL_BYTES + LIMITS.MAX_INLINE_IMAGE_BYTES) / 3) * 4;
// Publicly documented / code-verified presentation and transport thresholds:
// render-nodes.tsx: InlineImagePreview when inlineImageBlobs && src.length >= 64 * 1024.
// image-view.tsx: IntersectionObserver rootMargin '400px'.
// worker-handler-core.ts: sourceOmitted when reuseSource && state.source.length > 100_000.
const BLOB_SRC_LENGTH_THRESHOLD = 64 * 1024;
const WORKER_REUSE_SOURCE_MIN_CHARS_EXCLUSIVE = 100_000;

// CRC32 and PNG encoder producing valid, browser-decodable PNG files of exact byte size.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

// Produces an RGB PNG whose file length (and therefore decoded Base64 byte size)
// equals targetBytes exactly: compressed gradient IDAT plus a spec-valid tEXt
// ancillary padding chunk sized to the byte. A valid PNG starts with iVBORw0KGgo
// in Base64, satisfying render-nodes.tsx inlineImageSource signature checks.
function makePngOfExactBytes(targetBytes, width, height, seed = 7) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2: truecolor RGB
  // Sub-filtered non-wrapping monotonic gradient compresses to a few KiB IDAT so
  // tEXt ancillary chunks can pad any scenario down to exact target byte size.
  const bpp = 3;
  const stride = 1 + width * bpp;
  const raw = Buffer.alloc(stride * height);
  const blueSlope = 120 + (seed % 40);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 1; // PNG filter type Sub (left neighbor, bpp = 3)
    const cur = [0, 0, 0];
    const prev = [0, 0, 0];
    for (let x = 0; x < width; x += 1) {
      cur[0] = Math.floor((x * 200) / Math.max(1, width - 1));
      cur[1] = Math.floor((y * 200) / Math.max(1, height - 1));
      cur[2] = Math.floor(((x + y) * blueSlope) / Math.max(1, width + height));
      for (let c = 0; c < 3; c += 1) {
        raw[row + 1 + x * 3 + c] = (cur[c] - (x > 0 ? prev[c] : 0)) & 0xff;
        prev[c] = cur[c];
      }
    }
  }
  const idat = deflateSync(raw, { level: 9 });
  const fixedBytes = signature.length + (12 + ihdr.length) + (12 + idat.length) + (12 + 0);
  const padTotal = targetBytes - fixedBytes;
  assert.ok(padTotal >= 20, `Insufficient tEXt room (${padTotal} B) for ${targetBytes} B PNG at ${width}x${height}`);
  const textData = Buffer.alloc(padTotal - 12, 65 + (seed % 20));
  Buffer.from('Comment\0', 'latin1').copy(textData, 0);
  const png = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', textData),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  assert.equal(png.length, targetBytes, 'PNG byte length must equal target exactly');
  assert.ok(png.toString('base64').startsWith('iVBORw0KGgo'), 'PNG Base64 signature check');
  return png;
}

const pngCache = new Map();
function pngDataUrl(spec) {
  const key = `${spec.bytes}:${spec.width}:${spec.height}:${spec.seed ?? 7}`;
  let png = pngCache.get(key);
  if (!png) {
    png = makePngOfExactBytes(spec.bytes, spec.width, spec.height, spec.seed ?? 7);
    pngCache.set(key, png);
  }
  return { dataUrl: 'data:image/png;base64,' + png.toString('base64'), decodedBytes: png.length };
}

function makeProseSequence(paragraphCount) {
  const blocks = [
    '<number bind="offset" label="Offset" initial="1" min="0" max="50">',
    '# Inline Base64 benchmark',
    'Interactive value: {{ offset * 10 + 2 }}.',
    'Opening paragraph introduces the shared prose fixture with stable words and spacing for comparable text layout.',
  ];
  for (let i = 1; i < paragraphCount; i += 1) {
    if (i % 10 === 0) blocks.push(`## Measurement section ${Math.floor(i / 10) + 1}`);
    blocks.push(
      `Prose paragraph ${i} of the shared fixture keeps deterministic wording, sentence rhythm and **emphasis** so image placement is the primary variable.`,
    );
  }
  blocks.push(`Final verification paragraph ${paragraphCount} closes the shared prose fixture.`);
  return blocks;
}

function findFarFromImagesOffset(source, imageRanges) {
  const boundaries = [];
  for (let idx = source.indexOf('\n\n'); idx !== -1; idx = source.indexOf('\n\n', idx + 2)) {
    boundaries.push(idx);
  }
  if (!boundaries.length) return source.length;
  if (!imageRanges.length) {
    const mid = Math.floor(source.length / 2);
    const after = source.indexOf('\n\n## ', mid);
    if (after !== -1 && after < source.length * 0.85) return after;
    return source.slice(0, mid).lastIndexOf('\n\n## ') || boundaries[Math.floor(boundaries.length / 2)];
  }
  let best = boundaries[0];
  let bestDist = -1;
  for (const b of boundaries) {
    let minDist = Infinity;
    for (const r of imageRanges) minDist = Math.min(minDist, Math.abs(b - r.start), Math.abs(b - r.end));
    if (minDist > bestDist) {
      bestDist = minDist;
      best = b;
    }
  }
  return best;
}

const BASE_PARAGRAPHS = 60;
const baseBlocks = makeProseSequence(BASE_PARAGRAPHS);
const belowFoldAnchorBlock = Math.floor(baseBlocks.length * 0.85);

// Insert Markdown images into the shared prose sequence by base-block index.
function composeWithImages(insertions) {
  const sorted = [...insertions].sort((a, b) => a.afterBlock - b.afterBlock);
  const out = [];
  let insIdx = 0;
  for (let i = 0; i < baseBlocks.length; i += 1) {
    out.push(baseBlocks[i]);
    while (insIdx < sorted.length && sorted[insIdx].afterBlock === i) {
      out.push(sorted[insIdx].markdown);
      insIdx += 1;
    }
  }
  while (insIdx < sorted.length) {
    out.push(sorted[insIdx].markdown);
    insIdx += 1;
  }
  return out.join('\n\n');
}

function makeImageInsertion(afterBlock, alt, bytes, width, height, seed) {
  const { dataUrl, decodedBytes } = pngDataUrl({ bytes, width, height, seed });
  const markdown = `![${alt}](${dataUrl})`;
  return {
    afterBlock,
    markdown,
    alt,
    width,
    height,
    decodedBytes,
    dataUrlLength: dataUrl.length,
    dataUrl,
  };
}

function buildScenarioSource({ imageInsertions = [], paragraphBlocks = baseBlocks } = {}) {
  // Rebuild using paragraphBlocks if custom base sequence was supplied.
  if (paragraphBlocks !== baseBlocks) {
    const sorted = [...imageInsertions].sort((a, b) => a.afterBlock - b.afterBlock);
    const out = [];
    let insIdx = 0;
    for (let i = 0; i < paragraphBlocks.length; i += 1) {
      out.push(paragraphBlocks[i]);
      while (insIdx < sorted.length && sorted[insIdx].afterBlock === i) {
        out.push(sorted[insIdx].markdown);
        insIdx += 1;
      }
    }
    while (insIdx < sorted.length) {
      out.push(sorted[insIdx].markdown);
      insIdx += 1;
    }
    const source = out.join('\n\n');
    const tailMarker = paragraphBlocks[paragraphBlocks.length - 1];
    return finalizeSource(source, imageInsertions, tailMarker);
  }
  const source = composeWithImages(imageInsertions);
  const tailMarker = baseBlocks[baseBlocks.length - 1];
  return finalizeSource(source, imageInsertions, tailMarker);
}

function finalizeSource(source, imageInsertions, tailMarker) {
  // Substitute each data URL destination with rhm-image:<index> exactly as
  // src/compiler/core/syntax/inline-images.ts substitutes before parseBody.
  let body = '';
  let cursor = 0;
  let base64DataUrlChars = 0;
  const imageRanges = [];
  for (let i = 0; i < imageInsertions.length; i += 1) {
    const dataUrl = imageInsertions[i].dataUrl;
    const start = source.indexOf(dataUrl, cursor);
    assert.ok(start >= cursor, `Image ${i} data URL found in order`);
    const end = start + dataUrl.length;
    body += source.slice(cursor, start) + `${REFERENCE_PREFIX}${i}`;
    imageRanges.push({ start, end });
    base64DataUrlChars += dataUrl.length;
    cursor = end;
  }
  body += source.slice(cursor);
  const decodedImageBytesTotal = imageInsertions.reduce((sum, item) => sum + item.decodedBytes, 0);
  const maxSingleImageBytes = imageInsertions.reduce((m, item) => Math.max(m, item.decodedBytes), 0);
  return {
    source,
    sha256: createHash('sha256').update(source, 'utf8').digest('hex'),
    sourceChars: source.length,
    sourceBytes: Buffer.byteLength(source, 'utf8'),
    substitutedBodyCodeUnits: body.length,
    base64DataUrlChars,
    imageCount: imageInsertions.length,
    decodedImageBytesTotal,
    maxSingleImageBytes,
    imageRanges,
    tailMarker,
  };
}

const single32 = makeImageInsertion(3, 'Single hero image', 32 * 1024, 640, 360, 7);
const single256 = makeImageInsertion(3, 'Single hero image', 256 * 1024, 640, 360, 7);
const single1mib = makeImageInsertion(3, 'Single hero image', 1024 * 1024, 960, 540, 7);
const grid256 = [
  makeImageInsertion(3, 'Grid image 1', 256 * 1024, 320, 160, 101),
  makeImageInsertion(3, 'Grid image 2', 256 * 1024, 320, 160, 102),
  makeImageInsertion(3, 'Grid image 3', 256 * 1024, 320, 160, 103),
  makeImageInsertion(3, 'Grid image 4', 256 * 1024, 320, 160, 104),
];
const heroAndBelowImages = [
  makeImageInsertion(1, 'Hero image', 1024 * 1024, 960, 540, 7),
  makeImageInsertion(belowFoldAnchorBlock, 'Below fold image 1', 256 * 1024, 640, 360, 201),
  makeImageInsertion(belowFoldAnchorBlock, 'Below fold image 2', 256 * 1024, 640, 360, 202),
  makeImageInsertion(belowFoldAnchorBlock, 'Below fold image 3', 256 * 1024, 640, 360, 203),
  makeImageInsertion(belowFoldAnchorBlock, 'Below fold image 4', 256 * 1024, 640, 360, 204),
];
const overBudgetSingle = makeImageInsertion(
  3,
  'Oversized image',
  LIMITS.MAX_INLINE_IMAGE_BYTES + 4096,
  320,
  180,
  4096,
);

// Long-body pure prose (>100,000 UTF-16 code units) to cross Worker reuseSource
// threshold without any Base64 payload.
let longBodyCount = 60;
let longBodyBuilt = null;
while (longBodyCount <= 4000) {
  const blocks = makeProseSequence(longBodyCount);
  const candidate = blocks.join('\n\n');
  if (candidate.length >= 115_000) {
    longBodyBuilt = { source: candidate, blocks };
    break;
  }
  longBodyCount += 50;
}
assert.ok(longBodyBuilt, 'Failed to build >=115k pure prose fixture');

const SCENARIO_DEFS = [
  {
    id: 'baseline-prose',
    description: 'Shared prose and <number> component fixture without Base64 images; inlineImageBlobs off.',
    inlineImageBlobs: false,
    imageSpecs: [],
    built: buildScenarioSource({ imageInsertions: [] }),
    expectCompileOk: true,
    requiredLoaded: [],
    minDecodedImages: 0,
    minViewportDecodedImages: 0,
  },
  {
    id: 'prose-120k-no-images',
    description: 'Pure prose body above 115,000 UTF-16 code units (crosses the 100,000-char Worker sourceOmitted threshold) with no Base64 images.',
    inlineImageBlobs: false,
    imageSpecs: [],
    built: (() => {
      const f = finalizeSource(longBodyBuilt.source, [], longBodyBuilt.blocks[longBodyBuilt.blocks.length - 1]);
      return f;
    })(),
    expectCompileOk: true,
    requiredLoaded: [],
    minDecodedImages: 0,
    minViewportDecodedImages: 0,
  },
  {
    id: 'single-32kib-blobs',
    description: 'One 32 KiB decoded PNG in the first viewport with inlineImageBlobs=true. Data URL length (~43.7k) stays below the 65,536 blob-preview threshold, so ZoomableImage renders a data URL.',
    inlineImageBlobs: true,
    imageSpecs: [single32],
    built: buildScenarioSource({ imageInsertions: [single32] }),
    expectCompileOk: true,
    requiredLoaded: [single32.alt],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'single-256kib-blobs',
    description: 'One 256 KiB decoded PNG in the first viewport with inlineImageBlobs=true (InlineImagePreview blob URL path).',
    inlineImageBlobs: true,
    imageSpecs: [single256],
    built: buildScenarioSource({ imageInsertions: [single256] }),
    expectCompileOk: true,
    requiredLoaded: [single256.alt],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'single-256kib-data-url',
    description: 'Identical source to single-256kib-blobs with inlineImageBlobs=false (ZoomableImage data URL path).',
    inlineImageBlobs: false,
    imageSpecs: [single256],
    built: buildScenarioSource({ imageInsertions: [single256] }),
    expectCompileOk: true,
    requiredLoaded: [single256.alt],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'single-1mib-blobs',
    description: 'One 1 MiB decoded PNG in the first viewport with inlineImageBlobs=true. Raw source (~1.41M UTF-16) exceeds the 1,000,000 document limit while substituted body stays small.',
    inlineImageBlobs: true,
    imageSpecs: [single1mib],
    built: buildScenarioSource({ imageInsertions: [single1mib] }),
    expectCompileOk: true,
    requiredLoaded: [single1mib.alt],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'single-1mib-data-url',
    description: 'Identical source to single-1mib-blobs with inlineImageBlobs=false (direct data URL <img src>).',
    inlineImageBlobs: false,
    imageSpecs: [single1mib],
    built: buildScenarioSource({ imageInsertions: [single1mib] }),
    expectCompileOk: true,
    requiredLoaded: [single1mib.alt],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'four-256kib-viewport-blobs',
    description: 'Four distinct 256 KiB PNGs (320x160) placed together in the first viewport with inlineImageBlobs=true (1 MiB total decoded images).',
    inlineImageBlobs: true,
    imageSpecs: grid256,
    built: buildScenarioSource({ imageInsertions: grid256 }),
    expectCompileOk: true,
    requiredLoaded: grid256.map((g) => g.alt),
    minDecodedImages: 4,
    minViewportDecodedImages: 4,
  },
  {
    id: 'four-256kib-viewport-data-url',
    description: 'Identical source to four-256kib-viewport-blobs with inlineImageBlobs=false (four data URL <img> elements in first viewport).',
    inlineImageBlobs: false,
    imageSpecs: grid256,
    built: buildScenarioSource({ imageInsertions: grid256 }),
    expectCompileOk: true,
    requiredLoaded: grid256.map((g) => g.alt),
    minDecodedImages: 4,
    minViewportDecodedImages: 4,
  },
  {
    id: 'hero-1mib-below-fold-data-url',
    description: 'One 1 MiB hero PNG after H1 plus four 256 KiB PNGs placed ~85% through the 60-paragraph body with inlineImageBlobs=false (all five <img loading="lazy"> mount immediately; only hero is required to decode).',
    inlineImageBlobs: false,
    imageSpecs: heroAndBelowImages,
    built: buildScenarioSource({ imageInsertions: heroAndBelowImages }),
    expectCompileOk: true,
    requiredLoaded: ['Hero image'],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'hero-1mib-below-fold-blobs',
    description: 'Identical source to hero-1mib-below-fold-data-url with inlineImageBlobs=true (hero uses blob preview; far-below-fold images start as IntersectionObserver placeholders until near viewport).',
    inlineImageBlobs: true,
    imageSpecs: heroAndBelowImages,
    built: buildScenarioSource({ imageInsertions: heroAndBelowImages }),
    expectCompileOk: true,
    requiredLoaded: ['Hero image'],
    minDecodedImages: 1,
    minViewportDecodedImages: 1,
  },
  {
    id: 'over-budget-16mib-guard',
    description: `One PNG with ${LIMITS.MAX_INLINE_IMAGE_BYTES + 4096} decoded bytes (16 MiB + 4 KiB, exceeding MAX_INLINE_IMAGE_BYTES=${LIMITS.MAX_INLINE_IMAGE_BYTES}). Expected: compile ok=false with local.budget / local.budget.inlineImage diagnostic and zero rendered images, even though substituted body is far below 1,000,000 UTF-16 units.`,
    inlineImageBlobs: false,
    imageSpecs: [overBudgetSingle],
    built: buildScenarioSource({ imageInsertions: [overBudgetSingle] }),
    expectCompileOk: false,
    expectedDiagnostic: { code: 'local.budget', messageKey: 'local.budget.inlineImage', messageIncludes: '16 MiB' },
    requiredLoaded: [],
    minDecodedImages: 0,
    minViewportDecodedImages: 0,
  },
];

const ALL_RENDERERS = ['worker-prepared', 'worker-render', 'local-reactive'];

// Attach derived budget/edit expectations to each scenario definition.
const SCENARIOS = SCENARIO_DEFS.map((def) => {
  const { imageRanges, ...builtPublic } = def.built;
  const editFrom = findFarFromImagesOffset(builtPublic.source, imageRanges);
  // Distance from edit offset to nearest image URL span (Infinity if no images).
  let editDistanceToNearestImageChars = null;
  if (imageRanges.length) {
    editDistanceToNearestImageChars = Math.min(...imageRanges.map((r) => Math.max(0, Math.max(r.start - editFrom, editFrom - r.end))));
  }
  // Expected <img src> scheme for required loaded images under each renderer.
  // InlineImagePreview is selected when inlineImageBlobs && src.length >= 65536.
  const requiredImageExpectations = def.imageSpecs
    .filter((s) => def.requiredLoaded.includes(s.alt))
    .map((s) => {
      const useBlob = def.inlineImageBlobs && s.dataUrlLength >= BLOB_SRC_LENGTH_THRESHOLD;
      return {
        alt: s.alt,
        naturalWidth: s.width,
        naturalHeight: s.height,
        blobExpectedSrcKind: useBlob ? 'blob' : 'data',
        dataUrlLength: s.dataUrlLength,
      };
    });
  const beforeEditAlts = def.imageSpecs
    .filter((s, i) => imageRanges[i] && imageRanges[i].start < editFrom)
    .map((s) => s.alt);
  return {
    id: def.id,
    description: def.description,
    inlineImageBlobs: def.inlineImageBlobs,
    expectCompileOk: def.expectCompileOk,
    expectedDiagnostic: def.expectedDiagnostic ?? null,
    expectLcp: def.expectCompileOk,
    requiredLoadedAlts: def.requiredLoaded,
    beforeEditAlts,
    requiredImageExpectations,
    minDecodedImages: def.minDecodedImages,
    minViewportDecodedImages: def.minViewportDecodedImages,
    imageCount: builtPublic.imageCount,
    decodedImageBytesTotal: builtPublic.decodedImageBytesTotal,
    maxSingleImageBytes: builtPublic.maxSingleImageBytes,
    base64DataUrlChars: builtPublic.base64DataUrlChars,
    sourceChars: builtPublic.sourceChars,
    sourceBytes: builtPublic.sourceBytes,
    substitutedBodyCodeUnits: builtPublic.substitutedBodyCodeUnits,
    sha256: builtPublic.sha256,
    tailMarker: builtPublic.tailMarker,
    editFrom,
    editDistanceToNearestImageChars,
    withinBodyLimitAfterSubstitution: builtPublic.substitutedBodyCodeUnits <= LIMITS.MAX_LOCAL_DOCUMENT_LENGTH,
    exceedsSingleImageByteBudget: builtPublic.maxSingleImageBytes > LIMITS.MAX_INLINE_IMAGE_BYTES,
    _source: builtPublic.source,
  };
});

const SCENARIO_BY_ID = new Map(SCENARIOS.map((s) => [s.id, s]));

// Fail-fast fixture/budget validation before building anything.
for (const s of SCENARIOS) {
  assert.ok(s.sourceChars <= MAX_SOURCE_CHARS, `${s.id}: source exceeds mayContainInlineImages MAX_SOURCE (${MAX_SOURCE_CHARS})`);
  if (s.expectCompileOk) {
    assert.ok(s.substitutedBodyCodeUnits <= LIMITS.MAX_LOCAL_DOCUMENT_LENGTH, `${s.id}: body exceeds MAX_LOCAL_DOCUMENT_LENGTH`);
    assert.ok(s.maxSingleImageBytes <= LIMITS.MAX_INLINE_IMAGE_BYTES, `${s.id}: image exceeds MAX_INLINE_IMAGE_BYTES unexpectedly`);
    assert.ok(s.decodedImageBytesTotal <= LIMITS.MAX_INLINE_TOTAL_BYTES, `${s.id}: total exceeds MAX_INLINE_TOTAL_BYTES`);
  } else {
    // Guard must isolate the per-image byte budget: body fits, per-image exceeds,
    // and raw source is within MAX_SOURCE so inline image parsing runs.
    assert.ok(s.withinBodyLimitAfterSubstitution, `${s.id} guard: body must be within limit`);
    assert.ok(s.exceedsSingleImageByteBudget, `${s.id} guard: single image must exceed MAX_INLINE_IMAGE_BYTES`);
  }
}

// Count inline image nodes in a compiled LocalDocument (plain data walk).
function collectInlineImageStats(nodes) {
  const list = collectImageNodeList(nodes);
  return {
    imageNodes: list.length,
    inlineImageNodes: list.filter((item) => item.hasInlineRange).length,
  };
}

function collectImageNodeList(nodes) {
  const out = [];
  const stack = [...(nodes ?? [])].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'image') {
      out.push({
        id: node.id ?? null,
        alt: node.alt ?? '',
        hasInlineRange: Boolean(node.inlineImageRange && typeof node.inlineImageRange.start === 'number' && typeof node.inlineImageRange.end === 'number'),
      });
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
    }
  }
  return out;
}

function summarizeDiagnostics(diagnostics) {
  return (diagnostics ?? []).slice(0, 20).map((d) => ({
    code: d.code ?? null,
    messageKey: d.messageKey ?? null,
    severity: d.severity ?? null,
    phase: d.phase ?? null,
    line: d.line ?? null,
    column: d.column ?? null,
    message: typeof d.message === 'string' ? d.message.slice(0, 300) : null,
    params: d.params && typeof d.params === 'object' ? JSON.parse(JSON.stringify(d.params)) : null,
  }));
}

function hasExpectedBudgetDiagnostic(diags, expected) {
  return (diags ?? []).some((d) => {
    if (d.code !== expected.code) return false;
    if (d.messageKey && d.messageKey !== expected.messageKey) return false;
    if (expected.messageIncludes && !(typeof d.message === 'string' && d.message.includes(expected.messageIncludes))) return false;
    return Boolean(d.messageKey === expected.messageKey || (d.message && d.message.includes(expected.messageIncludes)));
  });
}

// ---------------------------------------------------------------------------
// Isolated Node child modes (fresh process per scenario, mirroring long-docs bench)
// ---------------------------------------------------------------------------

if (process.argv[2] === '--__node-worker') {
  const sourceFile = process.argv[3];
  const editSamples = Number(process.argv[4]);
  const expectOk = process.argv[5] === '1';
  const expectedImageCount = Number(process.argv[6]);
  const expectedDiag = JSON.parse(process.argv[7]);

  const source = await readFile(sourceFile, 'utf8');
  const libEntryUrl = pathToFileURL(resolve(distLibDir, 'rhemlet.js')).href;
  const importStart = performance.now();
  const { compileLocal, createLocalCompileSession } = await import(libEntryUrl);
  const importMs = performance.now() - importStart;

  const sourceImageRanges = [];
  if (expectedImageCount > 0) {
    const re = /data:image\/png;base64,[A-Za-z0-9+/=]+/g;
    for (const m of source.matchAll(re)) sourceImageRanges.push({ start: m.index, end: m.index + m[0].length });
  }
  const offset = findFarFromImagesOffset(source, sourceImageRanges);
  const prefix = source.slice(0, offset);
  const suffix = source.slice(offset);
  const markerA = '\n\n## Benchmark Token\n\nWarm edit revision ALPHA.';
  const markerB = '\n\n## Benchmark Token\n\nWarm edit revision BRAVO.';
  const editDistanceToNearestImageChars = sourceImageRanges.length
    ? Math.min(...sourceImageRanges.map((r) => Math.max(0, Math.max(r.start - offset, offset - r.end))))
    : null;

  let backendReport = null;
  const coldStart = performance.now();
  const coldResult = compileLocal(source, undefined, {
    backend: 'v3',
    onBackend: (report) => { backendReport = report; },
  });
  const coldCompileMs = performance.now() - coldStart;

  const session = createLocalCompileSession({ backend: 'v3' });
  const firstStart = performance.now();
  const firstResult = session.compile(source);
  const sessionFirstMs = performance.now() - firstStart;
  const firstStats = session.stats;

  const warmEditSamples = [];
  const warmEditRoutes = [];
  const warmEditModes = [];
  const warmEditOkFlags = [];
  let lastEditStats = null;

  let firstWarmImages = null;
  if (expectOk) {
    if (!coldResult.ok || !firstResult.ok) {
      throw new Error(`Expected compile success failed: cold=${coldResult.ok} first=${firstResult.ok} diags=${JSON.stringify(summarizeDiagnostics(coldResult.diagnostics.length ? coldResult.diagnostics : firstResult.diagnostics))}`);
    }
    session.compile(`${prefix}${markerA}${suffix}`);
    session.compile(`${prefix}${markerB}${suffix}`);
    for (let i = 0; i < editSamples; i += 1) {
      const edited = `${prefix}${i % 2 === 0 ? markerA : markerB}${suffix}`;
      const start = performance.now();
      const res = session.compile(edited);
      const elapsed = performance.now() - start;
      if (!res.ok) throw new Error(`Warm edit compile failed: ${JSON.stringify(summarizeDiagnostics(res.diagnostics))}`);
      if (i === 0) firstWarmImages = collectImageNodeList(res.document.nodes);
      warmEditSamples.push(elapsed);
      warmEditRoutes.push(session.stats?.route ?? null);
      warmEditModes.push(session.stats?.mode ?? null);
      warmEditOkFlags.push(true);
      lastEditStats = session.stats;
    }
  } else {
    if (coldResult.ok || firstResult.ok) {
      throw new Error('Expected compile rejection but compile succeeded');
    }
    if (!hasExpectedBudgetDiagnostic(coldResult.diagnostics, expectedDiag)) {
      throw new Error(`Cold rejection diagnostic mismatch: ${JSON.stringify(summarizeDiagnostics(coldResult.diagnostics))}`);
    }
    for (let i = 0; i < editSamples; i += 1) {
      const edited = `${prefix}${i % 2 === 0 ? markerA : markerB}${suffix}`;
      const start = performance.now();
      const res = session.compile(edited);
      const elapsed = performance.now() - start;
      if (res.ok || !hasExpectedBudgetDiagnostic(res.diagnostics, expectedDiag)) {
        throw new Error(`Warm over-budget edit did not take budget path: ok=${res.ok}`);
      }
      warmEditSamples.push(elapsed);
      warmEditRoutes.push(session.stats?.route ?? null);
      warmEditModes.push(session.stats?.mode ?? null);
      warmEditOkFlags.push(false);
      lastEditStats = session.stats;
    }
  }

  const imgStats = coldResult.ok ? collectInlineImageStats(coldResult.document.nodes) : { imageNodes: 0, inlineImageNodes: 0 };
  if (expectOk) {
    if (imgStats.imageNodes !== expectedImageCount || imgStats.inlineImageNodes !== expectedImageCount) {
      throw new Error(`Inline image node mismatch: got ${JSON.stringify(imgStats)}, expected ${expectedImageCount}`);
    }
    if (coldResult.document.source !== source) {
      throw new Error('Compiled document.source does not preserve original source');
    }
  }
  const irJsonChars = coldResult.ok ? JSON.stringify(coldResult.document.nodes).length : 0;
  session.dispose();

  const routes = [...new Set(warmEditRoutes.filter(Boolean))];
  const modes = [...new Set(warmEditModes.filter(Boolean))];
  let imageIdRetentionAfterFirstWarmEdit = null;
  if (expectOk) {
    const baseImgs = collectImageNodeList(firstResult.document.nodes);
    const warmByAlt = new Map((firstWarmImages ?? []).map((item) => [item.alt, item]));
    let sameIdAndAlt = 0;
    for (const img of baseImgs) {
      const w = warmByAlt.get(img.alt);
      if (w && w.id === img.id) sameIdAndAlt += 1;
    }
    imageIdRetentionAfterFirstWarmEdit = {
      totalImageNodes: baseImgs.length,
      sameIdAndAltAfterEditCount: sameIdAndAlt,
      imagesBeforeEditOffset: sourceImageRanges.filter((r) => r.start < offset).length,
      imagesAfterEditOffset: sourceImageRanges.filter((r) => r.start >= offset).length,
    };
  }
  const payload = {
    ok: coldResult.ok && firstResult.ok,
    importMs: round(importMs),
    coldCompileMs: round(coldCompileMs),
    sessionFirstMs: round(sessionFirstMs),
    warmEditMs: summarize(warmEditSamples),
    warmEditSamples: warmEditSamples.map((v) => round(v)),
    warmEditRouteCounts: Object.fromEntries(routes.map((r) => [r, warmEditRoutes.filter((x) => x === r).length])),
    backend: backendReport?.backend ?? firstStats?.backend ?? null,
    route: backendReport?.route ?? firstStats?.route ?? null,
    sessionFirstRoute: firstStats?.route ?? null,
    sessionFirstMode: firstStats?.mode ?? null,
    sessionFirstBlocks: { total: firstStats?.totalBlocks ?? null, compiled: firstStats?.compiledBlocks ?? null },
    editRoute: routes.length === 1 ? routes[0] : routes,
    editMode: modes.length === 1 ? modes[0] : modes,
    lastEditBlocks: { total: lastEditStats?.totalBlocks ?? null, compiled: lastEditStats?.compiledBlocks ?? null },
    fallbackReason: backendReport?.fallbackReason ?? firstStats?.fallbackReason ?? null,
    nodes: coldResult.ok ? coldResult.document.nodes.length : 0,
    imageNodeCount: imgStats.imageNodes,
    inlineImageNodeCount: imgStats.inlineImageNodes,
    irNodesJsonChars: irJsonChars,
    irNodesJsonKiB: toKiB(irJsonChars),
    diagnosticsCount: coldResult.diagnostics.length,
    diagnostics: summarizeDiagnostics(coldResult.diagnostics),
    editOffset: offset,
    editDistanceToNearestImageChars,
    imageIdRetentionAfterFirstWarmEdit,
    warmEditOk: warmEditOkFlags.every(Boolean),
    peakRssMiB: round(process.resourceUsage().maxRSS / 1024, 2),
  };
  process.stdout.write(`__NODE_BENCH_JSON__${JSON.stringify(payload)}\n`);
  process.exit(0);
}

if (process.argv[2] === '--__budget-checks') {
  const libEntryUrl = pathToFileURL(resolve(distLibDir, 'rhemlet.js')).href;
  const { compileLocal } = await import(libEntryUrl);
  const results = {};

  // 1. Exact inclusive 16 MiB per-image boundary (limits.ts: "Length limits include the boundary value").
  {
    const { dataUrl } = pngDataUrl({ bytes: LIMITS.MAX_INLINE_IMAGE_BYTES, width: 320, height: 180, seed: 1600 });
    const src = `![boundary](${dataUrl})`;
    const t0 = performance.now();
    const r = compileLocal(src, undefined, { backend: 'v3' });
    const ms = performance.now() - t0;
    if (!r.ok) throw new Error(`Exact ${LIMITS.MAX_INLINE_IMAGE_BYTES} byte PNG rejected: ${JSON.stringify(summarizeDiagnostics(r.diagnostics))}`);
    const stats = collectInlineImageStats(r.document.nodes);
    assert.equal(stats.inlineImageNodes, 1);
    results.perImageExact16MiB = {
      expected: 'ok=true (inclusive MAX_INLINE_IMAGE_BYTES)',
      ok: r.ok,
      decodedBytes: LIMITS.MAX_INLINE_IMAGE_BYTES,
      sourceChars: src.length,
      inlineImageNodes: stats.inlineImageNodes,
      compileMs: round(ms),
      pass: true,
    };
  }

  // 2. Same 1 MiB PNG payload as an image destination vs inside a fenced code block.
  // diagnostics-counting-en.md: "Code samples and ordinary links count as body text."
  {
    const { dataUrl, decodedBytes } = pngDataUrl({ bytes: 1024 * 1024, width: 960, height: 540, seed: 7 });
    const asImage = `![one MiB](${dataUrl})`;
    const asFence = `\`\`\`text\n${dataUrl}\n\`\`\``;
    const tImage = performance.now();
    const rImage = compileLocal(asImage, undefined, { backend: 'v3' });
    const imageMs = performance.now() - tImage;
    const tFence = performance.now();
    const rFence = compileLocal(asFence, undefined, { backend: 'v3' });
    const fenceMs = performance.now() - tFence;
    const fenceDiag = rFence.diagnostics.find((d) => d.code === 'local.budget');
    const pass = rImage.ok === true && rFence.ok === false && fenceDiag?.code === 'local.budget'
      && (fenceDiag?.messageKey === 'local.budget.document' || fenceDiag?.message?.includes(String(LIMITS.MAX_LOCAL_DOCUMENT_LENGTH)));
    if (!pass) {
      throw new Error(`Budget separation check failed: image.ok=${rImage.ok} fence.ok=${rFence.ok} fenceDiag=${JSON.stringify(summarizeDiagnostics(rFence.diagnostics))}`);
    }
    results.base64DestinationVsCodeFence = {
      decodedPngBytes: decodedBytes,
      imageDestination: {
        sourceChars: asImage.length,
        exceedsRawDocumentLength: asImage.length > LIMITS.MAX_LOCAL_DOCUMENT_LENGTH,
        ok: rImage.ok,
        compileMs: round(imageMs),
      },
      codeFence: {
        sourceChars: asFence.length,
        exceedsRawDocumentLength: asFence.length > LIMITS.MAX_LOCAL_DOCUMENT_LENGTH,
        ok: rFence.ok,
        compileMs: round(fenceMs),
        diagnostics: summarizeDiagnostics(rFence.diagnostics),
      },
      pass: true,
    };
  }

  // 3. Per-image budget boundary neighbors: +1 decoded byte over 16 MiB rejects.
  {
    const { dataUrl } = pngDataUrl({ bytes: LIMITS.MAX_INLINE_IMAGE_BYTES + 1, width: 64, height: 48, seed: 1601 });
    const src = `![over by one byte](${dataUrl})`;
    const t0 = performance.now();
    const r = compileLocal(src, undefined, { backend: 'v3' });
    const ms = performance.now() - t0;
    const pass = r.ok === false && r.diagnostics.some((d) => d.code === 'local.budget'
      && (d.messageKey === 'local.budget.inlineImage' || (d.message && d.message.includes('16 MiB'))));
    if (!pass) throw new Error(`16 MiB + 1 byte did not reject on inline image budget: ${JSON.stringify(summarizeDiagnostics(r.diagnostics))}`);
    results.perImage16MiBPlusOneByte = {
      expected: 'ok=false with local.budget.inlineImage',
      ok: r.ok,
      decodedBytes: LIMITS.MAX_INLINE_IMAGE_BYTES + 1,
      sourceChars: src.length,
      compileMs: round(ms),
      diagnostics: summarizeDiagnostics(r.diagnostics),
      pass: true,
    };
  }

  process.stdout.write(`__BUDGET_CHECKS_JSON__${JSON.stringify(results)}\n`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Main orchestrator
// ---------------------------------------------------------------------------

const { values: cli } = parseArgs({
  options: {
    samples: { type: 'string', default: '9' },
    output: { type: 'string', default: 'artifacts/benchmark-lcp-base64.json' },
    only: { type: 'string' },
    renderers: { type: 'string', default: ALL_RENDERERS.join(',') },
  },
});

const samples = Number(cli.samples);
assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 30, '--samples must be an integer between 1 and 30');

const scenarioIds = cli.only
  ? cli.only.split(',').map((s) => s.trim()).filter(Boolean)
  : SCENARIOS.map((s) => s.id);
for (const id of scenarioIds) assert.ok(SCENARIO_BY_ID.has(id), `Unknown scenario id in --only: ${id}`);
const selectedScenarios = scenarioIds.map((id) => SCENARIO_BY_ID.get(id));

const renderers = cli.renderers.split(',').map((s) => s.trim()).filter(Boolean);
assert.ok(renderers.length > 0, '--renderers must be non-empty');
for (const r of renderers) assert.ok(ALL_RENDERERS.includes(r), `Unknown renderer "${r}" (allowed: ${ALL_RENDERERS.join(',')})`);

// For a scenario to run under a given renderer:
// - worker-prepared and worker-render support scenario.inlineImageBlobs directly.
// - local-reactive (LocalReactiveDocument) has no inlineImageBlobs prop, so it runs
//   only scenarios with inlineImageBlobs=false and always renders data URLs.
function rendererRunsScenario(renderer, scenario) {
  if (renderer === 'local-reactive') return scenario.inlineImageBlobs === false;
  return true;
}

function effectiveInlineImageBlobs(renderer, scenario) {
  return renderer === 'local-reactive' ? false : scenario.inlineImageBlobs;
}

const outputPath = resolve(repoRoot, cli.output);
const tmpRoot = resolve(repoRoot, 'artifacts/.tmp-lcp-base64-bench');
const channel = process.env.PLAYWRIGHT_CHANNEL !== undefined
  ? (process.env.PLAYWRIGHT_CHANNEL || undefined)
  : (process.platform === 'win32' ? 'msedge' : undefined);

let commit = process.env.GIT_COMMIT || null;
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {
  if (!commit) commit = null;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExportAliases() {
  const entries = [];
  for (const [subpath, spec] of Object.entries(pkgJson.exports ?? {})) {
    if (subpath === './package.json' || subpath === './notices') continue;
    const target = typeof spec === 'string' ? spec : spec?.import;
    if (typeof target !== 'string') continue;
    const fullName = subpath === '.' ? '@rhemlet/engine' : `rhemlet/${subpath.slice(2)}`;
    if (fullName.includes('*')) {
      const pattern = `^${escapeRegExp(fullName).replace('\\*', '(.+)')}$`;
      const replacement = resolve(repoRoot, target).replace(/\\/g, '/').replace('*', '$1');
      entries.push({ length: fullName.length, exact: false, find: new RegExp(pattern), replacement });
    } else {
      entries.push({
        length: fullName.length,
        exact: true,
        find: new RegExp(`^${escapeRegExp(fullName)}$`),
        replacement: resolve(repoRoot, target),
      });
    }
  }
  entries.sort((a, b) => Number(b.exact) - Number(a.exact) || b.length - a.length);
  return entries.map(({ find, replacement }) => ({ find, replacement }));
}

async function measureBundleSizes(distDir) {
  const html = await readFile(resolve(distDir, 'index.html'), 'utf8');
  const initialJsRefs = new Set();
  const initialCssRefs = new Set();
  for (const match of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.js')) initialJsRefs.add(ref.replace(/^\.\//, '').replace(/^\//, ''));
  }
  for (const match of html.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.js')) initialJsRefs.add(ref.replace(/^\.\//, '').replace(/^\//, ''));
  }
  for (const match of html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/gi)) {
    const ref = match[1];
    if (ref.endsWith('.css')) initialCssRefs.add(ref.replace(/^\.\//, '').replace(/^\//, ''));
  }
  let initialJsRaw = 0;
  let initialJsGzip = 0;
  for (const ref of initialJsRefs) {
    const buf = await readFile(resolve(distDir, ref));
    initialJsRaw += buf.length;
    initialJsGzip += gzipSync(buf, { level: 9 }).length;
  }
  let initialCssRaw = 0;
  let initialCssGzip = 0;
  for (const ref of initialCssRefs) {
    const buf = await readFile(resolve(distDir, ref));
    initialCssRaw += buf.length;
    initialCssGzip += gzipSync(buf, { level: 9 }).length;
  }
  // Also report Worker chunk and other non-initial JS chunks separately (they do
  // not load in the main document's initial script/modulepreload tags).
  const allJsRel = [];
  async function walkJs(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walkJs(resolve(dir, entry.name), rel);
      else if (entry.name.endsWith('.js')) allJsRel.push(rel);
    }
  }
  await walkJs(distDir, '');
  let nonInitialJsGzip = 0;
  const nonInitialJsFiles = [];
  for (const rel of allJsRel) {
    if (initialJsRefs.has(rel)) continue;
    const gz = gzipSync(await readFile(resolve(distDir, rel)), { level: 9 }).length;
    nonInitialJsGzip += gz;
    nonInitialJsFiles.push({ file: rel, gzipBytes: gz, gzipKiB: toKiB(gz) });
  }
  nonInitialJsFiles.sort((a, b) => b.gzipBytes - a.gzipBytes);
  return {
    initialJsRawBytes: initialJsRaw,
    initialJsGzipBytes: initialJsGzip,
    initialJsRawKiB: toKiB(initialJsRaw),
    initialJsGzipKiB: toKiB(initialJsGzip),
    initialCssRawBytes: initialCssRaw,
    initialCssGzipBytes: initialCssGzip,
    initialCssRawKiB: toKiB(initialCssRaw),
    initialCssGzipKiB: toKiB(initialCssGzip),
    nonInitialJsGzipBytes: nonInitialJsGzip,
    nonInitialJsGzipKiB: toKiB(nonInitialJsGzip),
    nonInitialJsFiles,
    initialJsFiles: [...initialJsRefs],
    initialCssFiles: [...initialCssRefs],
  };
}

const WORKER_ENTRY_SOURCE = `
import { startCompilerV3Worker } from '@rhemlet/engine/compiler/v3';
startCompilerV3Worker();
`;

function makeBrowserEntrySource(renderer) {
  // Shared helpers inside the browser harness. Uses string concatenation only
  // (no nested template literals) to keep generation unambiguous.
  const commonBody = `
const moduleStartMs = performance.now();
const container = document.getElementById('root');
const root = createRoot(container);

const raf = () => new Promise((r) => requestAnimationFrame(r));
async function twoRaf() {
  await raf();
  await raf();
}
const nextPaintedFrame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

// LCP observer callbacks run after paint; wait for an entry and for its
// startTime to stay unchanged across 3 consecutive painted frames (no user input).
async function waitForLcpSettled(timeoutMs) {
  const start = performance.now();
  const deadline = start + timeoutMs;
  while (!window.__lcpState || !window.__lcpState.last) {
    if (performance.now() > deadline) return;
    await nextPaintedFrame();
  }
  let lastSeen = window.__lcpState.last.startTime;
  let stableFrames = 0;
  while (stableFrames < 3 && performance.now() < deadline) {
    await nextPaintedFrame();
    const cur = window.__lcpState.last ? window.__lcpState.last.startTime : null;
    if (cur === lastSeen) stableFrames += 1;
    else { lastSeen = cur; stableFrames = 0; }
  }
}

function readLastLcp() {
  const s = window.__lcpState;
  return {
    supported: Boolean(s && s.supported),
    count: s ? s.count : 0,
    last: s && s.last ? s.last : null,
    readAtMs: performance.now(),
  };
}

function summarizeDiagList(diags) {
  return (diags || []).slice(0, 20).map((d) => ({
    code: d.code || null,
    messageKey: d.messageKey || null,
    severity: d.severity || null,
    phase: d.phase || null,
    line: d.line || null,
    column: d.column || null,
    message: typeof d.message === 'string' ? d.message.slice(0, 300) : null,
  }));
}

function matchExpectedDiagnostic(diags, expected) {
  if (!expected) return false;
  return (diags || []).some((d) => {
    if (d.code !== expected.code) return false;
    if (d.messageKey && d.messageKey !== expected.messageKey) return false;
    if (expected.messageIncludes && !(d.message && d.message.indexOf(expected.messageIncludes) !== -1)) return false;
    return Boolean(d.messageKey === expected.messageKey || (d.message && d.message.indexOf(expected.messageIncludes) !== -1));
  });
}

function srcKindOf(el) {
  const s = el.getAttribute('src') || '';
  if (s.indexOf('blob:') === 0) return 'blob';
  if (s.indexOf('data:') === 0) return 'data';
  return s ? 'other' : 'none';
}

function inViewportRect(el) {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
}

function collectImageSnapshot(containerEl) {
  const imgs = Array.from(containerEl.querySelectorAll('article img'));
  let decoded = 0;
  let viewportCount = 0;
  let viewportDecoded = 0;
  let blobCount = 0;
  let dataCount = 0;
  for (const el of imgs) {
    const isDecoded = Boolean(el.complete && el.naturalWidth > 0);
    if (isDecoded) decoded += 1;
    const vis = inViewportRect(el);
    if (vis) {
      viewportCount += 1;
      if (isDecoded) viewportDecoded += 1;
    }
    const k = srcKindOf(el);
    if (k === 'blob') blobCount += 1;
    else if (k === 'data') dataCount += 1;
  }
  return { imgs, domCount: imgs.length, decoded, viewportCount, viewportDecoded, blobCount, dataCount };
}

function requiredStatus(containerEl, expectations) {
  const imgs = Array.from(containerEl.querySelectorAll('article img'));
  return expectations.map((exp) => {
    const el = imgs.find((item) => item.getAttribute('alt') === exp.alt);
    if (!el) {
      return { alt: exp.alt, found: false, complete: false, decoded: false, naturalWidth: 0, naturalHeight: 0, srcKind: 'missing', srcLength: 0, inViewport: false };
    }
    const src = el.getAttribute('src') || '';
    return {
      alt: exp.alt,
      found: true,
      complete: Boolean(el.complete),
      decoded: Boolean(el.complete && el.naturalWidth > 0),
      naturalWidth: el.naturalWidth || 0,
      naturalHeight: el.naturalHeight || 0,
      srcKind: srcKindOf(el),
      srcLength: src.length,
      inViewport: inViewportRect(el),
    };
  });
}

async function waitForCondition(fn, timeoutMs, label) {
  const start = performance.now();
  while (!fn()) {
    if (performance.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for: ' + label);
    }
    await raf();
  }
}

function utf8BytesOfJson(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return null;
  }
}

function wireStatsForPhase(phase) {
  const wire = window.__wireState;
  const refs = (wire && wire.refs && wire.refs[phase]) ? wire.refs[phase] : [];
  let requestCount = 0, responseCount = 0;
  let requestJsonBytes = 0, responseJsonBytes = 0;
  let requestSourceCharsSent = 0, responseDocumentSourceCharsOnWire = 0;
  let requestSourceStringCount = 0, requestEditCount = 0;
  let responseSourceOmittedCount = 0, responsePatchCount = 0, responseFullResultCount = 0;
  for (const item of refs) {
    const d = item.data;
    if (!d || typeof d !== 'object') continue;
    if (item.dir === 'req') {
      requestCount += 1;
      const b = utf8BytesOfJson(d);
      if (b !== null) requestJsonBytes += b;
      if (typeof d.source === 'string') {
        requestSourceStringCount += 1;
        requestSourceCharsSent += d.source.length;
      }
      if (d.edit && typeof d.edit === 'object') requestEditCount += 1;
    } else {
      responseCount += 1;
      const b = utf8BytesOfJson(d);
      if (b !== null) responseJsonBytes += b;
      if (d.result && d.result.document && typeof d.result.document.source === 'string') {
        responseDocumentSourceCharsOnWire += d.result.document.source.length;
      }
      if (d.sourceOmitted === true) responseSourceOmittedCount += 1;
      if (d.patch) responsePatchCount += 1;
      if (d.result || d.flatResult) responseFullResultCount += 1;
    }
  }
  return {
    requestCount,
    responseCount,
    requestJsonBytes,
    responseJsonBytes,
    requestJsonKiB: Number((requestJsonBytes / 1024).toFixed(2)),
    responseJsonKiB: Number((responseJsonBytes / 1024).toFixed(2)),
    requestSourceCharsSent,
    responseDocumentSourceCharsOnWire,
    requestSourceStringCount,
    requestEditCount,
    responseSourceOmittedCount,
    responsePatchCount,
    responseFullResultCount,
    workerErrorEvents: wire ? wire.errorEvents : 0,
  };
}

function ErrorSurface(props) {
  const diags = props.diagnostics || [];
  const items = diags.length ? diags : [{ message: 'Compilation failed', code: 'local.budget' }];
  return createElement('article', { className: 'md-document local-document local-inactive', 'data-bench-error': 'true' },
    createElement('h2', { className: 'local-inactive-title' }, 'Compilation failed'),
    createElement('ul', { className: 'local-inactive-list' },
      items.slice(0, 10).map((d, i) => createElement('li', { key: i, 'data-code': d.code || '', 'data-message-key': d.messageKey || '' }, d.message || String(d.code || 'error')))));
}

window.__runLcpBase64Bench = async function(meta) {
  const { scenario, renderer, inlineImageBlobs, expectedLoadedSrcKind } = meta;
  const fetchStart = performance.now();
  const res = await fetch('/sources/' + encodeURIComponent(scenario.id) + '.rmd', { cache: 'no-store' });
  if (!res.ok) throw new Error('Source fetch failed: HTTP ' + res.status);
  const text = await res.text();
  const fetchMs = performance.now() - fetchStart;
  if (text.length !== scenario.sourceChars) {
    throw new Error('Fetched source length ' + text.length + ' != expected ' + scenario.sourceChars);
  }

  const pageErrors = [];
  const onPageError = (e) => { pageErrors.push(String(e && e.message ? e.message : e)); };
  window.addEventListener('error', onPageError);

  let lastDiagnostics = [];
  let runtimeRef = null;
  let runtimeRecreatedOnEdit = false;
  let workerReportedDurationMs = null;
  let editWorkerReportedDurationMs = null;
  let outcomeMode = null;
  let editOutcomeMode = null;
  let pendingOutcome = null;

  const preparedHost = RENDERER_USES_PREPARED_HOST ? createPreparedWorkerHost() : null;
  const scheduler = RENDERER_USES_WORKER ? new LocalCompileScheduler({
    createWorker: () => new Worker(new URL('./worker-entry.ts', import.meta.url), { type: 'module', name: 'rhm-bench-v3-worker' }),
    onResult: (outcome) => {
      if (pendingOutcome) {
        const resolveNow = pendingOutcome;
        pendingOutcome = null;
        resolveNow(outcome);
      }
    },
    onPendingChange: (pending) => { window.__benchPending = pending; },
  }) : null;

  function scheduleAndAwait(source, hint) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingOutcome) pendingOutcome = null;
        reject(new Error('Timed out waiting for LocalCompileScheduler result'));
      }, 90_000);
      pendingOutcome = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      scheduler.schedule(source, undefined, hint, 'final', { immediate: true, documentId: 'lcp-base64-bench-doc' });
    });
  }

  function adoptRuntime(doc) {
    if (!runtimeRef) {
      runtimeRef = createLocalRuntime(doc);
      return runtimeRef;
    }
    if (runtimeRef.document !== doc) {
      const u = updateLocalRuntime(runtimeRef, doc, { notify: false });
      if (!u.ok) {
        runtimeRef = createLocalRuntime(doc);
        runtimeRecreatedOnEdit = true;
      }
    }
    return runtimeRef;
  }

  function ViewWrapper(props) {
    useEffect(() => { notifyLocalRuntime(props.runtime); });
    if (RENDERER_USES_PREPARED_HOST) {
      return createElement(PreparedDocumentView, {
        prepared: props.prepared,
        runtime: props.runtime,
        colorScheme: 'light',
        inlineImageBlobs: inlineImageBlobs,
      });
    }
    return createElement(WorkerCompiledView, {
      document: props.doc,
      runtime: props.runtime,
      colorScheme: 'light',
      inlineImageBlobs: inlineImageBlobs,
    });
  }

  const compileStartAtMs = performance.now();
  let compileMs = null;
  let runtimeAndPrepareMs = null;
  let reactAndLayoutMs = null;
  let mountEndMs = null;
  let initialCompileOk = null;

  if (RENDERER_USES_WORKER) {
    const outcome = await scheduleAndAwait(text, undefined);
    const resultReceivedAtMs = performance.now();
    compileMs = resultReceivedAtMs - compileStartAtMs;
    workerReportedDurationMs = Number.isFinite(outcome.duration) ? outcome.duration : null;
    outcomeMode = outcome.mode;
    lastDiagnostics = outcome.result.diagnostics || [];
    initialCompileOk = Boolean(outcome.result.ok);
    if (initialCompileOk) {
      const doc = outcome.result.document;
      let prepValue = doc;
      let prepareMs = 0;
      if (RENDERER_USES_PREPARED_HOST) {
        const prepStart = performance.now();
        prepValue = await prepareWorkerDocument(doc, preparedHost);
        prepareMs = performance.now() - prepStart;
      }
      runtimeAndPrepareMs = prepareMs;
      const runtime = adoptRuntime(doc);
      const commitStart = performance.now();
      flushSync(() => {
        root.render(createElement(ViewWrapper, { doc, prepared: prepValue, runtime }));
      });
      void container.offsetHeight;
      mountEndMs = performance.now();
      reactAndLayoutMs = mountEndMs - commitStart;
    } else {
      const commitStart = performance.now();
      flushSync(() => {
        root.render(createElement(ErrorSurface, { diagnostics: lastDiagnostics }));
      });
      void container.offsetHeight;
      mountEndMs = performance.now();
      reactAndLayoutMs = mountEndMs - commitStart;
      runtimeAndPrepareMs = 0;
    }
  } else {
    // local-reactive compiles synchronously inside LocalReactiveDocument render.
    const commitStart = performance.now();
    flushSync(() => {
      root.render(createElement(LocalReactiveDocument, {
        source: text,
        compilerBackend: 'v3',
        colorScheme: 'light',
        progressive: false,
        onDiagnostics: (diags) => { lastDiagnostics = diags || []; },
      }));
    });
    void container.offsetHeight;
    mountEndMs = performance.now();
    reactAndLayoutMs = mountEndMs - commitStart;
    runtimeAndPrepareMs = null;
  }

  const totalToMountMs = mountEndMs;
  const compileAndMountMs = mountEndMs - compileStartAtMs;

  await twoRaf();
  const totalToTwoFramesMs = performance.now();
  const lcpAtTwoFramesSnap = readLastLcp();
  const lcpAtTwoFramesMs = lcpAtTwoFramesSnap.last ? lcpAtTwoFramesSnap.last.startTime : null;

  // Settle point: expected images decoded (and in viewport where required) or
  // documented rejection UI present, then two animation frames and a macrotask
  // turn so post-paint PerformanceObserver notifications have been delivered.
  const expectations = scenario.requiredImageExpectations.map((exp) => ({
    alt: exp.alt,
    naturalWidth: exp.naturalWidth,
    naturalHeight: exp.naturalHeight,
  }));

  if (scenario.expectCompileOk) {
    await waitForCondition(() => {
      const article = container.querySelector('article.local-document');
      if (!article || container.querySelector('.local-inactive')) return false;
      if (!container.textContent || container.textContent.indexOf(scenario.tailMarker) === -1) return false;
      if (article.hasAttribute('data-rhm-progressive')) return false;
      if (article.querySelector('[data-rhm-deferred]')) return false;
      if (container.textContent.indexOf('Interactive value: 12.') === -1) return false;
      const snap = collectImageSnapshot(container);
      if (snap.decoded < scenario.minDecodedImages) return false;
      if (snap.viewportDecoded < scenario.minViewportDecodedImages) return false;
      const req = requiredStatus(container, expectations);
      return req.every((r) => r.decoded);
    }, 60_000, scenario.id + ' images and DOM ready');
  } else {
    await waitForCondition(() => {
      if (!container.querySelector('.local-inactive')) return false;
      return matchExpectedDiagnostic(lastDiagnostics, scenario.expectedDiagnostic);
    }, 60_000, scenario.id + ' budget diagnostic UI');
  }
  await twoRaf();
  await waitForLcpSettled(10_000);

  const settledAtMs = performance.now();
  const lcpSnap = readLastLcp();
  const lcpMs = lcpSnap.last ? lcpSnap.last.startTime : null;
  const lcpSize = lcpSnap.last && typeof lcpSnap.last.size === 'number' ? lcpSnap.last.size : null;
  const lcpElement = lcpSnap.last && lcpSnap.last.tag ? lcpSnap.last.tag : null;

  const initialCompileOkSnapshot = initialCompileOk !== null ? initialCompileOk : !container.querySelector('.local-inactive');
  const initialDiagnosticsSnapshot = summarizeDiagList(lastDiagnostics);

  const preSnap = collectImageSnapshot(container);
  const reqBefore = requiredStatus(container, expectations);
  const preImgs = preSnap.imgs;
  const preMap = new Map(preImgs.map((el, i) => [el, i]));
  const preSrcs = preImgs.map((el) => el.getAttribute('src'));

  // Switch wire accounting to edit phase before issuing the edit.
  if (window.__wireState) window.__wireState.phase = 'edit';

  let editPerformed = false;
  let editCompileOk = null;
  let editWorkerRoundTripMs = null;
  let editPrepareMs = null;
  let editCommitMs = null;
  let editTotalToDomMs = null;
  let editTwoFramesMs = null;
  let postEditSettleFromEditStartMs = null;
  let editOutcomeCount = 0;
  let retainedSameNodeCount = null;
  let retainedSameNodeAndSrcCount = null;
  let beforeEditImageCount = null;
  let beforeEditNodeAndSrcRetainedCount = null;
  let allAltsNodeAndSrcRetainedCount = null;
  let perImageRetention = null;
  let postDomImageCount = null;
  let postDecodedImageCount = null;
  let postEditRequiredDecodedCount = null;
  let editDiagnostics = [];

  if (scenario.expectCompileOk) {
    editPerformed = true;
    const marker = '\\n\\n## Benchmark Token\\n\\nWarm edit revision ALPHA.';
    const editFrom = scenario.editFrom;
    const editedText = text.slice(0, editFrom) + marker + text.slice(editFrom);
    const editRange = { from: editFrom, to: editFrom, insert: marker };
    const editStartMs = performance.now();

    if (RENDERER_USES_WORKER) {
      const outcome2 = await scheduleAndAwait(editedText, { baseSource: text, edit: editRange });
      const receivedAtMs = performance.now();
      editWorkerRoundTripMs = receivedAtMs - editStartMs;
      editWorkerReportedDurationMs = Number.isFinite(outcome2.duration) ? outcome2.duration : null;
      editOutcomeMode = outcome2.mode;
      editOutcomeCount = outcome2.result ? 1 : 0;
      editCompileOk = Boolean(outcome2.result.ok);
      editDiagnostics = outcome2.result.diagnostics || [];
      lastDiagnostics = editDiagnostics;
      if (!editCompileOk) {
        throw new Error(scenario.id + ' warm edit compile failed: ' + JSON.stringify(summarizeDiagList(editDiagnostics)));
      }
      const doc2 = outcome2.result.document;
      let prep2 = doc2;
      const prepStart = performance.now();
      if (RENDERER_USES_PREPARED_HOST) prep2 = await prepareWorkerDocument(doc2, preparedHost);
      editPrepareMs = performance.now() - prepStart;
      const runtime = adoptRuntime(doc2);
      const c0 = performance.now();
      flushSync(() => {
        root.render(createElement(ViewWrapper, { doc: doc2, prepared: prep2, runtime }));
      });
      void container.offsetHeight;
      editCommitMs = performance.now() - c0;
      await waitForCondition(() => Boolean(container.textContent && container.textContent.indexOf('Warm edit revision ALPHA.') !== -1), 30_000, 'edited prose marker in DOM');
      editTotalToDomMs = performance.now() - editStartMs;
    } else {
      flushSync(() => {
        root.render(createElement(LocalReactiveDocument, {
          source: editedText,
          compilerBackend: 'v3',
          colorScheme: 'light',
          progressive: false,
          onDiagnostics: (diags) => { lastDiagnostics = diags || []; editDiagnostics = diags || []; },
        }));
      });
      void container.offsetHeight;
      editCommitMs = performance.now() - editStartMs;
      editCompileOk = !container.querySelector('.local-inactive') && Boolean(container.textContent && container.textContent.indexOf('Warm edit revision ALPHA.') !== -1);
      if (!editCompileOk) {
        await waitForCondition(() => Boolean(container.textContent && container.textContent.indexOf('Warm edit revision ALPHA.') !== -1), 30_000, 'local-reactive edited prose marker');
      }
      editTotalToDomMs = performance.now() - editStartMs;
    }

    await raf();
    await raf();
    editTwoFramesMs = performance.now() - editStartMs;

    const postSnap = collectImageSnapshot(container);
    postDomImageCount = postSnap.domCount;
    postDecodedImageCount = postSnap.decoded;
    const postImgs = postSnap.imgs;
    let sameNode = 0;
    let sameNodeAndSrc = 0;
    for (const el of postImgs) {
      if (preMap.has(el)) {
        sameNode += 1;
        const idx = preMap.get(el);
        if ((el.getAttribute('src') || '') === (preSrcs[idx] || '')) sameNodeAndSrc += 1;
      }
    }
    retainedSameNodeCount = sameNode;
    retainedSameNodeAndSrcCount = sameNodeAndSrc;

    // Per-alt identity and src retention (alts are unique per scenario fixture).
    const postByAlt = new Map(postImgs.map((el) => [el.getAttribute('alt') || '', el]));
    const beforeSet = new Set(scenario.beforeEditAlts || []);
    let beforeCount = 0, beforeKept = 0, allAltsKept = 0;
    perImageRetention = [];
    for (let i = 0; i < preImgs.length; i += 1) {
      const el = preImgs[i];
      const alt = el.getAttribute('alt') || '';
      const postEl = postByAlt.get(alt);
      const sameDom = Boolean(postEl && postEl === el);
      const sameSrc = Boolean(postEl && (postEl.getAttribute('src') || '') === (preSrcs[i] || ''));
      const isBeforeEdit = beforeSet.has(alt);
      if (isBeforeEdit) {
        beforeCount += 1;
        if (sameDom && sameSrc) beforeKept += 1;
      }
      if (sameDom && sameSrc) allAltsKept += 1;
      perImageRetention.push({ alt, beforeEditPosition: isBeforeEdit, sameDomNode: sameDom, sameSrc });
    }
    beforeEditImageCount = beforeCount;
    beforeEditNodeAndSrcRetainedCount = beforeKept;
    allAltsNodeAndSrcRetainedCount = allAltsKept;

    // After primary edit timings, confirm required images are decoded post-edit.
    await waitForCondition(() => {
      const req = requiredStatus(container, expectations);
      return req.every((r) => r.decoded);
    }, 30_000, scenario.id + ' post-edit required images decoded');
    postEditRequiredDecodedCount = requiredStatus(container, expectations).filter((r) => r.decoded).length;
    postEditSettleFromEditStartMs = performance.now() - editStartMs;
  }

  // All timing for initial load and edit has completed. Serialize saved wire
  // message references now so JSON sizing never perturbs measured windows.
  const initialWire = wireStatsForPhase('initial');
  const editWire = scenario.expectCompileOk ? wireStatsForPhase('edit') : null;

  window.removeEventListener('error', onPageError);
  scheduler?.dispose();

  const hasVisibleText = Boolean((container.innerText || '').trim().length);
  return {
    renderer,
    scenarioId: scenario.id,
    inlineImageBlobsRequested: scenario.inlineImageBlobs,
    inlineImageBlobsEffective: inlineImageBlobs,
    fetchMs,
    moduleStartMs,
    moduleReadyMs: moduleStartMs,
    compileStartAtMs,
    compileMs,
    runtimeAndPrepareMs,
    reactAndLayoutMs,
    compileAndMountMs,
    totalToMountMs,
    totalToTwoFramesMs,
    settledAtMs,
    settledFromCompileStartMs: settledAtMs - compileStartAtMs,
    lcpMs,
    lcpFromCompileStartMs: lcpMs !== null ? lcpMs - compileStartAtMs : null,
    lcpAtTwoFramesMs,
    lcpSize,
    lcpElement,
    lcpEntryCount: lcpSnap.count,
    lcpSupported: lcpSnap.supported,
    lcpReadAtMs: lcpSnap.readAtMs,
    compileOk: initialCompileOkSnapshot,
    compileMode: outcomeMode || 'main-thread',
    workerReportedDurationMs,
    diagnostics: initialDiagnosticsSnapshot,
    initialDiagnostics: initialDiagnosticsSnapshot,
    editDiagnostics: editPerformed ? summarizeDiagList(editDiagnostics) : undefined,
    domImageCount: preSnap.domCount,
    decodedImageCount: preSnap.decoded,
    viewportImageCount: preSnap.viewportCount,
    viewportDecodedImageCount: preSnap.viewportDecoded,
    blobUrlImageCount: preSnap.blobCount,
    dataUrlImageCount: preSnap.dataCount,
    requiredImageDetails: reqBefore,
    hasVisibleText,
    editPerformed,
    editCompileOk,
    editWorkerRoundTripMs,
    editWorkerReportedDurationMs,
    editOutcomeMode,
    editPrepareMs,
    editCommitMs,
    editTotalToDomMs,
    editTwoFramesMs,
    postEditSettleFromEditStartMs,
    preEditImageCount: preImgs.length,
    beforeEditImageCount,
    beforeEditNodeAndSrcRetainedCount,
    allAltsNodeAndSrcRetainedCount,
    perImageRetention,
    postDomImageCount,
    postDecodedImageCount,
    postEditRequiredDecodedCount,
    retainedSameNodeCount,
    retainedSameNodeAndSrcCount,
    imageNodeRetentionRatio: preImgs.length > 0 && retainedSameNodeCount !== null ? retainedSameNodeCount / preImgs.length : null,
    runtimeRecreatedOnEdit,
    initialWire,
    editWire,
    pageErrors,
  };
};

window.__benchReady = true;
`;

  if (renderer === 'worker-prepared') {
    return `
import { createElement, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { LocalCompileScheduler } from '@rhemlet/engine/worker-client';
import {
  prepareWorkerDocument,
  PreparedDocumentView,
  createPreparedWorkerHost,
  createLocalRuntime,
  updateLocalRuntime,
  notifyLocalRuntime,
} from '@rhemlet/engine/react/prepared';
import '@rhemlet/engine/styles.css';
const RENDERER_USES_WORKER = true;
const RENDERER_USES_PREPARED_HOST = true;
const LocalReactiveDocument = null;
const WorkerCompiledView = null;
${commonBody}
`;
  }
  if (renderer === 'worker-render') {
    return `
import { createElement, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { LocalCompileScheduler } from '@rhemlet/engine/worker-client';
import {
  LocalDocumentView,
  createLocalRuntime,
  updateLocalRuntime,
  notifyLocalRuntime,
} from '@rhemlet/engine/react/worker-render';
import '@rhemlet/engine/styles.css';
const RENDERER_USES_WORKER = true;
const RENDERER_USES_PREPARED_HOST = false;
const LocalReactiveDocument = null;
const WorkerCompiledView = LocalDocumentView;
const prepareWorkerDocument = null;
const PreparedDocumentView = null;
const createPreparedWorkerHost = null;
${commonBody}
`;
  }
  return `
import { createElement, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { LocalReactiveDocument } from '@rhemlet/engine/react';
import '@rhemlet/engine/styles.css';
const RENDERER_USES_WORKER = false;
const RENDERER_USES_PREPARED_HOST = false;
const LocalCompileScheduler = null;
const WorkerCompiledView = null;
const prepareWorkerDocument = null;
const PreparedDocumentView = null;
const createPreparedWorkerHost = null;
const createLocalRuntime = null;
const updateLocalRuntime = null;
const notifyLocalRuntime = null;
${commonBody}
`;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.md': 'text/plain; charset=utf-8',
};

function runChildScript(args, marker) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', rejectChild);
    child.once('close', (code) => {
      if (code !== 0) {
        rejectChild(new Error(`Child exited ${code}: ${args.join(' ')}\n${stderr}\n${stdout.slice(-2000)}`));
        return;
      }
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith(marker));
      if (!line) {
        rejectChild(new Error(`Child produced no ${marker} output:\n${stdout.slice(-2000)}\n${stderr}`));
        return;
      }
      try {
        resolveChild(JSON.parse(line.slice(marker.length)));
      } catch (err) {
        rejectChild(err);
      }
    });
  });
}

const nodeResults = {};
const budgetChecks = await runChildScript(['--__budget-checks'], '__BUDGET_CHECKS_JSON__');
console.log('[budget-checks] all boundary and destination-vs-code checks passed');

await mkdir(tmpRoot, { recursive: true });
const sourceDir = resolve(tmpRoot, 'sources');
await mkdir(sourceDir, { recursive: true });
for (const s of selectedScenarios) {
  const filePath = resolve(sourceDir, `${s.id}.rmd`);
  await writeFile(filePath, s._source, 'utf8');
  const t0 = performance.now();
  const nodeRes = await runChildScript(
    ['--__node-worker', filePath, String(samples), s.expectCompileOk ? '1' : '0', String(s.imageCount), JSON.stringify(s.expectedDiagnostic)],
    '__NODE_BENCH_JSON__',
  );
  nodeResults[s.id] = nodeRes;
  const wallMs = performance.now() - t0;
  console.log(
    `[node] ${s.id}: ok=${nodeRes.ok} cold=${nodeRes.coldCompileMs}ms first=${nodeRes.sessionFirstMs}ms ` +
    `warmP50=${nodeRes.warmEditMs?.medianMs}ms route=${nodeRes.route} editRoute=${nodeRes.editRoute} ` +
    `images=${nodeRes.inlineImageNodeCount}/${s.imageCount} irKiB=${nodeRes.irNodesJsonKiB} rss=${nodeRes.peakRssMiB}MiB (${round(wallMs, 0)}ms wall)`,
  );
}

// Public scenario metadata written to report (strip internal _source).
const scenarioPublicMeta = selectedScenarios.map(({ _source, ...rest }) => rest);

const report = {
  generatedAt: new Date().toISOString(),
  packageVersion: pkgJson.version,
  commit,
  environment: {
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? null,
    cpuCount: cpus().length,
    browserVersion: null,
    viewport: '1440x1000',
    viewportWidth: 1440,
    viewportHeight: 1000,
    channel: channel ?? 'chromium-bundled',
    samples,
    warmupsPerCombination: 1,
    renderers,
  },
  limits: {
    ...LIMITS,
    mayContainInlineImagesMaxSourceCodeUnits: MAX_SOURCE_CHARS,
    referencePrefix: REFERENCE_PREFIX,
    blobPreviewDataUrlSrcLengthThreshold: BLOB_SRC_LENGTH_THRESHOLD,
    blobPreviewIntersectionRootMargin: '400px',
    workerReuseSourceMinSourceCharsExclusive: WORKER_REUSE_SOURCE_MIN_CHARS_EXCLUSIVE,
  },
  methodology: {
    build: 'Vite production bundles (target es2022, assetsInlineLimit 0, process.env.NODE_ENV=production, buildExportAliases from package.json exports, React plugin, worker.format es) built separately per renderer into temporary artifacts directory and served via local node:http server with Cache-Control: no-store. Scenario Markdown is fetched from /sources/<id>.rmd at run time (fetchMs reported separately) so multi-megabyte Base64 strings never inflate initial HTML/JS bundles. Bundle initialJsGzipKiB and initialCssGzipKiB follow benchmark-assemblies-browser.mjs (HTML <script src> + <link rel=modulepreload> JS and <link rel=stylesheet> CSS, gzip level 9); async chunks (Worker bundle, lazy Standard view chunks, fallback chunks) are excluded from initial figures and reported separately in nonInitialJsGzipKiB and nonInitialJsFiles (sorted by gzipBytes).',
    viewport: '1440x1000, colorScheme light, serviceWorkers blocked. Fresh browser context per run; 1 warmup context per (renderer, scenario) pair excluded from stats, then interleaved rotated sampling order across active (renderer, scenario) pairs.',
    lcp: 'PerformanceObserver({ type: "largest-contentful-paint", buffered: true }) registered via context.addInitScript before document scripts run. Records count and last entry { startTime, size, tag } (tag captured synchronously in observer callback). Two LCP read points are recorded before any synthetic user input: (1) lcpAtTwoFramesMs read immediately after mount + 2 rAF (no extra yield; may be null if the first post-paint LCP notification task has not yet run by that instant), matching the assemblies benchmark two-frame completion point; (2) lcpMs (primary) read at content settle: after scenario DOM completeness plus required images having complete && naturalWidth > 0 (and viewport-decoded minimum where configured), then 2 rAF, then yielding post-paint frames (rAF + setTimeout 0) until the last LCP entry startTime is unchanged across 3 consecutive painted frames (10s cap) so post-paint observer delivery tasks run without racing image paint. lcpMs is entry startTime in ms relative to navigation performance.timeOrigin (same clock as totalToTwoFramesMs); lcpFromCompileStartMs = lcpMs - compileStartAtMs. LCP entries stop on first user input; none occurs before LCP reads.',
    stages: 'moduleReadyMs is moduleStartMs (performance.now() at top of entry module after static imports evaluate, matching benchmark-assemblies-browser.mjs). compileAndMountMs = mountEndMs - compileStartAtMs. For worker-prepared and worker-render, compileStartAtMs precedes scheduler.schedule(source, undefined, hint, "final", { immediate: true, documentId }) and mountEndMs follows Worker onResult receipt, prepareWorkerDocument (worker-prepared only, also reported as runtimeAndPrepareMs), updateLocalRuntime adoption, flushSync React commit and forced layout. compileMs = Worker onResult receipt minus compileStartAtMs. For local-reactive, LocalReactiveDocument compiles synchronously inside render so compileMs is null and compileAndMountMs covers main-thread compile + flushSync commit (same convention as benchmark-assemblies-browser.mjs standard-* rows). totalToMountMs = mountEndMs and totalToTwoFramesMs are performance.now() timestamps on timeOrigin clock.',
    budgets: 'Limits are read from src/contracts/limits.ts: MAX_LOCAL_DOCUMENT_LENGTH (1,000,000 UTF-16 code units of body after replacing each inline image data URL with rhm-image:<i>), MAX_INLINE_IMAGE_BYTES (16 MiB = 16,777,216 decoded PNG file bytes per image, inclusive), MAX_INLINE_TOTAL_BYTES (128 MiB = 134,217,728 decoded bytes total, inclusive). Code fences and ordinary links count toward the 1,000,000 body budget. Presentation threshold in src/react/rendering/document/render-nodes.tsx: InlineImagePreview (Blob URL via IntersectionObserver rootMargin 400px) is chosen only when inlineImageBlobs && mode interactive && node.inlineImageRange && src.length >= 65,536; smaller or default images use ZoomableImage with direct data: URL and loading="lazy". LocalReactiveDocument (local-reactive renderer) does not expose inlineImageBlobs and therefore runs only inlineImageBlobs=false scenarios.',
    edit: 'For expectCompileOk scenarios, after initial LCP capture a prose block ("\n\n## Benchmark Token\n\nWarm edit revision ALPHA.") is inserted at editFrom (a paragraph boundary maximizing distance to any image span). The full next string and UTF-16 edit range { from, to, insert } are constructed before editStartMs. Worker renderers pass hint { baseSource, edit } and phase "final" (patch-v1 uses UTF-16 edit requests once baseline exists). Measured editTotalToDomMs (editStartMs to edited text present in committed DOM), editCommitMs (flushSync render + layout), editWorkerRoundTripMs (schedule() to onResult receipt; null for local-reactive), editTwoFramesMs (editStartMs to 2 rAF after DOM verification). Image source reuse is measured via DOM node identity (===) and getAttribute("src") equality: images located before editFrom retain their sequential node.id on full-compile fallback and are asserted to keep exact DOM node and src (beforeEditNodeAndSrcRetainedCount); images located after an insertion point can receive shifted sequential node.id values (render-nodes.tsx nodeKey uses node.id), so perImageRetention, allAltsNodeAndSrcRetainedCount and retainedSameNodeCount record observed node/src retention for all images without assuming post-insertion IDs are unchanged. After primary edit timings, postEditSettleFromEditStartMs and postEditRequiredDecodedCount confirm required images are decoded after edit. Over-budget guard scenarios skip browser edit and instead verify rejection diagnostics.',
    workerWire: 'Non-perturbing passive observation: context.addInitScript wraps window.Worker with a Proxy construct trap that attaches a passive "message" listener with { capture: true } (runs before non-capture worker.onmessage, which mutates ev.data.result in place to restore sourceOmitted payloads) and wraps Worker.prototype.postMessage to record outgoing requests for the current phase ("initial" vs "edit"). On response arrival the listener stores only shallow object-shell snapshots of envelope/result/document (O(key count) property copies sharing immutable string references; no JSON.stringify and no string copies during timed windows). After all timing completes, requestJsonBytes / responseJsonBytes are computed as UTF-8 byte length of JSON.stringify(snapshot) — a JSON-equivalent byte proxy of structured-clone postMessage payloads — alongside exact non-proxy counts: requestSourceCharsSent (UTF-16 code units of full source string sent in requests; 0 on patch edit requests), responseDocumentSourceCharsOnWire (UTF-16 code units of result.document.source received on wire; 0 when sourceOmitted=true), requestSourceStringCount, requestEditCount, responseSourceOmittedCount (worker omitted document.source and client restored from request source), responsePatchCount (patch-v1 responses).',
    node: 'Each scenario compiles in a fresh child Node process importing dist-library/rhemlet.js (compileLocal(source, undefined, { backend: "v3" }) cold; createLocalCompileSession({ backend: "v3" }) session first compile; 2 warmups then --samples warm session.compile(edited) edits toggling ALPHA/BRAVO at a paragraph boundary farthest from image spans). Inline image nodes are checked for inlineImageRange and compact IR (irNodesJsonChars). Over-budget scenarios assert ok=false and local.budget inlineImage diagnostics on cold, session-first and warm edits.',
    summaries: 'summarize uses nearest-rank percentiles { n, medianMs, p50Ms, p95Ms, minMs, maxMs }; count summaries use { n, median, p50, p95, min, max }. LCP P50/P95 for quick access are also mirrored as lcpP50Ms and lcpP95Ms on each browser result.',
    renderers: {
      'worker-prepared': 'LocalCompileScheduler (@rhemlet/engine/worker-client) + startCompilerV3Worker in dedicated module Worker (@rhemlet/engine/compiler/v3) + prepareWorkerDocument / PreparedDocumentView / createPreparedWorkerHost (@rhemlet/engine/react/prepared), styles via @rhemlet/engine/styles.css.',
      'worker-render': 'LocalCompileScheduler (@rhemlet/engine/worker-client) + startCompilerV3Worker + LocalDocumentView (@rhemlet/engine/react/worker-render eager Standard views on Worker IR), styles via @rhemlet/engine/styles.css.',
      'local-reactive': 'LocalReactiveDocument (@rhemlet/engine/react) with compilerBackend="v3", progressive=false, styles via @rhemlet/engine/styles.css (main-thread session compile + Standard views).',
    },
  },
  budgetChecks,
  scenarios: scenarioPublicMeta,
  bundles: {},
  node: nodeResults,
  browser: {},
};

let server;
let browser;
try {
  // Confirm dist-library exists before building harnesses.
  await readFile(resolve(distLibDir, 'rhemlet.js'), 'utf8');
  const aliases = buildExportAliases();

  const bundleSizes = {};
  for (const renderer of renderers) {
    const srcDir = resolve(tmpRoot, renderer, 'src');
    const distDir = resolve(tmpRoot, renderer, 'dist');
    await mkdir(srcDir, { recursive: true });
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LCP Base64 ${renderer}</title></head><body><div id="root"></div><script type="module" src="./entry.ts"></script></body></html>`;
    await writeFile(resolve(srcDir, 'index.html'), html);
    await writeFile(resolve(srcDir, 'entry.ts'), makeBrowserEntrySource(renderer));
    await writeFile(resolve(srcDir, 'worker-entry.ts'), WORKER_ENTRY_SOURCE);
    await build({
      configFile: false,
      root: srcDir,
      base: './',
      publicDir: false,
      logLevel: 'error',
      plugins: [react()],
      define: { 'process.env.NODE_ENV': '"production"' },
      resolve: {
        alias: aliases,
        dedupe: ['react', 'react-dom'],
      },
      worker: {
        format: 'es',
      },
      build: {
        outDir: distDir,
        emptyOutDir: true,
        target: 'es2022',
        assetsInlineLimit: 0,
      },
    });
    bundleSizes[renderer] = await measureBundleSizes(distDir);
  }
  report.bundles = bundleSizes;

  const distByRenderer = new Map(renderers.map((r) => [r, resolve(tmpRoot, r, 'dist')]));

  server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const reqPath = decodeURIComponent(url.pathname);
      if (reqPath === '/favicon.ico') { res.writeHead(204).end(); return; }
      if (reqPath.startsWith('/sources/')) {
        const name = reqPath.slice('/sources/'.length);
        if (!name.endsWith('.rmd') || name.includes('/') || name.includes('\\')) { res.writeHead(404).end(); return; }
        const id = name.slice(0, -'.rmd'.length);
        if (!SCENARIO_BY_ID.has(id)) { res.writeHead(404).end(); return; }
        const buf = await readFile(resolve(sourceDir, name));
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(buf);
        return;
      }
      const segments = reqPath.split('/').filter(Boolean);
      const rendererId = segments[0];
      if (!distByRenderer.has(rendererId)) { res.writeHead(404).end(); return; }
      const distDir = distByRenderer.get(rendererId);
      const relPath = segments.slice(1).join('/') || 'index.html';
      const filePath = resolve(distDir, relPath);
      if (!filePath.startsWith(distDir + sep) && filePath !== join(distDir, 'index.html')) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(filePath);
      res.setHeader('Content-Type', MIME_TYPES[extname(filePath)] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({
    headless: true,
    ...(channel ? { channel } : {}),
  });
  report.environment.browserVersion = browser.version();

  async function measureOnce(renderer, scenario) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    await context.addInitScript(() => {
      // LCP observer before any document script.
      const lcpState = { supported: false, count: 0, last: null };
      window.__lcpState = lcpState;
      if (typeof PerformanceObserver !== 'undefined'
        && Array.isArray(PerformanceObserver.supportedEntryTypes)
        && PerformanceObserver.supportedEntryTypes.includes('largest-contentful-paint')) {
        try {
          const observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              lcpState.count += 1;
              lcpState.last = {
                startTime: entry.startTime,
                size: typeof entry.size === 'number' ? entry.size : null,
                tag: entry.element && entry.element.tagName ? entry.element.tagName.toLowerCase() : null,
              };
            }
          });
          observer.observe({ type: 'largest-contentful-paint', buffered: true });
          lcpState.supported = true;
        } catch (error) {
          lcpState.error = String(error);
        }
      }

      // Passive Worker wire observer (keeps object references only; no serialization).
      const wire = {
        phase: 'initial',
        refs: { initial: [], edit: [] },
        errorEvents: 0,
      };
      window.__wireState = wire;
      const origPost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(data) {
        try {
          const bucket = wire.refs[wire.phase] || wire.refs.initial;
          bucket.push({ dir: 'req', data });
        } catch { /* ignore bookkeeping failure */ }
        return origPost.call(this, data);
      };
      const NativeWorker = window.Worker;
      window.Worker = new Proxy(NativeWorker, {
        construct(Target, args) {
          const worker = Reflect.construct(Target, args, Target);
          try {
            // capture: true at-target listeners run before non-capture handlers
            // (worker.onmessage), which mutate ev.data.result in place to restore
            // sourceOmitted payloads. Snapshot only shallow object shells (O(key
            // count), shared string references, zero serialization) so deferred
            // sizing reflects the exact object received over postMessage.
            worker.addEventListener('message', (ev) => {
              try {
                const d = ev.data;
                let snap = d;
                if (d && typeof d === 'object') {
                  if (d.result && typeof d.result === 'object') {
                    const doc = d.result.document;
                    snap = {
                      ...d,
                      result: {
                        ...d.result,
                        document: doc && typeof doc === 'object' ? { ...doc } : doc,
                      },
                    };
                  } else {
                    snap = { ...d };
                  }
                }
                const bucket = wire.refs[wire.phase] || wire.refs.initial;
                bucket.push({ dir: 'res', data: snap });
              } catch { /* ignore bookkeeping failure */ }
            }, { capture: true });
            worker.addEventListener('error', () => { wire.errorEvents += 1; });
            worker.addEventListener('messageerror', () => { wire.errorEvents += 1; });
          } catch { /* ignore bookkeeping failure */ }
          return worker;
        },
      });
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(120_000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(`${origin}/${renderer}/index.html?bench=1`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__benchReady === true, undefined, { timeout: 60_000 });

      const effectiveBlobs = effectiveInlineImageBlobs(renderer, scenario);
      // Required image expectations with per-renderer expected src kind.
      const expectations = scenario.requiredImageExpectations.map((exp) => ({
        alt: exp.alt,
        naturalWidth: exp.naturalWidth,
        naturalHeight: exp.naturalHeight,
        expectedSrcKind: renderer === 'local-reactive' ? 'data' : exp.blobExpectedSrcKind,
      }));
      // Pass srcKind expectation into meta.scenario for in-page assertions.
      const metaScenario = {
        id: scenario.id,
        expectCompileOk: scenario.expectCompileOk,
        expectedDiagnostic: scenario.expectedDiagnostic,
        sourceChars: scenario.sourceChars,
        tailMarker: scenario.tailMarker,
        editFrom: scenario.editFrom,
        minDecodedImages: scenario.minDecodedImages,
        minViewportDecodedImages: scenario.minViewportDecodedImages,
        beforeEditAlts: scenario.beforeEditAlts,
        requiredImageExpectations: expectations.map((e) => ({
          alt: e.alt,
          naturalWidth: e.naturalWidth,
          naturalHeight: e.naturalHeight,
        })),
      };

      const row = await page.evaluate(
        (meta) => window.__runLcpBase64Bench(meta),
        {
          scenario: metaScenario,
          renderer,
          inlineImageBlobs: effectiveBlobs,
          expectedLoadedSrcKind: expectations[0]?.expectedSrcKind ?? null,
        },
      );

      // Node-side validation of every sample's contract and metrics.
      assert.deepEqual(row.pageErrors, [], `${renderer}/${scenario.id} page errors: ${row.pageErrors.join('; ')}`);
      assert.deepEqual(errors, [], `${renderer}/${scenario.id} browser errors: ${errors.join('; ')}`);
      assert.equal(row.initialWire.workerErrorEvents, 0, `${renderer}/${scenario.id} worker error events`);

      if (scenario.expectCompileOk) {
        assert.equal(row.compileOk, true, `${renderer}/${scenario.id} expected compileOk=true`);
        if (renderer !== 'local-reactive') {
          assert.equal(row.compileMode, 'worker', `${renderer}/${scenario.id} expected compileMode=worker, got ${row.compileMode}`);
          assert.equal(row.editOutcomeMode, 'worker', `${renderer}/${scenario.id} expected editOutcomeMode=worker`);
        } else {
          assert.equal(row.compileMode, 'main-thread');
        }
        assert.ok(row.requiredImageDetails.every((d) => d.found && d.decoded && d.complete), `${scenario.id} required images not all decoded`);
        assert.ok(row.requiredImageDetails.every((d) => d.naturalWidth === scenario.requiredImageExpectations.find((e) => e.alt === d.alt)?.naturalWidth), `${scenario.id} naturalWidth mismatch`);
        assert.ok(row.requiredImageDetails.every((d, idx) => d.srcKind === expectations[idx].expectedSrcKind), `${scenario.id} required image srcKind mismatch: got ${JSON.stringify(row.requiredImageDetails.map((d) => d.srcKind))}, expected ${JSON.stringify(expectations.map((e) => e.expectedSrcKind))}`);
        assert.ok(row.decodedImageCount >= scenario.minDecodedImages, `${scenario.id} decodedImageCount ${row.decodedImageCount} < ${scenario.minDecodedImages}`);
        assert.ok(row.viewportDecodedImageCount >= scenario.minViewportDecodedImages, `${scenario.id} viewportDecodedImageCount ${row.viewportDecodedImageCount} < ${scenario.minViewportDecodedImages}`);
        assert.equal(row.editPerformed, true);
        assert.equal(row.editCompileOk, true, `${scenario.id} editCompileOk expected true`);
        assert.ok(row.hasVisibleText);

        if (renderer !== 'local-reactive') {
          // patch-v1 on warm edit: UTF-16 edit request (no full Base64 source), tiny wire request.
          assert.equal(row.editWire.requestSourceStringCount, 0, `${scenario.id} edit sent full source string to worker`);
          assert.ok(row.editWire.requestEditCount >= 1, `${scenario.id} edit did not use UTF-16 edit request`);
          assert.ok(row.editWire.requestJsonBytes < 8192, `${scenario.id} edit request JSON bytes ${row.editWire.requestJsonBytes} unexpectedly large`);
          assert.ok(row.editWire.responsePatchCount >= 1, `${scenario.id} edit did not receive patch response`);
          assert.equal(row.editWire.responseDocumentSourceCharsOnWire, 0, `${scenario.id} patch response carried full document.source`);
          // worker-handler-core.ts reuseSource omits result.document.source on full
          // responses only when source.length > 100_000.
          const expectSourceOmitted = scenario.sourceChars > WORKER_REUSE_SOURCE_MIN_CHARS_EXCLUSIVE ? 1 : 0;
          assert.equal(row.initialWire.responseSourceOmittedCount, expectSourceOmitted, `${scenario.id} unexpected sourceOmitted count`);
          assert.equal(
            row.initialWire.responseDocumentSourceCharsOnWire,
            expectSourceOmitted ? 0 : scenario.sourceChars,
            `${scenario.id} wire result.document.source chars mismatch under reuseSource`,
          );
          assert.equal(row.initialWire.requestSourceCharsSent, scenario.sourceChars, `${scenario.id} initial request source chars mismatch`);
        }
        // Every image located before the edit keeps its exact DOM node and src string.
        assert.equal(row.beforeEditNodeAndSrcRetainedCount, row.beforeEditImageCount, `${scenario.id} pre-edit-position images failed DOM node/src retention: ${JSON.stringify(row.perImageRetention)}`);
        assert.equal(row.beforeEditImageCount, scenario.beforeEditAlts.length, `${scenario.id} expected all beforeEditAlts images mounted before edit`);
        // All required images remain decoded after the edit settles.
        assert.equal(row.postEditRequiredDecodedCount, scenario.requiredLoadedAlts.length, `${scenario.id} required images not decoded after edit`);
        // When the edit follows all images, no image IDs shift and all images retain node + src.
        if (scenario.beforeEditAlts.length === scenario.imageCount) {
          assert.equal(row.allAltsNodeAndSrcRetainedCount, row.preEditImageCount, `${scenario.id} expected 100% image node+src retention when all images precede edit`);
        }
      } else {
        assert.equal(row.compileOk, false, `${scenario.id} expected compile rejection`);
        assert.equal(row.domImageCount, 0, `${scenario.id} rejected document rendered <img> elements`);
        assert.equal(row.decodedImageCount, 0, `${scenario.id} rejected document decoded images`);
        assert.ok(hasExpectedBudgetDiagnostic(row.diagnostics, scenario.expectedDiagnostic), `${scenario.id} browser rejection diagnostics mismatch: ${JSON.stringify(row.diagnostics)}`);
        assert.equal(row.editPerformed, false);
      }

      assert.equal(row.lcpSupported, true, `${scenario.id} LCP PerformanceObserver not supported`);
      if (row.hasVisibleText || scenario.expectLcp) {
        assert.ok(Number.isFinite(row.lcpMs) && row.lcpMs > 0, `${scenario.id} missing positive LCP when content exists: ${JSON.stringify({
          lcpMs: row.lcpMs,
          lcpAtTwoFramesMs: row.lcpAtTwoFramesMs,
          lcpEntryCount: row.lcpEntryCount,
          lcpSupported: row.lcpSupported,
          totalToMountMs: row.totalToMountMs,
          totalToTwoFramesMs: row.totalToTwoFramesMs,
          compileStartAtMs: row.compileStartAtMs,
          settledAtMs: row.settledAtMs,
          lcpReadAtMs: row.lcpReadAtMs,
          compileMode: row.compileMode,
          compileMs: row.compileMs,
          domImageCount: row.domImageCount,
          decodedImageCount: row.decodedImageCount,
        })}`);
      }

      return row;
    } finally {
      await context.close();
    }
  }

  // Active (renderer, scenario) pairs for interleaved sampling.
  const pairs = [];
  for (const renderer of renderers) {
    for (const scenario of selectedScenarios) {
      if (rendererRunsScenario(renderer, scenario)) pairs.push({ renderer, scenario });
    }
  }
  report.skippedRendererScenarioPairs = [];
  for (const renderer of renderers) {
    for (const scenario of selectedScenarios) {
      if (!rendererRunsScenario(renderer, scenario)) {
        report.skippedRendererScenarioPairs.push({
          renderer,
          scenarioId: scenario.id,
          reason: 'LocalReactiveDocument does not expose inlineImageBlobs; pair omitted rather than mislabeled.',
        });
      }
    }
  }

  // Warmups (excluded from stats).
  const tWarm = performance.now();
  for (const pair of pairs) {
    await measureOnce(pair.renderer, pair.scenario);
  }
  console.log(`[warmup] ${pairs.length} combinations warmed in ${round((performance.now() - tWarm) / 1000, 1)}s`);

  const raw = new Map(pairs.map((p) => [`${p.renderer}/${p.scenario.id}`, []]));
  for (let sampleIdx = 0; sampleIdx < samples; sampleIdx += 1) {
    const shift = sampleIdx % pairs.length;
    const order = pairs.slice(shift).concat(pairs.slice(0, shift));
    for (const pair of order) {
      const t0 = performance.now();
      const row = await measureOnce(pair.renderer, pair.scenario);
      raw.get(`${pair.renderer}/${pair.scenario.id}`).push(row);
      const perRunSec = (performance.now() - t0) / 1000;
      console.log(
        `[browser] sample=${sampleIdx + 1}/${samples} ${pair.renderer}/${pair.scenario.id}: ` +
        `mount=${round(row.compileAndMountMs, 1)}ms twoF=${round(row.totalToTwoFramesMs, 1)}ms ` +
        `lcp=${round(row.lcpMs, 1)}ms (${row.lcpElement}) lcp2f=${round(row.lcpAtTwoFramesMs, 1)}ms ` +
        `imgs=${row.decodedImageCount}/${row.domImageCount} ` +
        `editDom=${row.editTotalToDomMs === null ? 'n/a' : round(row.editTotalToDomMs, 1) + 'ms'} ` +
        `editReqKiB=${row.editWire ? row.editWire.requestJsonKiB : 'n/a'} editResKiB=${row.editWire ? row.editWire.responseJsonKiB : 'n/a'} ` +
        `imgSameNode=${row.retainedSameNodeCount ?? 'n/a'}/${row.preEditImageCount} (${perRunSec.toFixed(2)}s wall)`,
      );
    }
  }

  const msStageKeys = [
    'fetchMs',
    'moduleReadyMs',
    'compileMs',
    'runtimeAndPrepareMs',
    'reactAndLayoutMs',
    'compileAndMountMs',
    'totalToMountMs',
    'totalToTwoFramesMs',
    'settledFromCompileStartMs',
    'lcpAtTwoFramesMs',
    'lcpMs',
    'lcpFromCompileStartMs',
    'lcpSize',
    'workerReportedDurationMs',
    'editWorkerRoundTripMs',
    'editWorkerReportedDurationMs',
    'editPrepareMs',
    'editCommitMs',
    'editTotalToDomMs',
    'editTwoFramesMs',
    'postEditSettleFromEditStartMs',
  ];
  const countStageKeys = [
    'lcpEntryCount',
    'domImageCount',
    'decodedImageCount',
    'viewportImageCount',
    'viewportDecodedImageCount',
    'blobUrlImageCount',
    'dataUrlImageCount',
    'preEditImageCount',
    'beforeEditImageCount',
    'beforeEditNodeAndSrcRetainedCount',
    'allAltsNodeAndSrcRetainedCount',
    'postDomImageCount',
    'postDecodedImageCount',
    'postEditRequiredDecodedCount',
    'retainedSameNodeCount',
    'retainedSameNodeAndSrcCount',
  ];

  for (const pair of pairs) {
    const key = `${pair.renderer}/${pair.scenario.id}`;
    const rows = raw.get(key);
    const summary = {};
    for (const k of msStageKeys) summary[k] = summarize(rows.map((r) => r[k]));
    for (const k of countStageKeys) summary[k] = summarizeCount(rows.map((r) => r[k]));
    summary.wireInitialRequestJsonBytes = summarizeCount(rows.map((r) => r.initialWire.requestJsonBytes));
    summary.wireInitialResponseJsonBytes = summarizeCount(rows.map((r) => r.initialWire.responseJsonBytes));
    summary.wireInitialRequestSourceCharsSent = summarizeCount(rows.map((r) => r.initialWire.requestSourceCharsSent));
    summary.wireInitialResponseDocumentSourceCharsOnWire = summarizeCount(rows.map((r) => r.initialWire.responseDocumentSourceCharsOnWire));
    summary.wireEditRequestJsonBytes = rows[0].editWire ? summarizeCount(rows.map((r) => r.editWire.requestJsonBytes)) : null;
    summary.wireEditResponseJsonBytes = rows[0].editWire ? summarizeCount(rows.map((r) => r.editWire.responseJsonBytes)) : null;
    summary.wireEditRequestSourceCharsSent = rows[0].editWire ? summarizeCount(rows.map((r) => r.editWire.requestSourceCharsSent)) : null;
    summary.wireEditResponseDocumentSourceCharsOnWire = rows[0].editWire ? summarizeCount(rows.map((r) => r.editWire.responseDocumentSourceCharsOnWire)) : null;

    const rawSamples = {};
    for (const k of [...msStageKeys, ...countStageKeys]) rawSamples[k] = rows.map((r) => r[k]);
    rawSamples.wireInitialRequestJsonBytes = rows.map((r) => r.initialWire.requestJsonBytes);
    rawSamples.wireInitialResponseJsonBytes = rows.map((r) => r.initialWire.responseJsonBytes);
    rawSamples.wireInitialRequestSourceCharsSent = rows.map((r) => r.initialWire.requestSourceCharsSent);
    rawSamples.wireInitialResponseDocumentSourceCharsOnWire = rows.map((r) => r.initialWire.responseDocumentSourceCharsOnWire);
    rawSamples.wireEditRequestJsonBytes = rows.map((r) => r.editWire?.requestJsonBytes ?? null);
    rawSamples.wireEditResponseJsonBytes = rows.map((r) => r.editWire?.responseJsonBytes ?? null);
    rawSamples.wireEditRequestSourceCharsSent = rows.map((r) => r.editWire?.requestSourceCharsSent ?? null);
    rawSamples.wireEditResponseDocumentSourceCharsOnWire = rows.map((r) => r.editWire?.responseDocumentSourceCharsOnWire ?? null);

    const compileModes = [...new Set(rows.map((r) => r.compileMode))];
    const lcpElements = [...new Set(rows.map((r) => r.lcpElement))];

    if (!report.browser[pair.renderer]) report.browser[pair.renderer] = {};
    report.browser[pair.renderer][pair.scenario.id] = {
      renderer: pair.renderer,
      scenarioId: pair.scenario.id,
      inlineImageBlobs: effectiveInlineImageBlobs(pair.renderer, pair.scenario),
      bundle: bundleSizes[pair.renderer],
      compileModes,
      lcpElements,
      lcpP50Ms: summary.lcpMs?.medianMs ?? null,
      lcpP95Ms: summary.lcpMs?.p95Ms ?? null,
      summary,
      rawSamples,
      samples: rows,
    };
  }
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
  }
  await rm(tmpRoot, { recursive: true, force: true });
}

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');

const tableRows = [];
for (const renderer of Object.keys(report.browser)) {
  for (const [scenarioId, res] of Object.entries(report.browser[renderer])) {
    const s = res.summary;
    tableRows.push({
      renderer,
      scenario: scenarioId,
      jsGzipKiB: res.bundle.initialJsGzipKiB,
      compileMountP50: s.compileAndMountMs?.medianMs,
      twoFramesP50: s.totalToTwoFramesMs?.medianMs,
      lcpP50: res.lcpP50Ms,
      lcpP95: res.lcpP95Ms,
      lcpTag: res.lcpElements.join(','),
      decodedImgs: s.decodedImageCount?.median,
      editDomP50: s.editTotalToDomMs?.medianMs ?? 'n/a',
      editReqKiB: s.wireEditRequestJsonBytes ? round(s.wireEditRequestJsonBytes.median / 1024, 2) : 'n/a',
      editResKiB: s.wireEditResponseJsonBytes ? round(s.wireEditResponseJsonBytes.median / 1024, 2) : 'n/a',
      imgNodeSrcKept: s.allAltsNodeAndSrcRetainedCount ? `${s.allAltsNodeAndSrcRetainedCount.median}/${s.preEditImageCount.median}` : 'n/a',
      preEditKept: s.beforeEditNodeAndSrcRetainedCount ? `${s.beforeEditNodeAndSrcRetainedCount.median}/${s.beforeEditImageCount.median}` : 'n/a',
    });
  }
}
console.table(tableRows);
console.log(`Saved LCP and inline Base64 benchmark report: ${outputPath}`);
