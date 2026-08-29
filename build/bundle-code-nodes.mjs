/**
 * Inlines the tested engine into the n8n Code nodes.
 *
 * n8n Code nodes cannot `import`, so the logic has to live inside each node as
 * a single blob. Hand-maintaining those copies would guarantee they drift from
 * the tested source, and a stale copy of a safety threshold is exactly the kind
 * of bug that never announces itself.
 *
 * So: workflows/*.json are the reviewable source and contain the marker
 *
 *     // @@ENGINE@@
 *
 * wherever the engine is needed. This script strips the ES module syntax from
 * src/*.js, concatenates it in dependency order, appends the configuration
 * files as frozen constants, and writes the result to workflows/dist/*.json -
 * the files you import or push.
 *
 *   npm run build
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = new URL('../', import.meta.url);
// Dependency order. `const` declarations do not hoist, so a module must appear
// before anything whose top-level code reads its constants.
const SRC_ORDER = [
  'units.js',
  'windows.js',
  'metrics.js',
  'assess.js',
  'ensemble.js',
  'index.js',
  'render.js',
  'llm-request.js',
  'llm-validate.js',
];

const MARKER = '// @@ENGINE@@';

/** Strip ES module syntax so the code is valid inside a Code node. */
function stripModuleSyntax(source, filename) {
  return source
    // import { a, b } from './x.js';  (including multi-line forms)
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
    // bare re-exports: export { RATING, ACTIVITIES };
    .replace(/^export\s*\{[^}]*\}\s*;?[ \t]*$/gm, '')
    // export function foo -> function foo, export const X -> const X
    .replace(/^export\s+(async\s+)?function\s/gm, '$1function ')
    .replace(/^export\s+(const|let|var|class)\s/gm, '$1 ')
    .replace(/^export\s+default\s+/gm, 'const __default_' + filename.replace(/\W/g, '_') + ' = ')
    .trimEnd();
}

async function buildEngine() {
  const parts = [];

  parts.push([
    '// ─────────────────────────────────────────────────────────────────────',
    '// GENERATED - DO NOT EDIT IN n8n.',
    '// Built from src/*.js and config/*.json by build/bundle-code-nodes.mjs.',
    '// Edit the source, run `npm test`, then `npm run build`.',
    `// Built: ${new Date().toISOString()}`,
    '// ─────────────────────────────────────────────────────────────────────',
  ].join('\n'));

  for (const file of SRC_ORDER) {
    const source = await readFile(new URL(`src/${file}`, root), 'utf8');
    parts.push(`// ===== src/${file} =====\n${stripModuleSyntax(source, file)}`);
  }

  // Configuration travels with the code so a Code node needs no file access.
  const config = {};
  for (const [key, file] of Object.entries({
    LOCATIONS: 'config/locations.json',
    THRESHOLDS: 'config/thresholds.v1.json',
    I18N: 'config/i18n.json',
    RUNTIME: 'config/runtime.json',
  })) {
    config[key] = JSON.parse(await readFile(new URL(file, root), 'utf8'));
  }

  parts.push([
    '// ===== config =====',
    `const LOCATIONS_CONFIG = ${JSON.stringify(config.LOCATIONS)};`,
    `const THRESHOLDS = ${JSON.stringify(config.THRESHOLDS)};`,
    `const I18N = ${JSON.stringify(config.I18N)};`,
    `const RUNTIME = ${JSON.stringify(config.RUNTIME)};`,
    'const LOCATIONS = LOCATIONS_CONFIG.locations;',
    "const TIMEZONE = LOCATIONS_CONFIG.timezone || 'Africa/Algiers';",
    'const findLocation = (id) => LOCATIONS.find((l) => l.id === id) || null;',
    '',
    '/** Localised bot string with {placeholder} substitution. */',
    'function botText(language, key, values = {}) {',
    '  const pack = (I18N[language] || I18N.en).bot;',
    '  const raw = key.split(".").reduce((acc, k) => (acc == null ? acc : acc[k]), pack);',
    '  return String(raw == null ? key : raw)',
    '    .replace(/\\{(\\w+)\\}/g, (_, k) => (values[k] == null ? "" : String(values[k])));',
    '}',
  ].join('\n'));

  return parts.join('\n\n');
}

/** Recursively replace the marker in every string value of the workflow. */
function injectEngine(node, engine) {
  if (typeof node === 'string') {
    return node.includes(MARKER) ? node.replace(MARKER, engine) : node;
  }
  if (Array.isArray(node)) return node.map((v) => injectEngine(v, engine));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, injectEngine(v, engine)]));
  }
  return node;
}

const engine = await buildEngine();

// Fail loudly if the bundle is not valid JavaScript - a syntax error would
// otherwise surface as a cryptic runtime failure inside n8n.
// Every entry point the Code nodes call must resolve, or a missing module shows
// up as a runtime ReferenceError inside n8n rather than a build failure here.
const REQUIRED = [
  'buildReport', 'validateLlmOutput', 'renderFallback', 'renderReport',
  'renderDataUnavailable', 'buildGeminiRequest', 'collapseEnsemble',
  'mergeByTime', 'escapeHtml', 'localDate', 'botText', 'findLocation',
];

try {
  // eslint-disable-next-line no-new-func
  const missing = new Function(
    `${engine}\nreturn ${JSON.stringify(REQUIRED)}.filter((n) => typeof eval(n) !== 'function');`,
  )();

  if (missing.length) {
    console.error(`Bundled engine is missing: ${missing.join(', ')}`);
    console.error('Check SRC_ORDER in this file includes every module the Code nodes use.');
    process.exit(1);
  }
} catch (err) {
  console.error('Bundled engine is not valid JavaScript:\n', err.message);
  process.exit(1);
}

const srcDir = fileURLToPath(new URL('workflows/', root));
const outDir = fileURLToPath(new URL('workflows/dist/', root));
await mkdir(outDir, { recursive: true });

const files = (await readdir(srcDir)).filter((f) => f.endsWith('.json'));
if (!files.length) {
  console.error('No workflow JSON found in workflows/');
  process.exit(1);
}

let injected = 0;
for (const file of files) {
  const raw = await readFile(path.join(srcDir, file), 'utf8');
  const workflow = JSON.parse(raw);
  const built = injectEngine(workflow, engine);

  const markersLeft = JSON.stringify(built).includes(MARKER);
  if (markersLeft) throw new Error(`${file}: marker survived injection`);

  const usedMarker = raw.includes(MARKER);
  if (usedMarker) injected++;

  await writeFile(path.join(outDir, file), `${JSON.stringify(built, null, 2)}\n`);
  const nodeCount = built.nodes?.length ?? 0;
  console.log(`  ${file.padEnd(34)} ${String(nodeCount).padStart(2)} nodes${usedMarker ? '  (engine injected)' : ''}`);
}

console.log(`\nEngine: ${(engine.length / 1024).toFixed(1)} kB, injected into ${injected} workflow(s).`);
console.log(`Output: workflows/dist/`);
