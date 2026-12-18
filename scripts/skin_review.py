"""Measure linear skinning in library poses, then test localized API weight edits."""
import json
from pathlib import Path

import bpy
import numpy as np

from skin import ramp
from skin_guard import screen_weights
from fit_joints import displaced, fit_skin, move_pivots, pivot_offsets, pose_subset


SAMPLES = 7


def pose_matrices(addon, context, rig, mesh, library, names):
    clips = addon.anim.library_clips(library)
    if not clips:
        raise ValueError('No matching review poses')
    actions = addon.anim.apply_library(context, rig, mesh, library, clips, False)
    inverses = [rig.data.bones[name].matrix_local.inverted() for name in names]
    labels, matrices, offsets = [], [], []
    try:
        for action in actions:
            addon.anim.play(context, rig, action)
            start, end = action.frame_range
            for frame in sorted(set(np.linspace(start, end, SAMPLES).round().astype(int).tolist())):
                context.scene.frame_set(frame)
                offsets.append(frame - int(start))
                matrices.append([np.array(rig.pose.bones[n].matrix @ inv)[:3] for n, inv in zip(names, inverses)])
                labels.append(action['qar_clip'])
    finally:
        rig.animation_data_clear()
        for bone in rig.pose.bones:
            bone.matrix_basis = np.eye(4).tolist()
        for action in actions:
            bpy.data.actions.remove(action)
        context.view_layer.update()
    return labels, np.array(matrices), offsets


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


def hotspots(peaks, peak_indices, edges, points, weights, names, labels):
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
                       'pose': labels[peak_indices[edge]], 'strain': round(float(peaks[edge]), 3)})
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


def face_area(poses, triangles):
    a, b, c = triangles.T
    return np.linalg.norm(np.cross(poses[:, b] - poses[:, a], poses[:, c] - poses[:, a]), axis=2)


def audit(points, weights, matrices, labels, offsets, edges, rest, triangles, area):
    """Bound peak memory independently of the number of actions in the library."""
    peaks = np.zeros(len(edges))
    at = np.zeros(len(edges), dtype=int)
    batch = max(1, min(32, 240000 // max(len(triangles), len(edges))))
    scores, collapses = [], []
    for start in range(0, len(labels), batch):
        posed = skin_positions(points, weights, matrices[start:start + batch])
        errors = strain(posed, edges, rest)
        if not np.isfinite(errors).all():
            raise ValueError('Non-finite skin deformation')
        scores.extend(np.mean(np.square(errors), axis=1).tolist())
        collapsed = (area > 1e-7) & (face_area(posed, triangles) < .25 * area)
        collapses.extend(collapsed.sum(axis=1).tolist())
        local = errors.max(axis=0)
        higher = local > peaks
        at[higher] = start + errors.argmax(axis=0)[higher]
        peaks[higher] = local[higher]
    by_clip = {}
    for i, name in enumerate(labels):
        by_clip.setdefault(name, []).append(i)
    clips = []
    for name, ids in by_clip.items():
        worst = max(ids, key=scores.__getitem__)
        clips.append({'name': name, 'frame': offsets[worst], 'index': worst,
                      'loss': float(np.mean([scores[i] for i in ids])),
                      'worstLoss': scores[worst], 'collapsed': max(collapses[i] for i in ids)})
    clips.sort(key=lambda c: -c['worstLoss'])
    return {'loss': float(np.mean(scores)), 'peak': float(peaks.max()), 'collapsed': sum(collapses),
            'clips': clips, 'peaks': peaks, 'at': at}


def improves(before, after):
    old = {clip['name']: clip for clip in before['clips']}
    return (after['loss'] < before['loss'] - 1e-9
            and after['peak'] <= before['peak'] * 1.025 + .001
            and after['collapsed'] <= before['collapsed'] * 1.02 + 2
            and all(c['loss'] <= old[c['name']]['loss'] * 1.03 + 1e-6
                    and c['worstLoss'] <= old[c['name']]['worstLoss'] * 1.05 + 1e-6
                    for c in after['clips']))


def local_targets(zones):
    # Try both directions. The constrained solver chooses vertices and step size.
    for index, zone in enumerate(zones[:8]):
        pair = sorted(zone['weights'], key=lambda name: -max(zone['weights'][name]))[:2]
        for a, b in (pair, pair[::-1]):
            yield {'zone': index, 'source': a, 'target': b, 'center': zone['center'],
                   'radius': .115, 'fraction': .22}


def intersections(pose, triangles, welded):
    # Count non-adjacent surface crossings. Touching fur can also trigger this diagnostic.
    from mathutils.bvhtree import BVHTree
    tree = BVHTree.FromPolygons(pose.tolist(), triangles.tolist(), all_triangles=True)
    corners = welded[triangles]
    return sum(1 for i, j in tree.overlap(tree) if i < j and not np.isin(corners[i], corners[j]).any())


def evaluate(addon, context, rig, mesh, library, folder, stem, edits, auto=False, polish=False):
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
    labels, matrices, offsets = pose_matrices(addon, context, rig, mesh, library, names)
    matrices[:, :, :, 3] /= height
    mesh.data.calc_loop_triangles()
    triangles = np.array([tuple(t.vertices) for t in mesh.data.loop_triangles], dtype=int)
    area = face_area(points[None], triangles)[0]

    def inspect(values):
        return audit(points, values, matrices, labels, offsets, edges, rest, triangles, area)

    def zones(result):
        return hotspots(result['peaks'], result['at'], edges, points, weights, names, labels)

    best = inspect(weights)
    initial = best['loss']
    original = weights.copy()
    rounds, applied = [], []
    # A reviewed region must not trigger unrelated full-body edits afterwards.
    for step in range(1 if edits or polish else (3 if auto else 0)):
        requested = bool(edits) and step == 0
        plan = edits if requested else list(local_targets(zones(best)))
        # Fit on difficult poses, validate against every sampled action before committing.
        limit = max(2, min(12, 400000 // len(points)))
        ids = [c['index'] for c in best['clips'][:limit]]
        sample = matrices[ids]
        poses = skin_positions(points, weights, sample)
        candidate = weights.copy()
        transfers = apply_edits(points, candidate, sample, poses, edges, rest,
                                strain(poses, edges, rest), names, plan)
        guard = None
        if (requested or polish) and transfers:
            candidate, guard = screen_weights(points, weights, candidate, matrices,
                                               triangles, labels, skin_positions)
        result = inspect(candidate) if transfers else best
        accepted = improves(best, result)
        rounds.append({'source': 'api' if requested else 'local', 'accepted': accepted,
                       'loss': result['loss'], 'transfers': len(transfers)})
        if guard:
            rounds[-1]['guard'] = guard
        if not accepted:
            if requested:
                continue
            break
        gain = (best['loss'] - result['loss']) / max(best['loss'], 1e-9)
        if guard:
            for edit in transfers:
                source = names.index(edit['source'])
                target = names.index(edit['target'])
                nearby = np.linalg.norm(points - edit['center'], axis=1) < edit['radius']
                edit['vertices'] = int(np.count_nonzero(nearby &
                    (candidate[:, source] < weights[:, source] - 1e-8) &
                    (candidate[:, target] > weights[:, target] + 1e-8)))
            transfers = [edit for edit in transfers if edit['vertices']]
        weights, best = candidate, result
        applied.extend(transfers)
        if gain < .0005:
            break

    tuning = {}
    if stem == 'rigged' and auto:
        # Only the initial bind may reposition pivots. Keep subsequent hand edits intact.
        ids = pose_subset(matrices, min(14, max(2, 200000 // len(points))))
        proposed = pivot_offsets(rig, names, weights, matrices[ids],
                                 skin_positions(points, weights, matrices[ids]), edges, rest)
        for scale in (1., .5, .25) if proposed else ():
            offsets_fit = {k: v * scale for k, v in proposed.items()}
            trial = displaced(rig, names, matrices, offsets_fit)
            result = audit(points, weights, trial, labels, offsets, edges, rest, triangles, area)
            if not improves(best, result):
                continue
            previous = move_pivots(addon, context, rig, offsets_fit)
            new_labels, actual, new_offsets = pose_matrices(addon, context, rig, mesh, library, names)
            actual[:, :, :, 3] /= height
            if new_labels != labels or new_offsets != offsets:
                raise ValueError('Motion sample order changed during fitting')
            # A lower shoulder changes the anatomical cut-off for a few upper arm vertices.
            # Re-project their weights onto the remaining legal influences before scoring.
            spatial = addon.core.WeightModel(rig)
            legal = weights.copy()
            for v in mesh.data.vertices:
                point = transform @ v.co
                for k in np.flatnonzero(legal[v.index]):
                    if spatial.allowed(point, names[k]) <= 1e-6:
                        legal[v.index, k] = 0
            totals = legal.sum(1)
            if np.all(totals > 1e-6):
                legal /= totals[:, None]
                result = audit(points, legal, actual, labels, offsets, edges, rest, triangles, area)
            if np.all(totals > 1e-6) and improves(best, result):
                tuning['pivots'] = {k: v.round(6).tolist() for k, v in offsets_fit.items()}
                tuning['pivotLoss'] = result['loss']
                best, matrices, weights = result, actual, legal
                break
            move_pivots(addon, context, rig, offsets_fit, restore=previous)
        candidate = fit_skin(points, weights, matrices[ids], edges, rest)
        for scale in (1., .5, .25):
            trial = weights + scale * (candidate - weights)
            result = inspect(trial)
            if improves(best, result):
                tuning['skinLoss'] = result['loss']
                weights, best = trial, result
                break
    changes = np.abs(original - weights) > 1e-8
    for vertex, bone in zip(*np.nonzero(changes)):
        groups[bone].add([int(vertex)], float(weights[vertex, bone]), 'REPLACE')
    context.view_layer.update()
    frames = []
    _, weld = np.unique(points.round(6), axis=0, return_inverse=True)
    for clip in best['clips'][:6]:
        index = clip['index']
        pose = skin_positions(points, weights, matrices[index:index+1])[0]
        clip['crossings'] = intersections(pose, triangles, weld.ravel())
        frames.append({'name': clip['name'] + ' +' + str(clip['frame']), 'points': pose.round(5).tolist()})
    (Path(folder) / (stem + '-poses.json')).write_text(json.dumps(frames), encoding='utf8')
    return {'version': 2, 'frames': len(labels), 'initialLoss': initial, 'loss': best['loss'],
            'clips': best['clips'], 'peak': best['peak'], 'collapsed': best['collapsed'],
            'rounds': rounds, 'changedVertices': int(changes.any(axis=1).sum()), 'applied': applied,
            'tuning': tuning, 'hotspots': zones(best)}
