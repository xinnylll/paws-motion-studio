"""Fit residual surface displacements to the existing pose keys.

Do not edit time curves per frame. All frames sharing the same pose, including
loop boundaries and transitions, receive the same correction.
"""
import numpy as np

from contact_fit import isolated_pairs, separate_folds
from pose_surface import dot, length, limit, rotate, unit


def displacement(surface, matrix, delta):
    posed, m, rot, normal = surface.skin_map(matrix)
    x = posed + rotate(m, delta)
    pairs = surface.pairs(x)
    i, j = pairs.T
    nearby = length(surface.centers[i] - surface.centers[j]) < .06
    step = np.zeros_like(x)
    if nearby.any():
        mask = np.zeros(len(x))
        mask[surface.faces[pairs[nearby].ravel()]] = 1.
        for _ in range(3):
            mask = np.maximum(mask, surface.neighbours(mask))
        step += .74 * (surface.blur(x, 2) - x - .09 * rotate(rot, surface.detail)) * mask[:, None]
    if (~nearby).any():
        step += .009 * surface.repulsion(pairs[~nearby], normal)
    mt = m.transpose(0, 2, 1)
    inverse = np.linalg.solve(mt @ m + np.eye(3) * .024, mt)
    offset = rotate(inverse, step)
    a, b = surface.a, surface.b
    for _ in range(6):
        current = x + rotate(m, offset)
        edge = current[a] - current[b]
        residual = unit(edge) * surface.rest[:, None] - edge
        forces = np.column_stack([np.bincount(a, col, len(x)) - np.bincount(b, col, len(x))
                                  for col in residual.T])
        area, count = surface.restore_area(current, normal, .55, .5)
        update = .70 * area / count[:, None] + .15 * forces / surface.degree[:, None]
        offset += rotate(inverse, update)
        offset = limit(.96 * offset + .04 * surface.blur(offset, 1), .012)
    return offset * surface.mask


def find_folds(surface, matrices, factors, basis):
    """Audit all interpolated poses. Bound the active set on very dense meshes."""
    a, b, c = surface.faces.T
    rows, severity = [], []
    batch = max(1, min(20, 240000 // len(surface.p)))
    samples = max(8, 320000 // len(factors))
    for start in range(0, len(factors), batch):
        ids = slice(start, start + batch)
        x = surface.p + (factors[ids] @ basis).reshape(-1, len(surface.p), 3)
        bones = matrices[ids].reshape(len(x), -1, 12)
        blend = (bones.transpose(0, 2, 1) @ surface.weights.T).transpose(0, 2, 1).reshape(len(x), -1, 3, 4)
        v = np.einsum('fvij,fvj->fvi', blend[:, :, :, :3], x) + blend[:, :, :, 3]
        cross = np.cross(v[:, b] - v[:, a], v[:, c] - v[:, a])
        ratio = np.linalg.norm(cross, axis=2) / surface.area
        for i, sizes in enumerate(ratio):
            small = np.flatnonzero(sizes < .45)
            if len(small) > samples:
                small = small[np.argpartition(sizes[small], samples)[:samples]]
            if len(small):
                rows.append(np.column_stack((np.full(len(small), start+i), small)))
                severity.append(sizes[small])
    if not rows:
        return np.empty((0, 2), dtype=int)
    rows = np.concatenate(rows)
    if len(rows) > 30000:
        rows = rows[np.argpartition(np.concatenate(severity), 30000)[:30000]]
    return rows


def guard_folds(surface, matrices, factors, keys):
    """Backpropagate area constraints through both skinning and morph blending."""
    frames, faces = find_folds(surface, matrices, factors, keys.reshape(len(keys), -1)).T
    if not len(faces):
        return keys
    vertices = surface.faces[faces]
    ids, corners = np.unique(vertices, return_inverse=True)
    corners = corners.reshape(-1, 3)
    activation = factors[frames]
    support = activation / (np.einsum('ij,ij->i', activation, activation) + .01)[:, None]
    transform = np.einsum('nvb,nbij->nvij', surface.weights[vertices], matrices[frames], optimize=True)
    linear = transform[:, :, :, :3]
    normal = unit(rotate(linear.sum(1), surface.normals[faces]))
    original = surface.p[vertices]
    offset = np.zeros_like(keys[:, ids])
    # Keep the sole's vertical coordinates pinned in bind space, while
    # allowing a small tangential slide. Use the same constraint in the
    # forward projection and in its gradient. Applying a mask only at the
    # end would invalidate the area we solved for.
    axis = np.ones((len(ids), 3))
    axis[:, 2] = surface.mask[ids, 0]
    for _ in range(12):
        local = keys[:, ids] + offset * axis
        morph = np.stack([np.einsum('nk,nkj->nj', activation, local[:, q].transpose(1, 0, 2))
                          for q in corners.T], axis=1)
        v = np.einsum('nvij,nvj->nvi', linear, original + morph) + transform[:, :, :, 3]
        a, b, c = v.transpose(1, 0, 2)
        cross = np.cross(b - a, c - a)
        n = unit(.75 * unit(cross) + .25 * normal)
        gap = .36 * surface.area[faces] - dot(cross, n)
        sel = np.flatnonzero(gap > 0)
        if not len(sel):
            break
        ga = np.cross(b[sel] - c[sel], n[sel])
        gb = np.cross(c[sel] - a[sel], n[sel])
        grad = np.einsum('nvji,nvj->nvi', linear[sel], np.stack((ga, gb, -ga-gb), axis=1))
        grad *= axis[corners[sel]]
        scale = gap[sel] / np.maximum(1e-9, np.einsum('nvi,nvi->n', grad, grad))
        inc = np.zeros_like(offset)
        count = np.zeros(offset.shape[:2])
        for j in range(3):
            np.add.at(inc.transpose(1, 0, 2), corners[sel, j],
                      support[sel, :, None] * (scale[:, None] * grad[:, j])[:, None, :])
            np.add.at(count.T, corners[sel, j], support[sel] * activation[sel])
        offset += .78 * inc / np.maximum(1., count)[:, :, None]
        offset = limit(offset.reshape(-1, 3), .005).reshape(offset.shape)
    keys[:, ids] += offset * axis
    return keys


def fit_motion(surface, matrices, factors, deltas, ranges, progress):
    # Regularized least squares distributes each pose's residual across keys.
    # Memory scales with one batch plus the key basis, not all poses.
    first = np.unique(surface.weld, return_index=True)[1]
    keys = deltas[:, first]
    samples = max(2, min(7, 6200000 // (len(surface.faces) * len(ranges))))
    ids = np.concatenate([np.unique(np.linspace(start, end-1, samples).round().astype(int))
                          for start, end, _ in ranges.values()])
    activations = factors[ids]
    projector = np.linalg.solve(activations.T @ activations + .09 * np.eye(len(keys)), activations.T)
    batch = max(1, min(16, 200000 // len(surface.p)))
    passes = 3 if len(surface.faces) <= 40000 else 2
    for iteration in range(passes):
        basis = keys.reshape(len(keys), -1)
        update = np.zeros_like(basis)
        for start in range(0, len(ids), batch):
            span = slice(start, start + batch)
            poses = (activations[span] @ basis).reshape(-1, len(surface.p), 3)
            offsets = np.array([displacement(surface, matrices[i], pose).ravel()
                                for i, pose in zip(ids[span], poses)])
            update += projector[:, span] @ offsets
            if progress:
                fraction = (iteration + start/len(ids)) / passes
                progress('animating', 84 + int(4 * fraction))
        step = limit(update.reshape(-1, 3), .010)
        keys = limit(keys.reshape(-1, 3) + step, .072).reshape(keys.shape)
    if progress:
        progress('animating', 88)
    # The first projection can squeeze a neighbouring triangle. Rebuild
    # the active set on the resulting poses before the final projection.
    for _ in range(3):
        keys = guard_folds(surface, matrices, factors, keys)
    if progress:
        progress('animating', 89)
    hits = isolated_pairs(surface, matrices, factors, keys, ranges)
    if len(hits):
        keys = separate_folds(surface, matrices, factors, keys, hits)
        for _ in range(2):
            keys = guard_folds(surface, matrices, factors, keys)
    return keys[:, surface.weld]

