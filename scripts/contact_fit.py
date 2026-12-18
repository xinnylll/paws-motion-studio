"""Separate isolated local folds on the skinned surface, in rig-height units."""
import numpy as np
from pose_surface import length, limit, rotate


def isolated_pairs(surface, matrices, factors, keys, ranges):
    # A paw lying against the chest should not pull a large part of the
    # body away. Consider only local folds in otherwise sparse contact sets.
    max_pairs = min(24, max(2, len(surface.faces) // 1000))
    samples = min(21, max(4, 18_000_000 // (len(surface.faces) * len(ranges))))
    ids = np.concatenate([np.arange(lo, hi) if hi-lo <= samples*1.55 else
                          np.linspace(lo, hi-1, samples).round().astype(int)
                          for lo, hi, _ in ranges.values()])
    batch = max(1, min(16, 200000 // len(surface.p)))
    hits = []
    for start in range(0, len(ids), batch):
        span = ids[start:start+batch]
        offsets = (factors[span] @ keys.reshape(len(keys), -1)).reshape(len(span), -1, 3)
        bones = matrices[span].reshape(len(span), -1, 12)
        blend = (bones.transpose(0, 2, 1) @ surface.weights.T).transpose(0, 2, 1).reshape(len(span), -1, 3, 4)
        for i, points, transform in zip(span, surface.p + offsets, blend):
            pairs = surface.pairs(rotate(transform[:, :, :3], points) + transform[:, :, 3])
            if not len(pairs):
                continue
            a, b = pairs.T
            near = pairs[length(surface.centers[a] - surface.centers[b]) < .045]
            if 0 < len(near) <= max_pairs:
                hits.append(np.column_stack((np.full(len(near), i, dtype=int), near)))
    if not hits:
        return np.empty((0, 3), dtype=int)
    hits = np.concatenate(hits)
    if len(hits) > 5000:
        hits = hits[np.linspace(0, len(hits)-1, 5000).round().astype(int)]
    return hits


def separating_axes(a, b):
    # For a pair of triangles, the candidate axes are the two normals and
    # the nine edge cross products. Choose the smallest signed translation.
    ea = np.roll(a, -1, axis=1) - a
    eb = np.roll(b, -1, axis=1) - b
    axes = np.concatenate([np.cross(ea[:, :1], ea[:, 1:2]), np.cross(eb[:, :1], eb[:, 1:2]),
                           np.cross(ea[:, :, None], eb[:, None]).reshape(len(a), 9, 3)], axis=1)
    norm = np.linalg.norm(axes, axis=-1)
    axes /= np.maximum(norm[:, :, None], 1e-10)
    x = a @ axes.transpose(0, 2, 1)
    y = b @ axes.transpose(0, 2, 1)
    forward = x.max(1) - y.min(1)
    reverse = y.max(1) - x.min(1)
    depth = np.where(norm < 1e-8, np.inf, np.minimum(forward, reverse))
    idx = np.arange(len(a)), np.argmin(depth, axis=1)
    sign = np.where(forward[idx] < reverse[idx], 1., -1.)
    return axes[idx] * sign[:, None], depth[idx]


def separate_folds(surface, matrices, factors, keys, hits):
    if not len(hits):
        return keys
    frames = hits[:, 0]
    vertices = surface.faces[hits[:, 1:]].reshape(-1, 6)
    ids, corners = np.unique(vertices, return_inverse=True)
    corners = corners.reshape(-1, 6)
    transform = np.einsum('pnb,pbij->pnij', surface.weights[vertices], matrices[frames], optimize=True)
    linear = transform[:, :, :, :3]
    activation = factors[frames]
    support = activation / (.04 + np.einsum('ij,ij->i', activation, activation)[:, None])
    axis = np.ones((len(ids), 3))
    axis[:, 2] = surface.mask[ids, 0]

    def blend(delta, indices):
        return np.stack([np.einsum('nk,nkj->nj', activation, delta[:, k].transpose(1, 0, 2))
                         for k in indices.T], axis=1)

    local = surface.p[vertices] + blend(keys, vertices)
    posed = np.einsum('pvij,pvj->pvi', linear, local) + transform[:, :, :, 3]
    normal, depth = separating_axes(posed[:, :3], posed[:, 3:])
    # Coplanar or degenerate pairs are ambiguous. Never push those apart.
    depth = np.where(np.isfinite(depth) & (depth > 1e-9), depth + .0003, 0.)
    gradient = np.einsum('nvji,nj->nvi', linear, normal)
    gradient[:, :3] *= -1
    gradient *= axis[corners]
    norm = np.maximum(1e-4, np.einsum('nvi,nvi->nv', gradient, gradient))
    move = np.zeros_like(keys[:, ids])
    count = np.zeros(move.shape[:2])
    for col in corners.T:
        np.add.at(count.T, col, activation * support)
    # Each side bears half the correction. Local updates are capped at
    # 0.1% of standing height, and cannot lift a planted sole.
    for _ in range(5):
        projected = np.einsum('nvj,nvj->nv', gradient, blend(move, corners))
        need = np.maximum(0., .5 * depth[:, None] - projected)
        step = gradient * (need / norm)[:, :, None]
        inc = np.zeros_like(move)
        for j, col in enumerate(corners.T):
            np.add.at(inc.transpose(1, 0, 2), col, support[:, :, None] * step[:, j, None, :])
        move += .65 * inc / np.maximum(1., count)[:, :, None]
        move = limit(move.reshape(-1, 3), .001).reshape(move.shape)
    keys[:, ids] += move * axis
    return keys
