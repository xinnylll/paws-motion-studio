"""Reconstruct the frozen viewer surface as a single solid, in Z-up coordinates."""
import sys
import math
import bpy
import bmesh
import numpy as np

source, dest, base = sys.argv[sys.argv.index("--") + 1:]
bpy.ops.wm.read_factory_settings(use_empty=True)


def stop(reason):
    print("PRINT_ERROR " + reason, flush=True)
    raise RuntimeError(reason)


def mesh_object(points, triangles):
    mesh = bpy.data.meshes.new("Pose")
    mesh.vertices.add(len(points))
    mesh.vertices.foreach_set("co", points.astype(np.float32).ravel())
    mesh.loops.add(triangles.size)
    mesh.loops.foreach_set("vertex_index", triangles.astype(np.int32).ravel())
    mesh.polygons.add(len(triangles))
    mesh.polygons.foreach_set("loop_start", np.arange(0, triangles.size, 3, dtype=np.int32))
    mesh.validate()
    mesh.update()
    obj = bpy.data.objects.new("Pose", mesh)
    bpy.context.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    return obj


def add_base(points, faces):
    # Allow a small overlap with the lowest paw. Cover the contact patch
    # and the body center even if only one paw touches the plate.
    feet = points[points[:, 2] < 3, :2]
    radii = np.maximum(np.abs(feet).max(axis=0) + 5, [16, 16])
    radii = np.maximum(radii, np.ptp(points[:, :2], axis=0) * .34)
    radii *= max(1, np.linalg.norm(feet / radii, axis=1).max() * 1.12)
    count = 128
    angle = np.arange(count) * math.tau / count
    xy = np.stack([np.cos(angle), np.sin(angle)], axis=1) * radii
    rings = [np.column_stack([xy, np.full(count, height)]) for height in (-3, 1.5)]
    plate = []
    for a in range(count):
        b = (a + 1) % count
        plate.extend([(a, b, b+count), (a, b+count, a+count)])
        if 0 < a < count - 1:
            plate.extend([(0, b, a), (count, a+count, b+count)])
    return np.vstack([points, *rings]), np.vstack([faces, np.array(plate) + len(points)])


def clean(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.verts.ensure_lookup_table()
    # Voxel reconstruction may leave tiny specks or inner surfaces.
    unseen = set(bm.verts)
    groups = []
    while unseen:
        group = [unseen.pop()]
        for v in group:
            for edge in v.link_edges:
                w = edge.other_vert(v)
                if w in unseen:
                    group.append(w)
                    unseen.remove(w)
        groups.append(group)
    if not groups:
        stop("empty")
    groups.sort(key=len, reverse=True)
    if len(groups) > 1:
        if len(groups[1]) > max(100, len(groups[0]) * .005):
            stop("separate")
        bmesh.ops.delete(bm, geom=[v for g in groups[1:] for v in g], context='VERTS')
    if base == "1":
        lowest = min(v.co.z for v in bm.verts)
        if lowest > -2:
            stop("separate")
        for v in bm.verts:
            if v.co.z < lowest + .12:
                v.co.z = lowest
    bmesh.ops.triangulate(bm, faces=list(bm.faces))
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    if bm.calc_volume(signed=True) < 0:
        bmesh.ops.reverse_faces(bm, faces=list(bm.faces))
    if (not all(v.is_manifold for v in bm.verts)
            or not all(e.is_manifold and e.is_contiguous for e in bm.edges)
            or any(f.calc_area() < 1e-10 for f in bm.faces)
            or bm.calc_volume() < 1):
        stop("topology")
    bm.to_mesh(obj.data)
    bm.free()


def build():
    raw = np.fromfile(source, dtype="<f4").reshape(-1, 3)
    if not np.isfinite(raw).all():
        stop("invalid")
    points, index = np.unique(raw, axis=0, return_inverse=True)
    size = np.ptp(points, axis=0)
    if size.min() <= size.max() * .001 or size.max() > 1e5 or size.max() < 1e-6:
        stop("invalid")
    origin = points.min(axis=0) + size * [.5, .5, 0]
    points = (points - origin) * (100 / size.max())
    faces = index.reshape(-1, 3)
    if base == "1":
        points, faces = add_base(points, faces)
    obj = mesh_object(points, faces)
    obj.data.remesh_voxel_size = .30
    obj.data.remesh_voxel_adaptivity = 0
    obj.data.use_remesh_preserve_volume = False
    bpy.ops.object.voxel_remesh()
    if not 100 < len(obj.data.vertices) < 1200000:
        stop("empty")
    smooth = obj.modifiers.new("Soften voxel steps", 'SMOOTH')
    smooth.factor = .5
    smooth.iterations = 3
    bpy.ops.object.modifier_apply(modifier=smooth.name)
    if len(obj.data.vertices) > 85000:
        reduce = obj.modifiers.new("Simplify planar regions", 'DECIMATE')
        reduce.ratio = 85000 / len(obj.data.vertices)
        bpy.ops.object.modifier_apply(modifier=reduce.name)
    clean(obj)
    mesh = obj.data
    xyz = np.empty(len(mesh.vertices) * 3, dtype="<f4")
    mesh.vertices.foreach_get("co", xyz)
    xyz = xyz.reshape(-1, 3)
    bounds = np.ptp(xyz, axis=0)
    if bounds[2] < size[2] * 90 / size.max() or bounds.max() < 90:
        stop("empty")
    xyz -= xyz.min(axis=0)
    triangles = np.empty(len(mesh.loops), dtype=np.int32)
    mesh.loops.foreach_get("vertex_index", triangles)
    with open(dest, 'wb') as out:
        np.array([len(xyz), len(triangles) // 3], dtype="<u4").tofile(out)
        xyz.tofile(out)
        triangles.astype("<u4").tofile(out)


build()
