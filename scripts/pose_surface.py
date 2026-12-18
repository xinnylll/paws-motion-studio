"""Pose-space correction on welded geometry in rig space, in units of dog height."""
import numpy as np
from mathutils.bvhtree import BVHTree
from skin import ramp


def dot(a, b):
    return np.einsum('ij,ij->i', a, b)


def length(a):
    return np.sqrt(dot(a, a))


def unit(a):
    return a / np.maximum(1e-10, length(a))[:, None]


def rotate(m, x):
    return np.einsum('vij,vj->vi', m, x)


def limit(v, maximum):
    return v * np.minimum(1., maximum / np.maximum(length(v), 1e-9))[:, None]


class Surface:
    """Keep one degree of freedom per UV seam. Never edit the actual topology."""
    def __init__(self, points, weights, triangles):
        _, reps, weld = np.unique(points.round(6), axis=0, return_index=True, return_inverse=True)
        self.weld = weld.ravel()
        self.p = points[reps]
        self.weights = weights[reps]
        faces = self.weld[triangles]
        i, j, k = faces.T
        normals = np.cross(self.p[j] - self.p[i], self.p[k] - self.p[i])
        area = length(normals)
        self.faces = faces[area > 1e-7]
        self.normals = normals[area > 1e-7]
        self.area = area[area > 1e-7]
        if not len(self.faces):
            raise ValueError('No valid skin surface')
        self.orientation = np.sign(dot(self.p[self.faces[:, 0]], self.normals).sum())
        self.polygons = self.faces.tolist()
        self.corners = [set(f) for f in self.polygons]
        edges = np.vstack([self.faces[:, :2], self.faces[:, 1:], self.faces[:, [0, 2]]])
        self.a, self.b = np.unique(np.sort(edges, axis=1), axis=0).T
        self.edge = self.p[self.a] - self.p[self.b]
        self.rest = length(self.edge)
        self.degree = np.maximum(1, np.bincount(np.concatenate((self.a, self.b)), minlength=len(self.p)))
        self.mask = ramp(.012, .08, self.p[:, 2])[:, None]
        self.detail = self.blur(self.p, 2) - self.p
        self.centers = self.p[self.faces].mean(1)

    def neighbours(self, values):
        size = len(values)
        return (np.bincount(self.a, values[self.b], size) +
                np.bincount(self.b, values[self.a], size)) / self.degree

    def blur(self, v, loops):
        for _ in range(loops):
            v = .35 * v + .65 * np.column_stack([self.neighbours(col) for col in v.T])
        return v

    def pairs(self, x):
        tree = BVHTree.FromPolygons(x.tolist(), self.polygons, all_triangles=True)
        return np.asarray([(i, j) for i, j in tree.overlap(tree)
                           if i < j and self.corners[i].isdisjoint(self.corners[j])],
                          dtype=int).reshape(-1, 2)

    def restore_area(self, x, normal, target, mix=1.):
        """Project under-sized triangles toward the rotated rest normal.
        Keep a signed component to avoid rewarding triangles that flip over.
        """
        i, j, k = self.faces.T
        a, b, c = x[i], x[j], x[k]
        cross = np.cross(b - a, c - a)
        if mix < 1:
            normal = unit(mix * normal + (1 - mix) * unit(cross))
        gap = target * self.area - dot(cross, normal)
        ids = np.flatnonzero(gap > 0)
        h = normal[ids]
        ga = np.cross(b[ids] - c[ids], h)
        gb = np.cross(c[ids] - a[ids], h)
        gc = -(ga + gb)
        scale = gap[ids] / np.maximum(1e-9, dot(ga, ga) + dot(gb, gb) + dot(gc, gc))
        forces = np.zeros_like(x)
        for group, gradient in ((i, ga), (j, gb), (k, gc)):
            for col in range(3):
                forces[:, col] += np.bincount(group[ids], gradient[:, col] * scale, len(x))
        return forces, np.maximum(1, np.bincount(self.faces[ids].ravel(), minlength=len(x)))

    def project(self, posed, rotations, normal):
        a, b = self.a, self.b
        target = rotate(.5 * (rotations[a] + rotations[b]), self.edge)
        move = np.zeros_like(posed)
        # First untwist joints, then restore area and permit tangential sliding.
        for step in range(78):
            x = posed + move
            edge = x[a] - x[b]
            alpha = .46 if step < 62 else .14
            residual = alpha * target + (1 - alpha) * unit(edge) * self.rest[:, None] - edge
            forces = np.column_stack([np.bincount(a, col, len(x)) - np.bincount(b, col, len(x))
                                      for col in residual.T])
            if 44 <= step < 62:
                forces += 3. * self.restore_area(x, normal, .67)[0]
            elif step >= 62:
                forces += 2.5 * self.restore_area(x, normal, .88, .70)[0]
            move = .998 * (move + .62 * forces / self.degree[:, None])
        return move

    def repulsion(self, pairs, normal):
        a, b = pairs.T
        force = .5 * self.orientation * (normal[b] - normal[a])
        ids = self.faces[pairs.ravel()].ravel()
        vectors = np.repeat(np.stack([force, -force], axis=1).reshape(-1, 3), 3, axis=0)
        total = np.column_stack([np.bincount(ids, v, len(self.p)) for v in vectors.T])
        mean = total / np.maximum(1, np.bincount(ids, minlength=len(self.p)))[:, None]
        return self.blur(mean, 8)

    def separate(self, x, normal):
        """Diffuse a small separating force from opposing self-contacts."""
        shift = np.zeros_like(x)
        for _ in range(3):
            pairs = self.pairs(x + shift)
            if not len(pairs):
                break
            shift += .014 * self.repulsion(pairs, normal)
        return shift

    def unfold(self, x, rotations):
        """Only smooth intersecting local folds, never a paw touching a distant surface."""
        shift = np.zeros_like(x)
        detail = rotate(rotations, self.detail)
        for _ in range(4):
            positions = x + shift
            pairs = self.pairs(positions)
            a, b = pairs.T
            nearby = pairs[length(self.centers[a] - self.centers[b]) < .035]
            if not len(nearby):
                break
            mask = np.zeros(len(x))
            mask[self.faces[nearby.ravel()]] = 1.
            for _ in range(3):
                mask = np.maximum(mask, self.neighbours(mask))
            shift += .63 * (self.blur(positions, 2) - positions - .20 * detail) * mask[:, None]
        return shift

    def skin_map(self, matrix):
        blend = (self.weights @ matrix.reshape(len(matrix), 12)).reshape(-1, 3, 4)
        m = blend[:, :, :3]
        posed = rotate(m, self.p) + blend[:, :, 3]
        u, _, vt = np.linalg.svd(m)
        u[:, :, -1] *= np.sign(np.linalg.det(u @ vt))[:, None]
        rot = u @ vt
        a, b, c = self.faces.T
        normal = unit(rotate(rot[a] + rot[b] + rot[c], self.normals))
        return posed, m, rot, normal

    def relax(self, x, m, inverse, normal, residual, target, mix, steps, maximum, smoothing):
        for _ in range(steps):
            forces, count = self.restore_area(x + rotate(m, residual), normal, target, mix)
            if not forces.any():
                break
            residual += .8 * rotate(inverse, forces / count[:, None])
            residual = limit((1-smoothing)*residual + smoothing*self.blur(residual, 1), maximum)
        return residual

    def correction(self, matrix):
        posed, m, rot, normal = self.skin_map(matrix)
        mt = m.transpose(0, 2, 1)

        def pull(displacement, damping):
            inverse = np.linalg.solve(mt @ m + np.eye(3) * damping, mt)
            return rotate(inverse, displacement) * self.mask

        # Convert world-space changes back through the damped local skin map.
        delta = limit(pull(self.project(posed, rot, normal), .035), .06)
        delta += pull(self.separate(posed + rotate(m, delta), normal), .055)
        delta += pull(self.unfold(posed + rotate(m, delta), rot), .015)
        delta = limit(delta, .064)
        x = posed + rotate(m, delta)
        shift = np.zeros_like(posed)
        for _ in range(12):
            forces, count = self.restore_area(x + shift, normal, .64)
            shift += forces / count[:, None]
            shift = .9 * shift + .1 * self.blur(shift, 1)
        delta = limit(delta + pull(shift, .02), .07)
        # Where the skin map is close to singular, the first damped pullback
        # can leave folds. Iterate in bind space and re-pose every step.
        x = posed + rotate(m, delta)
        inverse = np.linalg.solve(mt @ m + np.eye(3) * .01, mt)
        residual = self.relax(x, m, inverse, normal, np.zeros_like(posed), .62, .55, 28, .014, .18)
        delta = limit(delta + residual * self.mask, .07)
        # Area recovery may make two locally adjacent sheets cross again.
        # Alternate narrow contact smoothing and volume restoration.
        x = posed + rotate(m, delta)
        residual = np.zeros_like(x)
        for _ in range(3):
            v = x + rotate(m, residual)
            pairs = self.pairs(v)
            a, b = pairs.T
            nearby = pairs[length(self.centers[a] - self.centers[b]) < .045]
            if not len(nearby):
                break
            mask = np.zeros(len(v))
            mask[self.faces[nearby.ravel()]] = 1.
            for _ in range(4):
                mask = np.maximum(mask, self.neighbours(mask))
            detail = self.blur(v, 2) - v - .12 * rotate(rot, self.detail)
            residual += .57 * rotate(inverse, detail * mask[:, None])
            residual = self.relax(x, m, inverse, normal, residual, .49, .55, 7, .009, .1)
        return limit(delta + residual * self.mask, .07)[self.weld]

    def refine_keys(self, matrices, features, factors, deltas, budget):
        """Spend the remaining morph budget where interpolation still folds.
        Score every frame without retaining a frames-by-vertices pose cache.
        """
        if budget < 1:
            return [], factors, deltas
        scores = np.zeros(len(matrices))
        first = np.unique(self.weld, return_index=True)[1]
        basis = deltas[:, first].reshape(len(deltas), -1)
        batch = max(1, min(32, 220000 // len(self.faces)))
        a, b, c = self.faces.T
        weights = self.weights
        for start in range(0, len(matrices), batch):
            ids = slice(start, start + batch)
            x = self.p + (factors[ids] @ basis).reshape(-1, len(self.p), 3)
            pose = np.zeros_like(x)
            for k, column in enumerate(weights.T):
                sel = np.flatnonzero(column)
                mat = matrices[ids, k]
                pose[:, sel] += (x[:, sel] @ mat[:, :, :3].transpose(0, 2, 1)
                                 + mat[:, None, :, 3]) * column[sel, None]
            actual = np.cross(pose[:, b]-pose[:, a], pose[:, c]-pose[:, a])
            ratio = np.linalg.norm(actual, axis=2) / self.area
            scores[ids] = (ratio < .25).sum(1) + np.square(np.maximum(0, .42-ratio)/.42).sum(1)
        energy = np.square(features).sum(1)
        scores *= (.5 + 1 / np.maximum(energy, .15)) ** .3
        # Include small bends which can otherwise be dwarfed by extreme poses.
        selected, offsets, influences = [], [], []
        for i in range(budget):
            near = scores * (energy < 1.2)
            k = int((near if not i and near.max() > .2 else scores).argmax())
            if scores[k] < .1:
                break
            posed, m, _, normal = self.skin_map(matrices[k])
            x = posed + rotate(m, (factors[k] @ basis).reshape(-1, 3))
            mt = m.transpose(0, 2, 1)
            inverse = np.linalg.solve(mt @ m + np.eye(3)*.01, mt)
            offset = self.relax(x, m, inverse, normal, np.zeros_like(x), .53, .22, 18, .012, .13)
            influence = np.exp(-np.square(features - features[k]).sum(1) / 2.)
            scores *= 1. - influence
            if np.abs(offset).max() < 1e-7:
                continue
            selected.append(k)
            offsets.append((offset * self.mask)[self.weld])
            influences.append(influence)
        if not selected:
            return [], factors, deltas
        extra = np.column_stack(influences)
        extra *= (ramp(0, .1, energy) / np.maximum(1., extra.sum(1)))[:, None]
        return selected, np.column_stack((factors, extra)), np.concatenate((deltas, offsets))

