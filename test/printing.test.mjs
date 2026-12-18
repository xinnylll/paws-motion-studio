import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {unzipSync, strFromU8} from 'three/addons/libs/fflate.module.js';
import {capture, geometryFrom, meshForDownload} from '../public/print-mesh.js';
import {plateOptions} from '../public/print-options.js';

test('the print plate accepts legacy values and valid dates without forwarding arbitrary arguments', () => {
  assert.deepEqual(plateOptions('1'), {base:'ellipse',name:'',date:''});
  assert.equal(plateOptions('0').base,'none');
  assert.equal(plateOptions('paw','  小白 · B  ','2024-02-29').name,'小白 · B');
  assert.equal(plateOptions('circle','PAWS').base,'circle');
  for(const bad of [['none','label'], ['../file'],['circle','a/b'],['paw','中'.repeat(11)],
    ['paw','','2025-02-29'],['ellipse','','0000-01-01'],['circle',['ab']],['1','<title>']]) {
    assert.throws(()=>plateOptions(...bad));
  }
});

function triangle() {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position',new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0],3));
  geo.setIndex([0,1,2]);
  geo.morphAttributes.position = [new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,1],3)];
  return geo;
}

test('pose capture includes bones and morphs, excludes helpers and preserves handedness when facing the plate', () => {
  const g=triangle();
  g.setAttribute('skinIndex',new THREE.Uint16BufferAttribute(new Uint16Array(12),4));
  g.setAttribute('skinWeight',new THREE.Float32BufferAttribute([1,0,0,0, 1,0,0,0, 1,0,0,0],4));
  const mesh=new THREE.SkinnedMesh(g);
  const bone=new THREE.Bone();
  mesh.add(bone); mesh.bind(new THREE.Skeleton([bone]));
  bone.position.y=.25;
  mesh.morphTargetInfluences[0]=.5;
  const model=new THREE.Group(), scene=new THREE.Scene();
  model.add(mesh); scene.add(model,new THREE.Mesh(triangle()));
  const snapshot=capture(model);
  assert.equal(snapshot.length,9);
  assert.deepEqual(Array.from(snapshot.slice(6)),[0,-.5,1.25]);
  const rotated=capture(model,Math.PI/2);
  assert.equal(rotated[6],-.5);
  assert.equal(rotated[4],-1);
  mesh.scale.x=-1;
  assert.equal(capture(model)[2],1.25);
});

test('both downloads contain the same scaled coordinates and triangle indices', () => {
  const buffer=new ArrayBuffer(8+12*4);
  new Uint32Array(buffer,0,2).set([3,1]);
  new Float32Array(buffer,8,9).set([0,0,0, 10,0,0, 0,20,0]);
  new Uint32Array(buffer,44,3).set([0,1,2]);
  const solid=geometryFrom(buffer);
  const stl=meshForDownload(solid,5,'stl');
  assert.equal(stl.byteLength,134);
  assert.equal(stl.getUint32(80,true),1);
  assert.deepEqual(Array.from({length:9},(_,i)=>stl.getFloat32(96+i*4,true)),[0,0,0,50,0,0,0,100,0]);
  const zip=unzipSync(meshForDownload(solid,5,'3mf'));
  const xml=strFromU8(zip['3D/3dmodel.model']);
  assert.match(xml,/unit="millimeter"/);
  assert.match(xml,/x="50\.0000000"/);
  assert.match(xml,/y="100\.0000000"/);
  assert.match(xml,/v1="0" v2="1" v3="2"/);
  assert.throws(()=>meshForDownload(solid,NaN,'stl'));
  assert.throws(()=>geometryFrom(buffer.slice(0,-4)));
  new Uint32Array(buffer,44,3)[1]=3;
  assert.throws(()=>geometryFrom(buffer));
});
