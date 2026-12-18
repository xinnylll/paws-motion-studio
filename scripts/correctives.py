"""Learn bounded pose correctives from each bound mesh and bake them for glTF."""
import bpy
import numpy as np

from skin import ramp
from skin_review import skin_positions, strain, face_area
from pose_surface import Surface
from motion_fit import fit_motion


def rotations(matrices, names):
    # Remove global turning. Use the relative orientations at limb and neck joints.
    selected = [i for i, name in enumerate(names)
                if name.startswith(('thigh_', 'leg_', 'c_thigh_', 'neck.', 'spine_03', 'head.'))]
    root = matrices[:, names.index('root.x'), :, :3]
    relative = root.transpose(0, 2, 1)[:, None] @ matrices[:, selected, :, :3]
    return (relative - np.eye(3)).reshape(len(matrices), -1)


def centers(features, maximum):
    nearest = (features ** 2).sum(1)
    result = []
    for _ in range(maximum):
        index = int(nearest.argmax())
        if nearest[index] < .2:
            break
        result.append(index)
        nearest = np.minimum(nearest, np.square(features - features[index]).sum(1))
    return result


def activations(features, anchors, power=2):
    # Inverse-distance interpolation with a neutral anchor at the rest pose.
    dist = ((features[:, None] - anchors) ** 2).sum(2)
    neutral = (features ** 2).sum(1)
    scores = 1 / (.15 + dist) ** power
    result = scores / (scores.sum(1) + 1 / (.15 + neutral) ** power)[:, None]
    return result * ramp(0, 1, neutral)[:, None]


def correction(points, weights, matrix, edges, rest, weld):
    """Project deformed edges toward rest lengths and local rotations.
    Pull the residual back through the damped inverse of the linear skin map.
    """
    a, b = edges.T
    base = skin_positions(points, weights, matrix[None])[0]
    blend = np.einsum('vb,bij->vij', weights, matrix[:, :, :3], optimize=True)
    u, _, vt = np.linalg.svd(blend)
    u[:, :, -1] *= np.sign(np.linalg.det(u @ vt))[:, None]
    rot = u @ vt
    original = points[a] - points[b]
    target = np.einsum('eij,ej->ei', .5 * (rot[a] + rot[b]), original)
    size = int(weld.max()) + 1
    degree = np.bincount(weld[a], minlength=size) + np.bincount(weld[b], minlength=size)
    step = np.zeros_like(base)
    # Keep feet planted, and never open cracks along split UV vertices.
    mask = ramp(.012, .08, points[:, 2])
    for _ in range(28):
        posed = base + step
        edge = posed[a] - posed[b]
        length = np.maximum(np.linalg.norm(edge, axis=1), 1e-9)
        projected = edge * (rest / length)[:, None]
        residual = .62 * projected + .38 * target - edge
        forces = np.column_stack([np.bincount(weld[a], col, len(degree)) -
                                  np.bincount(weld[b], col, len(degree)) for col in residual.T])
        step += .55 * (forces / np.maximum(degree, 1)[:, None])[weld]
        step *= .992
    transposed = blend.transpose(0, 2, 1)
    inverse = np.linalg.solve(transposed @ blend + np.eye(3) * .055, transposed)
    delta = np.einsum('vij,vj->vi', inverse, step)
    delta *= (mask * np.minimum(1., .045 / np.maximum(1e-9, np.linalg.norm(delta, axis=1))))[:, None]
    counts = np.bincount(weld)
    return np.column_stack([np.bincount(weld, col) / counts for col in delta.T])[weld]


def action_matrices(addon, rig, names, actions, height):
    source = addon.anim.SourcePose(rig.data, names)
    inverse = {name: source.rest[name].inverted() for name in names}
    frames, ranges = [], {}
    for action in actions:
        channels = addon.anim.channels(action)
        start = len(frames)
        first, last = map(round, action.frame_range)
        for f in range(first, last + 1):
            pose = source.evaluate(channels, f)
            frames.append([np.array(pose[n] @ inverse[n])[:3] for n in names])
        ranges[action['qar_clip']] = (start, len(frames), first)
    result = np.array(frames)
    result[:, :, :, 3] /= height
    return result, ranges


def bake_curves(addon, keys, ranges, factors, blocks):
    keys.animation_data_create()
    for label, (start, end, first) in ranges.items():
        action = bpy.data.actions.new('Correct_' + label)
        action.use_fake_user = True
        action['paws_clip'] = label
        addon.anim.assign(keys, action)
        for i, block in enumerate(blocks):
            curve = action.fcurve_ensure_for_datablock(keys, block.path_from_id('value'), index=0)
            addon.anim._write(curve, range(first, first + end - start), factors[start:end, i])
        keys.animation_data.action = None
        track = keys.animation_data.nla_tracks.new()
        track.name = label
        strip = track.strips.new(label, first, action)
        strip.action_slot = action.slots[0]
        track.mute = True


def align_floor(addon, rig, actions, ranges, points, weights, matrices, factors, deltas):
    """Rebake root height after morphs, without altering angular animation."""
    root = rig.data.bones['root.x']
    axis = np.array(root.matrix_local.inverted())[:3, 2] * rig['qar_height']
    height = np.zeros(len(matrices))
    batch = max(1, min(48, 600000 // len(points)))
    for first in range(0, len(matrices), batch):
        span = slice(first, first + batch)
        offset = factors[span] @ deltas.reshape(len(deltas), -1)
        morphed = points + offset.reshape(-1, len(points), 3)
        rows = matrices[span, :, 2, :]
        z = rows[:, :, 3] @ weights.T
        for i in range(3):
            z += morphed[:, :, i] * (rows[:, :, i] @ weights.T)
        height[span] = points[:, 2].min() - z.min(axis=1)
    for action in actions:
        start, end, first = ranges[action['qar_clip']]
        channels = addon.anim.channels(action)['root.x']['location']
        for i, curve in channels.items():
            frames = range(first, first + end - start)
            values = np.array([curve.evaluate(f) for f in frames]) + axis[i] * height[start:end]
            addon.anim._write(curve, frames, values)
            curve.update()


def build(addon, rig, mesh, actions, ground_contact, enhanced=True, progress=None):
    height = float(rig['qar_height'])
    transform = np.array(rig.matrix_world.inverted() @ mesh.matrix_world)
    coords = np.array([tuple(v.co) for v in mesh.data.vertices])
    points = (coords @ transform[:3, :3].T + transform[:3, 3]) / height
    edges = np.array([tuple(e.vertices) for e in mesh.data.edges], dtype=int)
    rest = np.linalg.norm(points[edges[:, 0]] - points[edges[:, 1]], axis=1)
    names = [b.name for b in rig.data.bones if b.use_deform]
    lookup = {mesh.vertex_groups[name].index: i for i, name in enumerate(names)}
    weights = np.zeros((len(points), len(names)))
    for vertex in mesh.data.vertices:
        for group in vertex.groups:
            if group.group in lookup:
                weights[vertex.index, lookup[group.group]] = group.weight
    _, weld = np.unique(points.round(6), axis=0, return_inverse=True)
    matrices, ranges = action_matrices(addon, rig, names, actions, height)
    features = rotations(matrices, names)
    limit = min(48, max(6, 800000 // len(points))) if enhanced else min(16, max(4, 600000 // len(points)))
    anchors = centers(features, limit)
    if not anchors:
        return {'count': 0}
    mesh.data.calc_loop_triangles()
    triangles = np.array([tuple(t.vertices) for t in mesh.data.loop_triangles], dtype=int)
    factors = activations(features, features[anchors], 3.5 if enhanced else 2)
    surface = Surface(points, weights, triangles) if enhanced else None
    deltas = []
    for k, idx in enumerate(anchors):
        deltas.append(surface.correction(matrices[idx]) if enhanced else
                      correction(points, weights, matrices[idx], edges, rest, weld.ravel()))
        if progress and (k + 1) % 4 == 0:
            progress('animating', 77 + int((6 if enhanced else 12) * (k + 1) / len(anchors)))
    deltas = np.asarray(deltas)
    if enhanced:
        budget = max(0, min(16, 1050000 // len(points) - len(anchors)))
        extra, factors, deltas = surface.refine_keys(matrices, features, factors, deltas, budget)
        anchors.extend(extra)
        deltas = fit_motion(surface, matrices, factors, deltas, ranges, progress)
    area = face_area(points[None], triangles)[0]
    # Check all clips and taper the whole clip to avoid abrupt changes between poses.
    report = {}
    for label, (start, end, first) in ranges.items():
        ids = np.unique(np.linspace(start, end - 1, 7).round().astype(int))
        sample = matrices[ids]
        base = skin_positions(points, weights, sample)
        offsets = (factors[ids] @ deltas.reshape(len(deltas), -1)).reshape(base.shape)
        movement = np.zeros_like(base)
        for index, column in enumerate(weights.T):
            sel = np.flatnonzero(column)
            movement[:, sel] += (offsets[:, sel] @ sample[:, index, :, :3].transpose(0, 2, 1)) * column[sel, None]
        def measure(poses):
            errors = (strain(poses, edges, rest) ** 2).mean(axis=1)
            crushed = ((area > 1e-7) & (face_area(poses, triangles) < .25 * area)).sum(axis=1)
            return errors, crushed
        original, bad = measure(base)
        for scale in (1., .65, .35, 0.):
            loss, collapsed = measure(base + scale * movement)
            if (loss.mean() <= original.mean() and collapsed.sum() <= bad.sum() + 2
                    and np.all(loss <= original * 1.05 + 1e-6)):
                break
        factors[start:end] *= scale
        report[label] = {'strength': scale, 'before': float(original.mean()), 'after': float(loss.mean()),
                         'frame': int(ids[loss.argmax()] - start), 'worstLoss': float(loss.max()),
                         'beforeCollapsed': int(bad.sum()), 'afterCollapsed': int(collapsed.sum()),
                         'collapsed': int(collapsed.max())}
    if not np.isfinite(deltas).all() or not np.isfinite(factors).all():
        raise ValueError('Invalid corrective displacement')
    if ground_contact:
        align_floor(addon, rig, actions, ranges, points, weights, matrices, factors, deltas)
    if not mesh.data.shape_keys:
        mesh.shape_key_add(name='Basis', from_mix=False)
    blocks = []
    for i, (index, delta) in enumerate(zip(anchors, deltas)):
        label = next(key for key, (a, b, _) in ranges.items() if a <= index < b)
        block = mesh.shape_key_add(name=f'PAWS_{i+1:02d}_{label}', from_mix=False)
        shape = coords + delta @ np.linalg.inv(transform[:3, :3]).T * height
        block.data.foreach_set('co', shape.astype(np.float32).ravel())
        block.value = 0.
        blocks.append(block)
    bake_curves(addon, mesh.data.shape_keys, ranges, factors, blocks)
    return {'count': len(blocks), 'frames': len(features), 'clips': report,
            'method': 'surface' if enhanced else 'reference'}
