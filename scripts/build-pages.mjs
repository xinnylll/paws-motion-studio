import { mkdir, readFile, readdir, writeFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectGlb } from './glb.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const modelDigest = '5501eccd66d3d0648073f809a916ac9d51eb542193e3f87c7b8e901bd3993ae9';
const shared = [
  'fonts/OFL.txt', 'fonts/zcool-kuaile.woff2', 'img/sleep-ink.png', 'img/poodle.png', 'img/polaroid.png',
  'desktop.css', 'studio.css', 'workbench.css', 'viewer.js', 'rig-overlay.js', 'motion-library.js',
  'inspection.js', 'mesh-check.js', 'posed-mesh.js', 'playback.js', 'player-ui.js',
  'poses.js', 'thumbnail.js', 'pose-preview.js', 'filmstrip.js', 'print-mesh.js',
];
const addons = [
  'controls/OrbitControls.js', 'loaders/GLTFLoader.js', 'loaders/DRACOLoader.js',
  'exporters/STLExporter.js', 'libs/fflate.module.js', 'libs/meshopt_decoder.module.js',
  'libs/draco/README.md', 'libs/draco/gltf/draco_decoder.js',
  'libs/draco/gltf/draco_decoder.wasm', 'libs/draco/gltf/draco_wasm_wrapper.js',
  'lines/LineSegments2.js', 'lines/LineSegmentsGeometry.js', 'lines/LineMaterial.js',
  'utils/SkeletonUtils.js', 'utils/BufferGeometryUtils.js',
];
const vendor = ['LICENSE', 'build/three.core.js', 'build/three.module.js', ...addons.map(file => 'examples/jsm/' + file)];

function partial(source, start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  if (i < 0 || j < 0) throw new Error('Missing shared template element ' + start);
  return source.slice(i,j).trim();
}

export function renderPage(template, studio) {
  const pieces = {
    icons: partial(studio, '<svg class="symbols"', '<header class="topbar">'),
    brand: partial(studio, '<h1 class="brand">', '<nav class="workflow"'),
    preview: partial(studio, '<section class="preview"', '</section>') + '</section>',
    poses: partial(studio, '<dialog id="poses-dialog"', '<dialog id="print-dialog"'),
  };
  pieces.preview = pieces.preview
    .replace(/\s*<div id="compare-labels"[\s\S]*?<\/div>/, '')
    .replace('href="/api/demo.glb" download="paws-demo.glb" hidden', 'href="./poodle.glb" download="PAWS-Poodle.glb"')
    .replace('<span>GLB</span>', '<span>下载 GLB</span>')
    .replace('3D 打印</button>', '导出姿势</button>')
    .replace('加载模型…', '正在加载贵宾犬…');
  for (const [name, html] of Object.entries(pieces)) {
    const marker = '<!-- ' + name + ' -->';
    if (!template.includes(marker)) throw new Error('Missing placeholder ' + name);
    template = template.replace(marker, () => html);
  }
  const map = template.match(/<script type="importmap">([^<]+)<\/script>/)?.[1];
  if (!map) throw new Error('Missing module paths');
  return template.replace('sha256-IMPORT_MAP', 'sha256-' + createHash('sha256').update(map).digest('base64'));
}

// The public site is assembled from an explicit list. Neither the server nor
// the jobs directory is an input, including when this runs on a developer's PC.
export async function buildPages(out = join(root, 'dist')) {
  const plan = new Map();
  plan.set('.nojekyll', 'pages/.nojekyll');
  for (const file of shared) plan.set(file, 'public/' + file);
  for (const file of ['index.html', 'pages.css', 'pages.js', 'model.js', 'pose-export.js', 'poodle.glb']) {
    plan.set(file, 'pages/' + file);
  }
  for (const file of vendor) plan.set('vendor/three/' + file, 'node_modules/three/' + file);
  const dog = await inspectGlb(join(root,'pages/poodle.glb'));
  if (dog.animations?.length !== 43 || dog.skins?.[0]?.joints?.length !== 34 ||
      dog.meshes?.[0]?.primitives?.[0]?.targets?.length !== 64) throw new Error('Unexpected demo rig');
  const studio = await readFile(join(root,'public/index.html'), 'utf8');
  await mkdir(out, {recursive:true});
  if ((await lstat(out)).isSymbolicLink()) throw new Error('Refusing a linked output directory');
  for (const entry of await readdir(out, {recursive:true,withFileTypes:true})) {
    if (entry.isSymbolicLink()) throw new Error('Linked files cannot be published');
    if (entry.isDirectory()) continue;
    const filename = join(entry.parentPath, entry.name);
    if (![...plan.keys()].some(k => resolve(out,k) === resolve(filename))) {
      throw new Error('Unexpected file in the Pages output: ' + entry.name);
    }
  }
  for (const [name, source] of plan) {
    const path = join(root,source);
    if (!(await lstat(path)).isFile()) throw new Error('Not a regular file: ' + source);
    let data = await readFile(path);
    if (name === 'poodle.glb' && createHash('sha256').update(data).digest('hex') !== modelDigest) {
      throw new Error('The public demo changed. Check its contents before publishing.');
    }
    if (name === 'index.html') data = renderPage(data.toString(), studio);
    if (name.endsWith('.css')) data = data.toString().replaceAll('url("/','url("./');
    if (source.startsWith('public/') && name.endsWith('.js')) data = data.toString().trimEnd() + '\n';
    if (!name.startsWith('vendor/') && /\.(?:html|css|js)$/.test(name) &&
      /(?:\/api\/|\.dpapi|\.data\/|127\.0\.0\.1|localhost|sk-[a-z0-9_-]{18,}|(?:href|src)="\/)/i.test(data.toString())) {
      throw new Error('Unexpected private or absolute path in ' + name);
    }
    const target = join(out, name);
    await mkdir(dirname(target), {recursive:true});
    await writeFile(target, data);
  }
  return [...plan.keys()];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('Built', (await buildPages()).length, 'static files in dist/');
}
