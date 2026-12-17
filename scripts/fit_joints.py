"""Motion-space pivot and skin fitting, in units of dog height."""
import numpy as np


def pose_subset(matrices, limit):
    # Cover distinct bends, irrespective of how many similar idle clips were imported.
    rotations = matrices[:, :, :, :3].reshape(len(matrices), -1)
    distances = np.full(len(matrices), np.inf)
    center = np.tile(np.eye(3).ravel(), matrices.shape[1])
    selected = []
    for _ in range(min(limit, len(rotations))):
        distances = np.minimum(distances, np.square(rotations - center).sum(1))
        index = int(distances.argmax())
        if distances[index] < 1e-8:
            break
        center = rotations[index]
        selected.append(index)
    return selected or [0]


def pivot_offsets(rig, names, weights, matrices, poses, edges, rest):
    """Fit symmetric pivots. A shift d translates every descendant by (R_parent-R_joint)d."""
    proposals = {}
    for chain in ('c_thigh_b', 'thigh_stretch', 'leg_stretch'):
        for suffix in ('', '_dupli_001'):
            pair = [chain + suffix + '.' + side for side in ('l', 'r')]
            if not all(name in names for name in pair):
                continue
            normal = np.zeros((3, 3))
            gradient = np.zeros(3)
            bound = .019
            for name, mirror in zip(pair, (1, -1)):
                b = rig.data.bones[name]
                if not b.parent or b.parent.name not in names:
                    break
                bound = min(bound, .12 * b.length / rig['qar_height'])
                subtree = [names.index(c.name) for c in [b, *b.children_recursive] if c.name in names]
                mass = weights[:, subtree].sum(1)
                delta = mass[edges[:, 0]] - mass[edges[:, 1]]
                selected = np.flatnonzero(np.abs(delta) > 1e-5)
                a, c = edges[selected].T
                vec = poses[:, a] - poses[:, c]
                length = np.maximum(np.linalg.norm(vec, axis=2), 1e-8)
                denom = np.maximum(rest[selected], .008)
                rotation = matrices[:, names.index(b.parent.name), :, :3] - matrices[:, names.index(name), :, :3]
                slope = (vec @ rotation) * (delta[selected] / (length * denom))[:, :, None]
                slope[:, :, 0] *= mirror
                residual = (length - rest[selected]) / denom
                normal += np.einsum('fvi,fvj->ij', slope, slope)
                gradient += np.einsum('fvi,fv->i', slope, residual)
            else:
                shift = -np.linalg.solve(normal + np.eye(3) * (.05 * normal.trace() + 1), gradient)
                shift *= min(.65, bound / max(np.linalg.norm(shift), 1e-9))
                if np.linalg.norm(shift) > .0001:
                    for name, mirror in zip(pair, (1, -1)):
                        proposals[name] = shift * [mirror, 1, 1]
    return proposals


def displaced(rig, names, matrices, offsets):
    trial = matrices.copy()
    for name, offset in offsets.items():
        bone = rig.data.bones[name]
        diff = matrices[:, names.index(bone.parent.name), :, :3] - matrices[:, names.index(name), :, :3]
        shift = diff @ offset
        for child in [bone, *bone.children_recursive]:
            if child.name in names:
                trial[:, names.index(child.name), :, 3] += shift
    return trial


def move_pivots(addon, context, rig, offsets, restore=None):
    import bpy
    from mathutils import Vector
    addon.core.activate(context, rig)
    bpy.ops.object.mode_set(mode='EDIT')
    try:
        bones = rig.data.edit_bones
        if restore is not None:
            for name, (head, tail, roll) in restore.items():
                bone = bones[name]
                bone.head, bone.tail, bone.roll = head, tail, roll
            return
        # Reversing a translation alone would leave the new bone roll behind.
        touched = set(offsets)
        touched.update(bones[name].parent.name for name in offsets if bones[name].use_connect)
        snapshot = {name: (bones[name].head.copy(), bones[name].tail.copy(), bones[name].roll)
                    for name in touched}
        for name, offset in offsets.items():
            bone = bones[name]
            bone.head += Vector(offset) * rig['qar_height']
            if bone.use_connect:
                bone.parent.tail = bone.head
        for name in offsets:
            bone = bones[name]
            bone.align_roll(Vector((0, 1, 0)))
            if bone.use_connect:
                bone.parent.align_roll(Vector((0, 1, 0)))
        return snapshot
    finally:
        bpy.ops.object.mode_set(mode='OBJECT')
        context.view_layer.update()


def fit_skin(points, weights, matrices, edges, rest):
    """Projected descent within each vertex's existing four-bone simplex."""
    _, weld = np.unique(points.round(6), axis=0, return_inverse=True)
    weld = weld.ravel()
    n = len(points)
    active = np.argsort(-weights, axis=1)[:, :4]
    base = np.take_along_axis(weights, active, axis=1)
    allowed = base > 1e-6
    transformed = np.empty((len(matrices), n, 4, 3))
    for frame, matrix in enumerate(matrices):
        transformed[frame] = np.einsum('vbij,vj->vbi', matrix[active, :, :3], points) + matrix[active, :, 3]
    direction = transformed[:, :, 1:] - transformed[:, :, :1]
    a, b = edges.T
    denom = np.maximum(rest, .008)
    coeff = base.copy()
    for _ in range(12):
        posed = np.einsum('fvbi,vb->fvi', transformed, coeff)
        vec = posed[:, a] - posed[:, b]
        length = np.maximum(np.linalg.norm(vec, axis=2), 1e-9)
        unit = vec / (length * denom)[:, :, None]
        error = (length - rest) / denom
        gradient = np.zeros((n, 3))
        curvature = np.zeros((n, 3))
        for ids, sign in ((a, 1), (b, -1)):
            slope = np.einsum('fei,febi->feb', unit, direction[:, ids]) * sign
            for k in range(3):
                gradient[:, k] += np.bincount(ids, (slope[:, :, k] * error).sum(0), n)
                curvature[:, k] += np.bincount(ids, np.square(slope[:, :, k]).sum(0), n)
        # Share steps across coincident UV copies, with a mild prior against large edits.
        for k in range(3):
            g = np.bincount(weld, gradient[:, k] + 5 * (coeff[:, k+1] - base[:, k+1]))
            diag = np.bincount(weld, curvature[:, k] + 5)
            coeff[:, k+1] -= .24 * (g / diag)[weld]
        coeff[:, 1:] = np.clip(coeff[:, 1:], np.maximum(base[:, 1:] - .12, 0), base[:, 1:] + .12)
        coeff[~allowed] = 0.
        total = coeff[:, 1:].sum(1)
        coeff[:, 1:] *= np.minimum(1., (1 - np.maximum(base[:, 0] - .16, 0)) / np.maximum(total, 1e-9))[:, None]
        coeff[:, 0] = 1 - coeff[:, 1:].sum(1)
    result = np.zeros_like(weights)
    np.put_along_axis(result, active, coeff, axis=1)
    return result
