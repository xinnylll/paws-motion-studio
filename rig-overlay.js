import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

const ink = 0x154b40, paper = 0xfffdf1;
const overlay = {depthTest:false, depthWrite:false, toneMapped:false, fog:false, transparent:true};

// A small circular alpha mask shared by the joint dots and selection ring.
function disc() {
  const size = 32;
  const rgba = new Uint8Array(size * size * 4).fill(255);
  for (let i = 0; i < size*size; i++) {
    const d = Math.hypot(i%size - 15.5, Math.floor(i/size) - 15.5);
    rgba[i*4+3] = 255 * THREE.MathUtils.clamp(16-d,0,1);
  }
  const map = new THREE.DataTexture(rgba,size,size);
  map.magFilter = map.minFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return map;
}

function vertices(count) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(count*3),3).setUsage(THREE.DynamicDrawUsage));
  return geometry;
}

// Render a screen-space stroke and joint dots over fur and weight maps.
// This helper lives directly in the preview scene, outside the exported rig.
export class RigOverlay extends THREE.Group {
  constructor(root) {
    super();
    this.bones = [];
    root.traverse(obj => { if (obj.isBone) this.bones.push(obj); });
    this.links = this.bones.filter(b => b.parent?.isBone);
    this.lines = new LineSegmentsGeometry().setPositions(new Float32Array(this.links.length*6));
    this.lines.attributes.instanceStart.data.setUsage(THREE.DynamicDrawUsage);
    this.joints = vertices(this.bones.length);
    this.focus = vertices(1);
    this.map = disc();
    const add = object => {
      object.renderOrder = 9 + this.children.length;
      object.frustumCulled = false;
      this.add(object);
      return object;
    };
    const dots = (geometry, color, size) => add(new THREE.Points(geometry,
      new THREE.PointsMaterial({...overlay, map:this.map, color, size, sizeAttenuation:false})));
    for (const [color, linewidth] of [[paper,3.6],[ink,1.7]]) {
      add(new LineSegments2(this.lines,new LineMaterial({...overlay,color,linewidth})));
    }
    dots(this.joints,ink,7);
    dots(this.joints,paper,4);
    this.marker = [dots(this.focus,paper,16),dots(this.focus,ink,13),dots(this.focus,0xffbb29,9)];
    this.highlight(null);
    this.visible = false;
  }

  highlight(name) {
    this.selected = name && this.bones.find(b => b.name === name || b.name === name.replaceAll('.',''));
    for (const pass of this.marker) pass.visible = Boolean(this.selected);
  }

  updateMatrixWorld(force) {
    if (this.visible) {
      const {instanceStart:start, instanceEnd:end} = this.lines.attributes;
      const write = (attr,index,bone) => {
        const e = bone.matrixWorld.elements;
        attr.setXYZ(index,e[12],e[13],e[14]);
      };
      this.links.forEach((bone,i) => {
        write(start,i,bone);
        write(end,i,bone.parent);
      });
      start.data.needsUpdate = true;
      this.bones.forEach((bone,i) => write(this.joints.attributes.position,i,bone));
      this.joints.attributes.position.needsUpdate = true;
      if (this.selected) {
        write(this.focus.attributes.position,0,this.selected);
        this.focus.attributes.position.needsUpdate = true;
      }
    }
    super.updateMatrixWorld(force);
  }

  dispose() {
    for (const pass of this.children) pass.material.dispose();
    this.map.dispose();
    this.lines.dispose();
    this.joints.dispose();
    this.focus.dispose();
  }
}
