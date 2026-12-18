"""Fit how much of each proposed weight transfer to keep, in pose space."""
import numpy as np


def _area(poses, faces):
    a, b, c = faces.T
    return np.cross(poses[:, b] - poses[:, a], poses[:, c] - poses[:, a])


def _norm(v):
    return np.sqrt(np.einsum('...i,...i->...', v, v))


def _projected_fit(points, faces, base, step, weld, guard):
    """Linearize signed triangle area and edge length, then solve a box-constrained
    quadratic. One variable per coincident point, shared by all poses and UV copies.
    A coefficient in [0,1] can only attenuate a proposed redistribution.
    """
    size = int(weld.max()) + 1
    linear = np.zeros(size)
    rows, columns, values = [], [], []

    def accumulate(ids, slopes, residual, importance):
        nodes = weld[ids]
        gradient = np.einsum('fai,fa->ai', slopes, residual * importance) / len(base)
        hessian = np.einsum('fai,faj->aij', slopes, slopes * importance[..., None]) / len(base)
        np.add.at(linear, nodes, gradient)
        for i, a in enumerate(nodes.T):
            for j, b in enumerate(nodes.T):
                rows.append(a)
                columns.append(b)
                values.append(hessian[:, i, j])

    reference = _norm(_area(points[None], faces))[0]
    normal = _area(base, faces)
    area = _norm(normal)
    normal /= np.maximum(area, 1e-10)[..., None]
    ratio = area / reference
    a, b, c = faces.T
    jac = np.stack([np.einsum('fvi,fvi->fv', normal,
                               np.cross(step[:, x], base[:, y] - base[:, z])) / reference
                    for x, y, z in ((a, b, c), (b, c, a), (c, a, b))], axis=-1)
    pressure = np.clip((.75 - ratio) * 2, 0, 1)
    accumulate(faces, jac, ratio - 1., 1. + 4. * pressure ** 2)
    # A one-sided penalty makes losing still more area in a fold expensive.
    danger = ratio < .57
    vulnerable = jac[danger]
    indices = weld[faces[np.nonzero(danger)[1]]]
    penalty = vulnerable * (guard * (.25 + pressure[danger]) / len(base))[:, None]

    edges = np.unique(np.sort(np.vstack((faces[:, :2], faces[:, 1:], faces[:, [2, 0]])), axis=1), axis=0)
    a, b = edges.T
    rest = _norm(points[a] - points[b])
    vector = base[:, a] - base[:, b]
    length = _norm(vector)
    scale = np.maximum(rest, .008)
    vector /= (np.maximum(length, 1e-10) * scale)[..., None]
    slopes = np.stack([np.einsum('fvi,fvi->fv', vector, step[:, a]),
                       -np.einsum('fvi,fvi->fv', vector, step[:, b])], axis=-1)
    accumulate(edges, slopes, (length - rest) / scale, np.full_like(length, 2.))
    for i, j in ((a, b), (b, a)):
        rows.extend([weld[i], weld[i]])
        columns.extend([weld[i], weld[j]])
        values.extend([np.full(len(i), .0005), np.full(len(i), -.0005)])
    row, col, value = map(np.concatenate, (rows, columns, values))
    diagonal = np.bincount(row, np.abs(value), minlength=size) + .0004
    np.add.at(diagonal, indices, np.abs(penalty) * np.abs(vulnerable).sum(1)[:, None])
    x = np.zeros(size)
    for _ in range(160):
        grad = linear + np.bincount(row, value * x[col], minlength=size) + .0004 * x
        harm = np.minimum(np.einsum('ij,ij->i', vulnerable, x[indices]), 0.)
        grad += np.bincount(indices.ravel(), (penalty * harm[:, None]).ravel(), minlength=size)
        new = np.clip(x - grad / diagonal, 0., 1.)
        if np.max(np.abs(x - new)) < 1e-6:
            break
        x = new
    return x[weld]


def screen_weights(points, weights, proposed, matrices, triangles, labels, pose):
    """Fit only the affected surface. Recheck the nonlinear area on complete
    triangles including neighbours, before the caller's all-action strain audit.
    """
    delta = proposed - weights
    changed = np.max(np.abs(delta), axis=1) > 1e-8
    info = {'proposed': int(changed.sum()), 'retained': 0}
    if not changed.any():
        return weights, info
    faces = triangles[changed[triangles].any(1)]
    faces = faces[_norm(_area(points[None], faces))[0] > 1e-7]
    if not len(faces):
        return weights, info
    vertices, inverse = np.unique(faces, return_inverse=True)
    faces = inverse.reshape(-1, 3)
    p = points[vertices]
    _, weld = np.unique(p.round(6), axis=0, return_inverse=True)
    weld = weld.ravel()
    # The final pass covers the full library. Bound temporary Jacobian storage
    # on very dense models, and keep at least one pose per action when possible.
    count = min(len(matrices), max(1, 650000 // len(faces)))
    ids = np.linspace(0, len(matrices) - 1, count).round().astype(int)
    _, clips = np.unique(np.asarray(labels)[ids], return_inverse=True)
    base = pose(p, weights[vertices], matrices[ids])
    step = pose(p, delta[vertices], matrices[ids])
    reference = _norm(_area(p[None], faces))[0]
    initial = _area(base, faces)
    area = _norm(initial)
    old = np.bincount(clips, (area < reference * .25).sum(1))
    before = np.maximum(0., reference - area).sum()
    best_score = 0.
    selected = weights
    info.update(faces=len(faces), samples=len(ids), before=int(old.sum()), after=int(old.sum()))
    for guard in (20., 150.):
        fraction = _projected_fit(p, faces, base, step, weld, guard)
        for gain in (1., .5, .2):
            strength = gain * fraction
            trial = _area(base + step * strength[:, None], faces)
            # Never accept a newly inverted triangle on a well-resolved face.
            if ((np.einsum('fvi,fvi->fv', initial, trial) < 0) & (area > reference * .25)).any():
                continue
            size = _norm(trial)
            crushed = np.bincount(clips, (size < reference * .25).sum(1))
            loss = np.maximum(0., reference - size).sum()
            if crushed.sum() > old.sum() or loss > before + 1e-9:
                continue
            score = (crushed.sum() - old.sum() + 3 * np.maximum(0, crushed - old).sum()
                     + (loss - before) / max(1e-9, reference.mean()))
            if score < best_score:
                retained = np.max(np.abs(delta[vertices]), axis=1) * strength > 1e-7
                selected = weights.copy()
                active = vertices[retained]
                selected[active] += delta[active] * strength[retained, None]
                best_score = score
                info.update(retained=int(retained.sum()), after=int(crushed.sum()))
    return selected, info

