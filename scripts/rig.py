"""Run the existing Quadruped Auto Rig add-on from a clean Blender process."""

import hashlib
import json
import math
from pathlib import Path
import sys

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from skin import repaint
from skin_review import evaluate
from topology import refine_surface
from correctives import build as build_correctives


def progress(stage, value):
    print(f"PAWS_PROGRESS {stage} {value}", flush=True)


def refine_rest_pose(context, addon, rig, correction_path):
    """Apply landmarks reviewed for this mesh, in rig-local units of model height."""
    corrections = json.loads(Path(correction_path).read_text(encoding='utf8'))
    height = rig['qar_height']
    addon.core.activate(context, rig)
    bpy.ops.object.mode_set(mode='EDIT')
    try:
        edited = rig.data.edit_bones
        connected = [bone.name for bone in edited if bone.use_connect and
                     (bone.name in corrections or bone.parent.name in corrections)]
        for name in connected:
            edited[name].use_connect = False
        for name, (head, tail) in corrections.items():
            bone = edited[name]
            bone.head = Vector(head) * height
            bone.tail = Vector(tail) * height
        for name in connected:
            bone = edited[name]
            if name not in corrections:
                bone.parent.tail = bone.head
            elif bone.parent.name not in corrections:
                bone.head = bone.parent.tail
            elif (bone.head - bone.parent.tail).length > height * 1e-5:
                raise ValueError(f'Edited bone no longer meets its parent: {name}')
            bone.use_connect = True
        for name in corrections:
            roll_axis = (0, 0, 1) if name.startswith('c_tail') else (0, 1, 0)
            edited[name].align_roll(Vector(roll_axis))
    finally:
        bpy.ops.object.mode_set(mode='OBJECT')


def import_model(source):
    if Path(source).suffix.lower() == '.fbx':
        bpy.ops.import_scene.fbx(filepath=source)
    else:
        bpy.ops.import_scene.gltf(filepath=source)


def bind_model(addon, context, settings, source, correction=None, weight_editor=None):
    import_model(source)
    meshes = [obj for obj in context.scene.objects if obj.type == 'MESH']
    if not meshes:
        raise ValueError('模型没有可绑定的网格。')
    for obj in context.view_layer.objects:
        obj.select_set(False)
        if obj.type == 'ARMATURE':
            obj.hide_set(True)
    body = max(meshes, key=lambda mesh: len(mesh.data.vertices))
    body.select_set(True)
    context.view_layer.objects.active = body
    progress('rigging', 5)
    source_mesh = addon.selected_source(context, settings, merge=True)
    rig = addon.core.generate(context, source_mesh, settings)
    if correction:
        refine_rest_pose(context, addon, rig, correction)
    rig['paws_topology'] = json.dumps(refine_surface(rig, source_mesh))
    context.view_layer.update()
    addon.core.bind(context, source_mesh, rig, settings)
    mesh = settings.bound
    if weight_editor is not None:
        weight_editor(addon.core, rig, mesh, settings.max_influences)
    validation = addon.core.validate(mesh, rig)
    if validation['unweighted'] or validation['nonfinite']:
        raise ValueError('绑定模型包含无效或缺失的顶点权重。')
    return rig, mesh


def retarget(addon, context, settings, rig, mesh, library):
    names = addon.anim.library_clips(library)
    progress('animating', 0)
    actions = addon.anim.apply_library(
        context, rig, mesh, library, names, settings.ground_contact,
        progress=lambda done, total: progress('animating', round(75 * done / total)),
    )
    rig.animation_data.action = None
    for action in actions:
        label = action['qar_clip']
        track = rig.animation_data.nla_tracks.new()
        track.name = label
        strip = track.strips.new(label, int(action.frame_range[0]), action)
        strip.action_slot = action.slots[0]
        track.mute = True
    return actions


def export_glb(context, objects, output, animated=False):
    if objects:
        for obj in context.view_layer.objects:
            obj.select_set(False)
        for obj in objects:
            obj.select_set(True)
        context.view_layer.objects.active = objects[0]
    if bpy.ops.export_scene.gltf(
        filepath=output, export_format='GLB', use_selection=bool(objects), export_animations=animated,
        export_animation_mode='ACTIONS', export_merge_animation='NLA_TRACK',
        export_anim_slide_to_zero=True, export_frame_range=False,
        export_def_bones=False, export_yup=True,
    ) != {'FINISHED'}:
        raise RuntimeError('GLB 导出失败。')


def save_blend(path):
    bpy.ops.file.pack_all()
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=path)


def snapshot(rig, mesh, folder, stem, core, deformation):
    """Keep geometry local. The review API receives only projections and rig metrics."""
    height = rig['qar_height']
    bones = {}
    for bone in rig.data.bones:
        bones[bone.name] = {
            'head': [round(x / height, 5) for x in bone.head_local],
            'tail': [round(x / height, 5) for x in bone.tail_local],
            'connectedTo': bone.parent.name if bone.use_connect else None,
        }
    report = core.validate(mesh, rig, anatomy=True)
    report['topology'] = json.loads(rig.get('paws_topology', 'null'))
    if (report['unweighted'] or report['nonfinite'] or report['max_influences'] > 4
            or report['max_sum_error'] > 1e-5):
        raise ValueError('Invalid skin weights')
    if stem == 'rigged' or not (folder / 'geometry.json').exists():
        transform = rig.matrix_world.inverted() @ mesh.matrix_world
        mesh.data.calc_loop_triangles()
        geometry = {
            'vertices': [[round(x / height, 6) for x in transform @ v.co] for v in mesh.data.vertices],
            'triangles': [tuple(t.vertices) for t in mesh.data.loop_triangles],
        }
        (folder / 'geometry.json').write_text(json.dumps(geometry), encoding='utf8')
    report['deformation'] = deformation
    (folder / f'{stem}.json').write_text(json.dumps({'bones': bones, 'weights': report}), encoding='utf8')


def adjust_binding(context, addon, settings, moves):
    rig = settings.rig
    height = rig['qar_height']
    addon.core.activate(context, rig)
    bpy.ops.object.mode_set(mode='EDIT')
    try:
        bones = rig.data.edit_bones
        original = {b.name: (b.head.copy(), b.tail.copy()) for b in bones}
        connected = [b for b in bones if b.use_connect]
        for bone in connected:
            bone.use_connect = False
        for move in moves:
            bone = bones[move['bone']]
            offset = Vector((move['dx'], move['dy'], move['dz']))
            if not math.isfinite(offset.length) or offset.length > .06001:
                raise ValueError('Joint offset out of range')
            bone.head += offset * height
            if not any(child.parent == bone for child in connected):
                bone.tail += offset * height
        for bone in connected:
            bone.parent.tail = bone.head
            bone.use_connect = True
        for bone in bones:
            head, tail = original[bone.name]
            old = tail - head
            new = bone.tail - bone.head
            if not .45 * old.length <= new.length <= 1.8 * old.length or old.dot(new) <= 0:
                raise ValueError(f'Invalid bone length or direction: {bone.name}')
            if (new - old).length > height * 1e-6:
                vertical = bone.name in addon.core.BODY or bone.name.startswith('c_tail')
                bone.align_roll(Vector((0, 0, 1) if vertical else (0, 1, 0)))
    finally:
        bpy.ops.object.mode_set(mode='OBJECT')
    progress('refining', 70)
    previous = settings.bound
    source = rig['qar_source_object']
    mesh, _ = addon.core.bind(context, source, rig, settings)
    bpy.data.objects.remove(previous, do_unlink=True)
    context.view_layer.update()
    return rig, mesh


def main(weight_editor=None):
    args = sys.argv[sys.argv.index('--') + 1:]
    stage = args.pop(1) if args[0] == '--stage' else 'all'
    if stage != 'all':
        args.pop(0)
    addon_root, library, source, output, *options = args
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if stage == 'source':
        import_model(source)
        export_glb(bpy.context, None, output)
        return

    sys.path.insert(0, addon_root)
    import quadruped_auto_rig as addon

    addon.register()
    if stage in ('animate', 'refine'):
        bpy.ops.wm.open_mainfile(filepath=source, load_ui=False)
    context = bpy.context
    settings = context.scene.qar_settings
    settings.library_path = library
    settings.max_influences = 4
    edits, polish = [], False
    if stage in ('animate', 'refine'):
        rig, mesh = settings.rig, settings.bound
        if not addon.has_binding(context):
            raise ValueError('绑骨工程缺少有效的犬类骨架与蒙皮。')
        if stage == 'refine':
            plan = json.loads(Path(options[2]).read_text(encoding='utf8'))
            edits = plan.get('edits', [])
            polish = plan.get('polish', False)
            if plan['moves']:
                rig, mesh = adjust_binding(context, addon, settings, plan['moves'])
    else:
        correction = options[0] if stage == 'all' and options else None
        if stage == 'rig':
            with open(source, 'rb') as stream:
                digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            # The reviewed landmarks belong only to the exact bundled poodle mesh.
            if digest == '1860958c7da102f8e3915c7c93833379b6fcec6382fd7284ab7acde32cc58950':
                correction = Path(__file__).with_name('poodle-landmarks.json')
        rig, mesh = bind_model(addon, context, settings, source, correction, weight_editor)

    if stage in ('rig', 'refine'):
        if not mesh.get('paws_surface_skin'):
            repaint(addon.core, rig, mesh, settings.max_influences)
        progress('rigging' if stage == 'rig' else 'refining', 85)
        folder = Path(output).parent
        deformation = evaluate(addon, context, rig, mesh, library, folder, options[1], edits,
                               auto=stage == 'rig' or bool(edits), polish=polish)
        snapshot(rig, mesh, folder, options[1], addon.core, deformation)
        export_glb(context, [rig, mesh], output)
        save_blend(options[0])
        return

    if stage == 'animate' and not mesh.get('paws_surface_skin'):
        repaint(addon.core, rig, mesh, settings.max_influences)
    actions = retarget(addon, context, settings, rig, mesh, library)
    progress('animating', 77)
    report = build_correctives(addon, rig, mesh, actions, settings.ground_contact,
                               enhanced=not options or options[0] != 'reference', progress=progress)
    Path(output).with_suffix('.correctives.json').write_text(json.dumps(report), encoding='utf8')
    progress('animating', 90)
    export_glb(context, [rig, mesh], output, animated=True)
    if len(options) > 1:
        walk = next((action for action in actions if action['qar_clip'] == 'Walk_F_IP'), actions[0])
        addon.anim.play(context, rig, walk)
        if report['count']:
            key_action = next(a for a in bpy.data.actions if a.get('paws_clip') == walk['qar_clip'])
            addon.anim.assign(mesh.data.shape_keys, key_action)
            context.scene.frame_set(1)
        rig.show_in_front = False
        addon.core.activate(context, mesh)
        save_blend(options[1])
    print('PAWS_RESULT ' + json.dumps({'clips': len(actions)}), flush=True)


if __name__ == '__main__':
    main()
