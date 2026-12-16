"""Measure linear skinning in library poses, then test localized API weight edits."""
import json
from pathlib import Path

import bpy
import numpy as np

from skin import ramp


CLIPS = ('Walk_F_IP', 'Run_F_IP', 'Sitting_loop_1', 'Drink_loop', 'Lie_Sleep_loop', 'Scratching')
SAMPLES = 5


def pose_matrices(addon, context, rig, mesh, library, names):
    clips = [name for name in addon.anim.library_clips(library) if addon.anim.clip_label(name) in CLIPS]
    if not clips:
        raise ValueError('No matching review poses')
    actions = addon.anim.apply_library(context, rig, mesh, library, clips, False)
    inverses = [rig.data.bones[name].matrix_local.inverted() for name in names]
    labels, matrices = [], []
    try:
        for action in actions:
            addon.anim.play(context, rig, action)
            start, end = action.frame_range
            for frame in np.linspace(start, end, SAMPLES, endpoint=False):
                context.scene.frame_set(round(frame))
                matrices.append([np.array(rig.pose.bones[n].matrix @ inv)[:3] for n, inv in zip(names, inverses)])
                labels.append(action['qar_clip'])
    finally:
        rig.animation_data_clear()
        for bone in rig.pose.bones:
            bone.matrix_basis = np.eye(4).tolist()
        for action in actions:
            bpy.data.actions.remove(action)
        context.view_layer.update()
    return labels, np.array(matrices)


def skin_positions(points, weights, matrices):
    posed = np.zeros((len(matrices), len(points), 3))
    for index, column in enumerate(weights.T):
        ids = np.flatnonzero(column)
        if not len(ids):
            continue
        transformed = points[ids] @ matrices[:, index, :, :3].transpose(0, 2, 1)
        transformed += matrices[:, index, None, :, 3]
        posed[:, ids] += transformed * column[ids, None]
    return posed


def strain(poses, edges, rest):
    a, b = edges.T
    length = np.linalg.norm(poses[:, a] - poses[:, b], axis=2)
    return np.abs(length - rest) / np.maximum(rest, .008)


def hotspots(errors, edges, points, weights, names, labels):
    peaks = errors.max(axis=0)
    result = []
    for edge in np.argsort(-peaks):
        a, b = edges[edge]
        center = (points[a] + points[b]) * .5
        if any(np.linalg.norm(center - zone['center']) < .11 for zone in result):
            continue
        influences = {n: [round(float(u), 3), round(float(v), 3)]
                      for n, u, v in zip(names, weights[a], weights[b]) if max(u, v) > .005}
        if len(influences) < 2:
            continue
        result.append({'id': len(result), 'center': center.round(4).tolist(), 'weights': influences,
                       'pose': labels[errors[:, edge].argmax()], 'strain': round(float(peaks[edge]), 3)})
        if len(result) == 16:
            break
    return result


def fit_transfer(points, poses, edges, rest, direction, limit):
    """Bounded least squares on edge lengths. Share each step across split UV vertices."""
    a, b = edges.T
    _, weld = np.unique(points.round(6), axis=0, return_inverse=True)
    weld = weld.ravel()
    transfer = np.zeros(len(points))
    for _ in range(6):
        moved = poses + direction * transfer[:, None]
        diff = moved[:, a] - moved[:, b]
        length = np.maximum(np.linalg.norm(diff, axis=2), 1e-8)
        error = (length - rest) / np.maximum(rest, .008)
        unit = diff / (length * np.maximum(rest, .008))[:, :, None]
        gradient = np.zeros(len(points))
        diagonal = np.zeros(len(points))
        for ids, sign in ((a, 1), (b, -1)):
            slope = sign * np.einsum('fij,fij->fi', unit, direction[:, ids])
            gradient += np.bincount(ids, np.sum(slope * error, axis=0), len(points))
            diagonal += np.bincount(ids, np.sum(slope ** 2, axis=0), len(points))
        step = np.bincount(weld, gradient) / (np.bincount(weld, diagonal) + 1.)
        transfer = np.clip(transfer - .4 * step[weld], 0, limit)
    return transfer


def apply_edits(points, weights, matrices, poses, edges, rest, errors, names, edits):
    accepted = []
    for edit in edits:
        source = names.index(edit['source'])
        target = names.index(edit['target'])
        distance = np.linalg.norm(points - edit['center'], axis=1)
        mask = 1 - ramp(0, edit['radius'], distance)
        # Only redistribute an existing pair. This preserves the four-bone limit,
        # the anatomical gates, and the sum of weights even at UV seams.
        amount = mask * weights[:, source] * edit['fraction']
        amount *= ramp(0, .12, weights[:, target])
        ids = np.flatnonzero(amount > 1e-6)
        if not len(ids):
            continue
        affected = np.zeros(len(points), dtype=bool)
        affected[ids] = True
        selected = np.flatnonzero(affected[edges].any(axis=1))
        local_edges = edges[selected]
        before = errors[:, selected]
        diff = matrices[:, target] - matrices[:, source]
        vertices, inverse = np.unique(local_edges, return_inverse=True)
        direction = points[vertices] @ diff[:, :, :3].transpose(0, 2, 1) + diff[:, None, :, 3]
        allowed = np.where(affected[vertices], amount[vertices], 0.)
        amount[vertices] = fit_transfer(points[vertices], poses[:, vertices], inverse.reshape(-1, 2),
                                        rest[selected], direction, allowed)
        ids = np.flatnonzero(amount > 1e-6)
        if not len(ids):
            continue
        displacement = direction[:, np.searchsorted(vertices, ids)] * amount[ids, None]
        original = poses[:, ids].copy()
        for scale in (1., .5, .25):
            poses[:, ids] = original + scale * displacement
            after = strain(poses, local_edges, rest[selected])
            if (np.mean(after ** 2) < np.mean(before ** 2) and
                    after.max() <= before.max() * 1.01 and
                    np.all((after ** 2).mean(axis=1) <= (before ** 2).mean(axis=1) * 1.10 + .0001)):
                weights[ids, source] -= amount[ids] * scale
                weights[ids, target] += amount[ids] * scale
                errors[:, selected] = after
                accepted.append({**edit, 'fraction': edit['fraction'] * scale, 'vertices': len(ids)})
                break
        else:
            poses[:, ids] = original
    return accepted


def evaluate(addon, context, rig, mesh, library, folder, stem, edits):
    height = rig['qar_height']
    transform = rig.matrix_world.inverted() @ mesh.matrix_world
    points = np.array([tuple(transform @ v.co) for v in mesh.data.vertices]) / height
    edges = np.array([tuple(e.vertices) for e in mesh.data.edges], dtype=int)
    rest = np.linalg.norm(points[edges[:, 0]] - points[edges[:, 1]], axis=1)
    names = [b.name for b in rig.data.bones if b.use_deform]
    groups = [mesh.vertex_groups[name] for name in names]
    lookup = {group.index: i for i, group in enumerate(groups)}
    weights = np.zeros((len(points), len(names)))
    for vertex in mesh.data.vertices:
        for group in vertex.groups:
            if group.group in lookup:
                weights[vertex.index, lookup[group.group]] = group.weight
    labels, matrices = pose_matrices(addon, context, rig, mesh, library, names)
    matrices[:, :, :, 3] /= height
    poses = skin_positions(points, weights, matrices)
    errors = strain(poses, edges, rest)
    if not np.isfinite(errors).all():
        raise ValueError('Non-finite skin deformation')
    initial = float(np.mean(errors ** 2))
    original = weights.copy()
    applied = apply_edits(points, weights, matrices, poses, edges, rest, errors, names, edits)
    changes = np.abs(original - weights) > 1e-8
    for vertex, bone in zip(*np.nonzero(changes)):
        groups[bone].add([int(vertex)], float(weights[vertex, bone]), 'REPLACE')
    context.view_layer.update()

    # Send only the rasterized diagnostic views and summaries to the service.
    frames = []
    for start in range(0, len(labels), SAMPLES):
        score = (errors[start:start + SAMPLES] ** 2).mean(axis=1)
        index = start + int(score.argmax())
        frames.append({'name': labels[index], 'points': poses[index].round(5).tolist()})
    (Path(folder) / (stem + '-poses.json')).write_text(json.dumps(frames), encoding='utf8')
    return {'frames': len(labels), 'initialLoss': initial, 'loss': float(np.mean(errors ** 2)),
            'changedVertices': int(changes.any(axis=1).sum()), 'applied': applied,
            'hotspots': hotspots(errors, edges, points, weights, names, labels)}
