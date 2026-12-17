"""Refine joint regions on an independent bind mesh. Keep UV/material boundaries."""
import json

import bmesh
import bpy
import numpy as np


def proportions(rig):
    detect = json.loads(rig.get('qar_detect', '{}'))
    heads = {b.name: np.array(b.head_local) / rig['qar_height'] for b in rig.data.bones}
    hip = heads['c_thigh_b.l']
    shoulder = heads['c_thigh_b_dupli_001.l']
    span = float(abs(hip[1] - shoulder[1]))
    clearance = float(detect.get('leg_height_ratio', .68 * min(hip[2], shoulder[2])))
    return {'fit': detect.get('fit', 'unknown'), 'trunk': round(span, 4),
            'clearance': round(float(np.clip(clearance, .08, .65)), 4),
            'legScale': round(float(np.clip(clearance / .34, .60, 1.35)), 4)}


def refine_surface(rig, obj):
    profile = proportions(rig)
    data = obj.data
    report = {'profile': profile, 'before': len(data.vertices), 'added': 0,
              'uvLayers': len(data.uv_layers)}
    if data.shape_keys or len(data.vertices) > 80000:
        report['skip'] = 'shapeKeys' if data.shape_keys else 'dense'
        return report
    bm = bmesh.new()
    try:
        bm.from_mesh(data)
        transform = rig.matrix_world.inverted() @ obj.matrix_world
        height = rig['qar_height']
        vertices = np.array([tuple(transform @ v.co) for v in bm.verts]) / height
        # Match split vertices by position so a UV seam gets the same cut on both sides.
        _, weld = np.unique(vertices.round(6), axis=0, return_inverse=True)
        weld = weld.ravel()
        edges = list(bm.edges)
        ids = np.array([[v.index for v in e.verts] for e in edges])
        a, b = vertices[ids[:, 0]], vertices[ids[:, 1]]
        mid = (a + b) * .5
        lengths = np.linalg.norm(a - b, axis=1)
        priority = np.zeros(len(edges))
        for bone in rig.data.bones:
            if not bone.use_deform or not bone.name.startswith(('c_thigh', 'thigh_', 'leg_', 'foot', 'neck', 'c_tail_00')):
                continue
            size = profile['legScale'] if bone.name.startswith(('thigh_', 'leg_', 'foot')) else 1.
            joint = np.array(bone.head_local) / height
            radius = (.165 if bone.name.startswith(('c_thigh', 'neck')) else .115) * size
            distance = np.linalg.norm(mid - joint, axis=1)
            target = max(.015, min(.031, .024 * size))
            priority = np.maximum(priority, (lengths / target) * np.clip(1.5 - distance / radius, 0, 1))
        cap = min(8000, len(vertices) // 2)
        selected = np.flatnonzero(priority > 1.25)
        if not len(selected):
            return report
        pairs = np.sort(weld[ids], axis=1)
        keys = pairs[:, 0] * len(vertices) + pairs[:, 1]
        chosen = selected[np.argsort(-priority[selected])[:cap]]
        split = [edges[i] for i in np.flatnonzero(np.isin(keys, keys[chosen]))]
        old_area = sum(f.calc_area() for f in bm.faces)
        # Straight midpoint cuts, no spatial smoothing or merging across texture islands.
        bmesh.ops.subdivide_edges(bm, edges=split, cuts=1, use_grid_fill=False, smooth=0.)
        ngons = [f for f in bm.faces if len(f.verts) > 3]
        if ngons:
            bmesh.ops.triangulate(bm, faces=ngons, quad_method='BEAUTY', ngon_method='BEAUTY')
        area = sum(f.calc_area() for f in bm.faces)
        if not np.isfinite(area) or abs(area - old_area) > 1e-4 * old_area:
            return {**report, 'skip': 'area'}
        candidate = data.copy()
        bm.to_mesh(candidate)
        candidate.update()
        if (candidate.validate() or len(candidate.uv_layers) != len(data.uv_layers)
                or len(candidate.materials) != len(data.materials)):
            bpy.data.meshes.remove(candidate)
            return {**report, 'skip': 'validation'}
        obj.data = candidate
        report['added'] = len(candidate.vertices) - len(data.vertices)
        if data.users == 0:
            bpy.data.meshes.remove(data)
        return report
    finally:
        bm.free()
