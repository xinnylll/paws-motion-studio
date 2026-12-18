import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildPages } from '../scripts/build-pages.mjs';
import { BoxGeometry, Mesh, Vector3 } from 'three';

const files = await buildPages();
const { localModel } = await import('../dist/model.js');
const { posedSurface } = await import('../dist/pose-export.js');

function localGlb(extra = {}) {
  const text = JSON.stringify({asset:{version:'2.0'}, meshes:[{}], ...extra});
  const chunk = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2,4);
  header.writeUInt32LE(20 + chunk.length,8);
  header.writeUInt32LE(chunk.length,12);
  header.write('JSON',16);
  return new File([header, chunk],'dog.glb');
}

test('local model selection rejects external resources before calling the loader', async () => {
  await assert.rejects(localModel(new File(['bad'],'test.glb')),/GLB 2/);
  for (const uri of ['https://example.org/dog.png', '../file.jpg', '//example.org/data', 'file:///mesh.bin']) {
    await assert.rejects(localModel(localGlb({images:[{uri}]})),/外部/);
    await assert.rejects(localModel(localGlb({buffers:[{uri}]})),/外部/);
  }
  const sample = await localModel(localGlb({images:[{bufferView:0}]}));
  assert.match(sample.url,/^blob:/);
  assert.equal(sample.title,'dog');
  assert.equal(sample.id.length,64);
  URL.revokeObjectURL(sample.url);
});

test('Pages export keeps pose dimensions, removes duplicate vertices and places the mesh on the print bed', () => {
  const box = new Mesh(new BoxGeometry(2,3,4));
  box.position.set(20,-30,50);
  const {geometry, longest} = posedSurface(box);
  assert.equal(longest,4);
  assert.equal(geometry.attributes.position.count,8);
  assert.equal(geometry.index.count,36);
  assert.equal(geometry.boundingBox.min.z,0);
  assert.deepEqual(geometry.boundingBox.getCenter(new Vector3()).toArray(),[0,0,1.5]);
  geometry.dispose();
  box.geometry.dispose();
  box.material.dispose();
});

test('GitHub Pages has one reviewed model, no API or settings and a complete set of relative references', async () => {
  assert.deepEqual(files.filter(path => path.endsWith('.glb')),['poodle.glb']);
  assert.ok(files.includes('.nojekyll'));
  assert.ok(!files.some(path => /(?:^\.data|^\.env|server\.mjs|^studio\.js|^history\.js|\.dpapi$)/.test(path)));
  const read = name => readFile(new URL('../dist/' + name,import.meta.url),'utf8');
  const html = await read('index.html');
  assert.doesNotMatch(html,/\/api\/|key-dialog|type="password"|\.dpapi|localhost|127\.0\.0\.1/);
  const map = html.match(/<script type="importmap">([^<]+)<\/script>/)[1];
  assert.ok(html.includes('sha256-' + createHash('sha256').update(map).digest('base64')));
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size,ids.length);
  for (const [,name] of html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)) assert.ok(files.includes(name), name);
  for (const filename of files.filter(name => name.endsWith('.js') && !name.startsWith('vendor/'))) {
    const script = await read(filename);
    for (const [,name] of script.matchAll(/from '([^']+)'/g)) {
      const path = name === 'three' ? 'vendor/three/build/three.module.js'
        : name.replace('three/addons/','vendor/three/examples/jsm/').replace(/^\.\//,'');
      assert.ok(files.includes(path),filename + ' imports ' + path);
    }
  }
});
