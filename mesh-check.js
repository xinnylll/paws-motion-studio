// Geometry in units of standing height. Used both by the export worker and
// the paused-frame inspector, including the actual morph and bone transforms.
export const COMPRESSED = 1, STRETCHED = 2, CROSSING = 4;

function distance(p, a, b) {
  const x = p[a] - p[b], y = p[a + 1] - p[b + 1], z = p[a + 2] - p[b + 2];
  return Math.sqrt(x * x + y * y + z * z);
}

function area(p, a, b, c) {
  const u = p[b] - p[a], v = p[b + 1] - p[a + 1], w = p[b + 2] - p[a + 2];
  const x = p[c] - p[a], y = p[c + 1] - p[a + 1], z = p[c + 2] - p[a + 2];
  const nx = v*z - w*y, ny = w*x - u*z, nz = u*y - v*x;
  return Math.sqrt(nx*nx + ny*ny + nz*nz);
}

// Interior segment/triangle intersection. Deliberately ignore coincident
// planes and endpoint touches: close fur contact isn't necessarily a defect.
function pierces(p, i, j, a, b, c) {
  const dx = p[j]-p[i], dy = p[j+1]-p[i+1], dz = p[j+2]-p[i+2];
  const ux = p[b]-p[a], uy = p[b+1]-p[a+1], uz = p[b+2]-p[a+2];
  const vx = p[c]-p[a], vy = p[c+1]-p[a+1], vz = p[c+2]-p[a+2];
  const hx = dy*vz-dz*vy, hy = dz*vx-dx*vz, hz = dx*vy-dy*vx;
  const det = ux*hx+uy*hy+uz*hz;
  if (Math.abs(det) < 1e-15) return false;
  const sx = p[i]-p[a], sy = p[i+1]-p[a+1], sz = p[i+2]-p[a+2];
  const u = (sx*hx+sy*hy+sz*hz) / det;
  if (u < 0 || u > 1) return false;
  const qx = sy*uz-sz*uy, qy = sz*ux-sx*uz, qz = sx*uy-sy*ux;
  const v = (dx*qx+dy*qy+dz*qz) / det;
  if (v < 0 || u+v > 1) return false;
  const t = (vx*qx+vy*qy+vz*qz) / det;
  return t > 1e-6 && t < 1-1e-6;
}

function crosses(p, a,b,c, d,e,f) {
  return pierces(p,a,b,d,e,f) || pierces(p,b,c,d,e,f) || pierces(p,c,a,d,e,f) ||
    pierces(p,d,e,a,b,c) || pierces(p,e,f,a,b,c) || pierces(p,f,d,a,b,c);
}

// Refit a fixed tree instead of allocating a spatial index for every pose.
class CollisionTree {
  constructor(rest, faces) {
    const n = faces.length / 3;
    this.faces = faces;
    this.order = Uint32Array.from({length:n}, (_,i) => i);
    this.boxes = new Float64Array(6 * (2 * n - 1));
    this.splits = new Int32Array(2 * n - 1);
    const weld = new Uint32Array(rest.length / 3), unique = new Map();
    for (let i = 0; i < rest.length; i += 3) {
      const key = [rest[i], rest[i+1], rest[i+2]].map(x => Math.round(x*1e5)).join(',');
      if (!unique.has(key)) unique.set(key, unique.size);
      weld[i/3] = unique.get(key);
    }
    this.corners = Uint32Array.from(faces, index => weld[index]);
    const centers = new Float32Array(n*3);
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
      centers[3*i+k] = rest[3*faces[3*i]+k] + rest[3*faces[3*i+1]+k] + rest[3*faces[3*i+2]+k];
    }
    const build = (id, begin, end) => {
      if (end - begin === 1) {
        this.splits[id] = ~this.order[begin];
        return;
      }
      let axis = 0, span = -1;
      for (let k = 0; k < 3; k++) {
        let lo = Infinity, hi = -Infinity;
        for (let i = begin; i < end; i++) {
          const x = centers[3*this.order[i]+k];
          lo = Math.min(lo, x);
          hi = Math.max(hi, x);
        }
        if (hi-lo > span) { axis = k; span = hi-lo; }
      }
      this.order.subarray(begin, end).sort((a,b) => centers[3*a+axis]-centers[3*b+axis]);
      const mid = (begin + end) >>> 1, right = id + 2*(mid-begin);
      this.splits[id] = right;
      build(id+1, begin, mid);
      build(right, mid, end);
    };
    build(0, 0, n);
  }

  refit(p) {
    const b = this.boxes, f = this.faces;
    for (let i = this.splits.length - 1; i >= 0; i--) {
      const at = i*6, split = this.splits[i];
      if (split < 0) {
        const off = 3*(~split), a = 3*f[off], c = 3*f[off+1], d = 3*f[off+2];
        for (let j = 0; j < 3; j++) {
          b[at+j] = Math.min(p[a+j],p[c+j],p[d+j]);
          b[at+j+3] = Math.max(p[a+j],p[c+j],p[d+j]);
        }
      } else {
        for (let j = 0; j < 3; j++) {
          b[at+j] = Math.min(b[at+6+j], b[6*split+j]);
          b[at+j+3] = Math.max(b[at+9+j], b[6*split+3+j]);
        }
      }
    }
  }

  visit(i, j) {
    const a = i*6, b = j*6, box = this.boxes;
    if (box[a]>box[b+3] || box[b]>box[a+3] || box[a+1]>box[b+4] || box[b+1]>box[a+4] ||
        box[a+2]>box[b+5] || box[b+2]>box[a+5]) return;
    const l = this.splits[i], r = this.splits[j];
    if (i === j) {
      if (l > 0) {
        this.visit(i+1,i+1);
        this.visit(i+1,l);
        this.visit(l,l);
      }
    } else if (l>0 && (r<0 || l-i >= r-j)) {
      this.visit(i+1,j);
      this.visit(l,j);
    } else if (r>0) {
      this.visit(i,j+1);
      this.visit(i,r);
    } else {
      const x = 3*(~l), y = 3*(~r), t = this.faces, w = this.corners;
      for (let k = x; k < x+3; k++) if (w[k] === w[y] || w[k] === w[y+1] || w[k] === w[y+2]) return;
      if (crosses(this.p, 3*t[x],3*t[x+1],3*t[x+2],3*t[y],3*t[y+1],3*t[y+2])) {
        this.flags[~l] |= CROSSING;
        this.flags[~r] |= CROSSING;
        this.count++;
        if (this.region?.[~l] || this.region?.[~r]) this.chest++;
      }
    }
  }

  countPairs(p, flags, region) {
    this.p = p;
    this.flags = flags;
    this.region = region;
    this.count = this.chest = 0;
    this.refit(p);
    this.visit(0,0);
    return this.count;
  }
}

export class MeshCheck {
  constructor(rest, faces, region = null) {
    if (!faces.length || faces.length%3 || rest.length%3) throw new Error('Invalid skin surface');
    this.rest = rest;
    this.faces = faces;
    this.region = region;
    this.flags = new Uint8Array(faces.length/3);
    this.areas = new Float64Array(this.flags.length);
    this.lengths = new Float64Array(faces.length);
    this.total = this.chestArea = 0;
    for (let t = 0; t < faces.length; t+=3) {
      const a=3*faces[t], b=3*faces[t+1], c=3*faces[t+2];
      this.lengths[t] = distance(rest,a,b);
      this.lengths[t+1] = distance(rest,b,c);
      this.lengths[t+2] = distance(rest,c,a);
      const ar = this.areas[t/3] = area(rest,a,b,c);
      if (ar > 1e-7) {
        this.total += ar;
        if (region?.[t/3]) this.chestArea += ar;
      }
    }
    if (!Number.isFinite(this.total)) throw new Error('Invalid rest geometry');
  }

  measure(p, contacts = false) {
    if (p.length !== this.rest.length) throw new Error('Incomplete pose');
    for (let i = 0; i < p.length; i++) if (!Number.isFinite(p[i])) throw new Error('Invalid pose');
    let collapsed = 0, chest = 0, loss = 0, stretched = 0, shrink = 0, localShrink = 0;
    const {faces, areas, lengths, flags, region} = this;
    for (let t = 0; t < faces.length; t+=3) {
      const i=t/3, a=3*faces[t], b=3*faces[t+1], c=3*faces[t+2];
      const x = (distance(p,a,b)-lengths[t])/Math.max(lengths[t],.008);
      const y = (distance(p,b,c)-lengths[t+1])/Math.max(lengths[t+1],.008);
      const z = (distance(p,c,a)-lengths[t+2])/Math.max(lengths[t+2],.008);
      loss += x*x + y*y + z*z;
      flags[i] = 0;
      if (areas[i] <= 1e-7) continue;
      if (Math.max(x,y,z) > .6) { flags[i] |= STRETCHED; stretched++; }
      const size = area(p,a,b,c);
      const delta = Math.max(0, areas[i]-size);
      shrink += delta;
      if (region?.[i]) localShrink += delta;
      if (size < .25*areas[i]) {
        flags[i] |= COMPRESSED;
        collapsed++;
        if (region?.[i]) chest++;
      }
    }
    const result = {collapsed, chest, stretched, loss: loss/faces.length,
      compression: shrink/(this.total || 1), chestCompression: localShrink/(this.chestArea || 1)};
    if (contacts) {
      this.tree ??= new CollisionTree(this.rest, faces);
      result.crossings = this.tree.countPairs(p, flags, region);
      result.chestCrossings = this.tree.chest;
    }
    return result;
  }
}

