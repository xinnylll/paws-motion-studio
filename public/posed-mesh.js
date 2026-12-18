import { Matrix4, Vector3 } from 'three';
import { MeshCheck } from './mesh-check.js';

function getJoint(root, name) {
  return root.getObjectByName(name) || root.getObjectByName(name.replaceAll('.', ''));
}

// Use the dog's own shoulder span, elbow and spine instead of a box fitted to
// the demo dog. glTF coordinates in the armature frame are Y-up, Z-forward.
function chestRegion(root, inverse, height, rest, faces) {
  const head = name => getJoint(root, name)?.getWorldPosition(new Vector3()).applyMatrix4(inverse).divideScalar(height);
  const front = head('c_thigh_b_dupli_001.l'), rear = head('c_thigh_b.l');
  const elbow = head('thigh_stretch_dupli_001.l'), spine = head('spine_03.x');
  const region = new Uint8Array(faces.length/3);
  if (!front || !rear || !elbow || !spine) return region;
  const span = Math.abs(front.z - rear.z) * .29;
  const low = Math.min(elbow.y, front.y), high = Math.max(spine.y, front.y);
  for (let i=0; i<faces.length; i+=3) {
    const a=3*faces[i], b=3*faces[i+1], c=3*faces[i+2];
    const y = (rest[a+1] + rest[b+1] + rest[c+1])/3;
    const z = (rest[a+2] + rest[b+2] + rest[c+2])/3;
    region[i/3] = Math.abs(front.z-z) <= span && y >= low && y <= high;
  }
  return region;
}

export class PosedMesh {
  // Construct once in the unanimated bind pose. Combine primitives so material
  // boundaries are included in the collision test.
  constructor(root, referenceRegion) {
    this.root = root;
    this.parts = [];
    let count = 0, faces = [];
    root.traverse(object => {
      if (!object.isSkinnedMesh) return;
      const { index, attributes } = object.geometry;
      const size = attributes.position.count;
      this.parts.push({object, size});
      for (let i=0, end=index?.count ?? size; i<end; i++) faces.push(count+(index ? index.getX(i) : i));
      count += size;
    });
    if (!count) throw new Error('找不到蒙皮网格。');
    this.origin = getJoint(root, 'root.x')?.parent || this.parts[0].object.parent;
    this.positions = new Float32Array(3*count);
    this.inverse = new Matrix4();
    this.height = 1;
    const rest = this.read().slice();
    let bottom = Infinity, top = -Infinity;
    for (let i=1; i<rest.length; i+=3) {
      bottom = Math.min(bottom,rest[i]);
      top = Math.max(top,rest[i]);
    }
    this.height = top - bottom;
    if (!(this.height > 1e-8)) throw new Error('模型高度无效。');
    for (let i=0; i<rest.length; i++) rest[i] /= this.height;
    faces = Uint32Array.from(faces);
    const region = referenceRegion || chestRegion(root, this.inverse, this.height, rest, faces);
    if (region.length !== faces.length/3) throw new Error('网格拓扑不同，无法比较。');
    this.check = new MeshCheck(rest, faces, region);
  }

  read() {
    this.root.updateMatrixWorld(true);
    this.inverse.copy(this.origin.matrixWorld).invert();
    const point = new Vector3(), transform = new Matrix4();
    let at = 0;
    for (const {object, size} of this.parts) {
      transform.multiplyMatrices(this.inverse, object.matrixWorld);
      for (let i=0; i<size; i++) {
        object.getVertexPosition(i, point).applyMatrix4(transform);
        this.positions[at++] = point.x / this.height;
        this.positions[at++] = point.y / this.height;
        this.positions[at++] = point.z / this.height;
      }
    }
    return this.positions;
  }

  measure(contacts) { return this.check.measure(this.read(), contacts); }
}
