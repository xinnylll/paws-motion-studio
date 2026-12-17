"""Surface-aware dog skin weights in the add-on's rig frame (+Z up, -Y forward)."""
import numpy as np


def ramp(low, high, value):
    t = np.clip((value - low) / max(high - low, 1e-6), 0, 1)
    return t * t * (3 - 2 * t)


def chain_weights(weights, names, centers, coordinate):
    """Blend the two neighbouring segments across each joint."""
    remaining = np.ones(len(coordinate))
    for i, name in enumerate(names[:-1]):
        next_weight = ramp(centers[i], centers[i + 1], coordinate)
        weights[name] = remaining - next_weight
        remaining = next_weight
    weights[names[-1]] = remaining


def paint(points, heads, leg_sides=None, scale=1.):
    x, y, z = points.T
    front = (heads['c_thigh_b_dupli_001.l'] + heads['c_thigh_b_dupli_001.r']) / 2
    rear = (heads['c_thigh_b.l'] + heads['c_thigh_b.r']) / 2
    spine = ['root.x', 'spine_01.x', 'spine_02.x', 'spine_03.x']
    weights = {}
    centers = [-heads[n][1] for n in spine]
    chain_weights(weights, spine, np.maximum.accumulate(centers), -y)

    def layer(mask, parts):
        for name in weights:
            weights[name] *= 1 - mask
        for name, values in parts.items():
            weights[name] = mask * values

    # The shoulder and hip transition higher on the outer surface than under the belly.
    middle = (front[1] + rear[1]) / 2
    for suffix in ('_dupli_001', ''):
        for side, sign in [('l', 1), ('r', -1)]:
            names = [part + suffix + '.' + side for part in ('c_thigh_b', 'thigh_stretch', 'leg_stretch', 'foot', 'toes_01')]
            hip, knee, ankle, paw, toes = (heads[n] for n in names)
            limb_length = hip[2]
            outer = ramp(0, abs(hip[0]) * 1.3, sign * x)
            upper = limb_length * (.88 + .26 * outer)
            lower = limb_length * (.47 + .16 * outer) * np.clip(scale ** .5, .8, 1.1)
            limb = 1 - ramp(0, 1, (z - lower) / (upper - lower))
            own_side = (sign * x > 0).astype(float)
            if leg_sides is not None:
                own_side = np.where(leg_sides == 0, own_side, leg_sides == sign)
            limb *= own_side * (1 - ramp(.48, .77, z / limb_length) *
                                (1 - ramp(0, abs(hip[0]) * .9, sign * x)))
            along = (y - middle) / (hip[1] - middle)
            limb *= ramp(.02, .75, along + .42 * (1 - ramp(.42, .83, z / limb_length)))
            # Avoid collapsing broad furry paws into a point at the toe joint.
            parts = {}
            levels = [hip[2], knee[2], ankle[2], paw[2]]
            centers = [-.5 * (a + b) for a, b in zip(levels, levels[1:])] + [-paw[2] * .45]
            centers[0] += .025 * scale
            centers[1] += .02 * scale
            chain_weights(parts, names[:4], np.maximum.accumulate(centers), -z)
            toe = .42 * ramp(.0, max(.035 * scale, paw[1] - toes[1]), toes[1] - y)
            parts[names[4]] = parts[names[3]] * toe
            parts[names[3]] *= 1 - toe
            layer(limb, parts)

    # Keep the skull and muzzle together. Only the lateral ear flaps follow ear motion.
    head, neck = heads['head.x'], heads['neck.x']
    span = max(.12, np.linalg.norm(head - neck))
    rise = (z - neck[2] + .72 * (neck[1] - y)) / span
    neck_mask = ramp(-.58, .32, rise) * (1 - ramp(neck[1] + .12, neck[1] + .26, y))
    skull = ramp(-.18, .61, rise)
    parts = {'neck.x': 1 - skull, 'head.x': skull.copy()}
    for side, sign in [('l', 1), ('r', -1)]:
        base, tip = 'c_ear_01.' + side, 'c_ear_02.' + side
        if base not in heads or tip not in heads:
            continue
        ear = heads[base]
        length = np.clip(np.linalg.norm(heads[tip] - ear), .045, .15)
        outward = ramp(abs(ear[0]) * .95, abs(ear[0]) + length, sign * x)
        direction = np.sign(heads[tip][2] - ear[2])
        flap = ramp(-.3 * length, 1.2 * length, direction * (z - ear[2]))
        strength = .17 * skull * outward * flap
        parts[base] = strength * .7
        parts[tip] = strength * .3
        parts['head.x'] -= strength
    layer(neck_mask, parts)

    tail = [f'c_tail_0{i}.x' for i in range(4)]
    if all(n in heads for n in tail):
        base = heads[tail[0]]
        start = max(rear[1], base[1])
        mask = ramp(start, start + .1, y) * ramp(min(base[2], rear[2]) - .04, rear[2] + .07, z)
        parts = {}
        distances = np.linalg.norm(np.diff([heads[n] for n in tail], axis=0), axis=1)
        chain_weights(parts, tail, np.r_[0, np.cumsum(np.maximum(distances, .015))],
                      np.linalg.norm(points - base, axis=1))
        layer(mask, parts)
    return weights


def smooth_surface(points, edges, weights):
    # UV splits are welded before this pass. Never blur through empty space between limbs.
    a, b = edges.T
    distance = np.linalg.norm(points[a] - points[b], axis=1)
    strength = 1 / np.maximum(distance, .003)
    degree = np.bincount(a, strength, len(points)) + np.bincount(b, strength, len(points))
    connected = degree > 0
    iterations = int(np.clip(14 * (.02 / max(np.median(distance), .001)) ** 2, 5, 32))
    for _ in range(iterations):
        for col in weights.T:
            nearby = np.bincount(a, strength * col[b], len(points)) + np.bincount(b, strength * col[a], len(points))
            col[connected] = .4 * col[connected] + .6 * nearby[connected] / degree[connected]
    # Fade small influences before pruning to avoid a visible step when the fourth bone changes.
    weights **= 1.08
    selected = np.argpartition(weights, -4, axis=1)[:, -4:]
    sparse = np.zeros_like(weights)
    np.put_along_axis(sparse, selected, np.take_along_axis(weights, selected, axis=1), axis=1)
    return sparse / sparse.sum(axis=1, keepdims=True)


def repaint(core, rig, mesh, limit):
    import bpy
    from topology import proportions

    height = float(rig['qar_height'])
    transform = rig.matrix_world.inverted() @ mesh.matrix_world
    heads = {bone.name: np.array(bone.head_local) / height for bone in rig.data.bones if bone.use_deform}
    proxy, mapping = core.welded_proxy(mesh)
    try:
        local = [transform @ v.co for v in proxy.vertices]
        edges = np.array([tuple(edge.vertices) for edge in proxy.edges], dtype=np.int32)
        model = core.WeightModel(rig)
        model.learn_sides(local, edges)
        sides = np.array([{'l': 1, 'r': -1, None: 0}[model.leg_side.get(p.to_tuple())] for p in local])
        points = np.array(local) / height
        parts = paint(points, heads, sides, proportions(rig)['legScale'])
        names = list(parts)
        values = smooth_surface(points, edges, np.column_stack(list(parts.values())))
        if not np.isfinite(values).all() or np.any(values < 0):
            raise ValueError('Invalid surface weights')
        weights = []
        for point, row in zip(local, values):
            groups = {}
            for i in np.flatnonzero(row > 1e-6):
                name = names[i]
                amount = float(row[i])
                allowed = model.allowed(point, name)
                if allowed < 1:
                    if name.startswith('c_ear'):
                        parent = 'head.x'
                    elif '_dupli_001' in name:
                        parent = 'spine_03.x'
                    else:
                        parent = 'root.x'
                    # Only taper close to the anatomical boundary, not across the entire limb.
                    keep = min(1., allowed * 8)
                    groups[parent] = groups.get(parent, 0.) + amount * (1 - keep)
                    amount *= keep
                groups[name] = groups.get(name, 0.) + amount
            weights.append(core.normalize(groups, limit))
        weights, _ = core.transfer_loose_parts(proxy, local, weights, height, limit)
        # Transferred accessory weights may be valid at the donor, but not
        # at the receiving point. Check the same spatial gates used by validate().
        spatial = core.WeightModel(rig)
        for i, point in enumerate(local):
            valid = {name: w for name, w in weights[i].items() if spatial.allowed(point, name) > 1e-6}
            if len(valid) == len(weights[i]):
                continue
            if not valid:
                donor = max(weights[i], key=weights[i].get)
                parent = ('head.x' if donor.startswith('c_ear') else
                          'spine_03.x' if '_dupli_001' in donor else 'root.x')
                valid = {parent: 1.}
            weights[i] = core.normalize(valid, limit)
    finally:
        bpy.data.meshes.remove(proxy)

    for group in list(mesh.vertex_groups):
        if group.name in heads:
            mesh.vertex_groups.remove(group)
    groups = {name: mesh.vertex_groups.new(name=name) for name in heads}
    for index, welded in enumerate(mapping):
        for name, value in weights[welded].items():
            groups[name].add([index], value, 'REPLACE')
    # glTF uses linear skinning. Match it in the editable Blender preview as well.
    for modifier in mesh.modifiers:
        if modifier.type == 'ARMATURE':
            modifier.use_deform_preserve_volume = False
    mesh['paws_surface_skin'] = 1
    bpy.context.view_layer.update()
