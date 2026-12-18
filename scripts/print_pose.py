"""Reconstruct the frozen viewer surface as a single solid, in Z-up coordinates."""
import sys
from pathlib import Path
import json
import bpy
import bmesh
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from print_geometry import add_base, checks

source, dest, config = sys.argv[sys.argv.index("--") + 1:]
options = (dict(base="ellipse" if config == "1" else "none") if config in ("1", "0")
           else json.loads(Path(config).read_text(encoding='utf8')))
base = options["base"]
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


def relief(text, height):
    # Convert Blender's font outlines locally. Overlap the plate top so
    # glyphs and holes survive voxel union and do not become loose parts.
    curve = bpy.data.curves.new("Raised text", type='FONT')
    font = "msyhbd.ttc" if text.isascii() else "msyh.ttc"
    for path in ("C:/Windows/Fonts/" + font, "C:/Windows/Fonts/simhei.ttf",
                 "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
                 "/System/Library/Fonts/PingFang.ttc"):
        if Path(path).is_file():
            curve.font = bpy.data.fonts.load(path, check_existing=True)
            break
    else:
        if not text.isascii():
            stop("lettering")
    curve.body = text
    curve.extrude = .1
    curve.space_character = 1.1
    curve.resolution_u = 5
    obj = bpy.data.objects.new("Label", curve)
    bpy.context.collection.objects.link(obj)
    bpy.context.view_layer.update()
    ev = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    try:
        me = ev.to_mesh()
        me.calc_loop_triangles()
        points = np.array([tuple(v.co) for v in me.vertices], dtype=np.float64)
        tri = np.array([tuple(t.vertices) for t in me.loop_triangles], dtype=np.int32)
    finally:
        ev.to_mesh_clear()
        bpy.data.objects.remove(obj, do_unlink=True)
    if not len(points) or not len(tri) or np.ptp(points, axis=0).min() < 1e-5:
        stop("lettering")
    points -= points.min(0)
    w, h, d = points.max(0)
    points[:, 0] -= w*.5
    points[:, :2] *= min(height / h, 61 / w, 12.)
    points[:, 2] = .75 + points[:, 2] * (1.95 / d)
    return points, tri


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
    if base != "none":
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
        bm.free()
        return False
    bm.to_mesh(obj.data)
    bm.free()
    return True


def reconstruct(points, faces, letters):
    # A grazing surface can meet along a single voxel edge. Resample the
    # original pose at another pitch, never export a non-manifold result.
    pitches = (.225, .238) if letters else (.29, .30, .315)
    for resolution in pitches:
        obj = mesh_object(points, faces)
        obj.data.remesh_voxel_size = resolution
        obj.data.remesh_voxel_adaptivity = 0
        obj.data.use_remesh_preserve_volume = False
        bpy.ops.object.voxel_remesh()
        if not 100 < len(obj.data.vertices) < 1800000:
            stop("empty")
        smooth = obj.modifiers.new("Soften voxel steps", 'SMOOTH')
        smooth.factor = .5
        smooth.iterations = 2 if letters else 3
        bpy.ops.object.modifier_apply(modifier=smooth.name)
        if len(obj.data.vertices) > 85000:
            reduce = obj.modifiers.new("Simplify planar regions", 'DECIMATE')
            reduce.ratio = 85000 / len(obj.data.vertices)
            bpy.ops.object.modifier_apply(modifier=reduce.name)
        if clean(obj):
            return obj
        print("PRINT_RETRY", resolution, flush=True)
        mesh = obj.data
        bpy.data.objects.remove(obj, do_unlink=True)
        if not mesh.users:
            bpy.data.meshes.remove(mesh)
    stop("topology")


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
    letters = []
    if base != "none":
        for key, height in [("name", 6.7), ("date", 4.4)]:
            if options.get(key):
                if any('\u4e00' <= c <= '\u9fff' for c in options[key]):
                    height = 9.5
                letters.append(relief(options[key], height))
        points, faces = add_base(points, faces, base, letters)
    obj = reconstruct(points, faces, letters)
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
    report = checks(xyz, triangles.reshape(-1, 3))
    Path(dest).with_name("checks.json").write_text(json.dumps(report, allow_nan=False), encoding="utf8")
    with open(dest, 'wb') as out:
        np.array([len(xyz), len(triangles) // 3], dtype="<u4").tofile(out)
        xyz.tofile(out)
        triangles.astype("<u4").tofile(out)


build()
