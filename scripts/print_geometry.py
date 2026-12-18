"""Build the support plate and estimate print constraints in model units."""
import math
import numpy as np


def disc(center, radii, top=1.5):
    count = 128
    angle = np.arange(count) * math.tau / count
    xy = center + np.stack([np.cos(angle), np.sin(angle)], axis=1) * radii
    rings = [np.column_stack([xy, np.full(count, z)]) for z in (-3, top)]
    triangles = []
    for a in range(count):
        b = (a + 1) % count
        triangles.extend([(a, b, b+count), (a, b+count, a+count)])
        if 0 < a < count - 1:
            triangles.extend([(0, b, a), (count, a+count, b+count)])
    return np.vstack(rings), np.asarray(triangles)


def add_base(points, faces, shape, letters):
    # +Y points away from the viewer. Keep a clear space in front of all
    # parts near the ground, including the tail in sitting and sleeping poses.
    feet = points[points[:, 2] < 3, :2]
    near = points[points[:, 2] < 7, :2]
    front = near[:, 1].min() - 2.5
    footprint = [feet, np.array([[0., 0.]])]
    for line, _ in letters:
        line[:, 1] += front - line[:, 1].max()
        front = line[:, 1].min() - 1.8
        footprint.append(line[:, :2])
    support = np.vstack(footprint)
    low, high = support.min(0), support.max(0)
    center = np.array([0., .5*(high[1]+low[1]) if letters else 0.])
    delta = np.abs(support-center)
    radii = np.maximum(delta.max(0)+4, np.maximum([16., 16.], np.ptp(points[:, :2], axis=0)*.34))
    if shape == "circle":
        radii[:] = radii.max()
    # Contain the entire label and every contact point with a small margin.
    radii *= max(1., np.linalg.norm((delta+2.4)/radii, axis=1).max())
    pieces = [disc(center, radii)]
    if shape == "paw":
        for x, y in [(-.86,.53), (-.32,.95), (.32,.95), (.86,.53)]:
            pieces.append(disc(center+radii*[x,y], radii*[.255,.345], 1.75))
    xyz, indices, offset = [points], [faces], len(points)
    for vertices, triangles in pieces + letters:
        indices.append(triangles + offset)
        xyz.append(vertices)
        offset += len(vertices)
    return np.vstack(xyz), np.vstack(indices)


def support_margin(xy, target):
    # Convex hull of all contact patches, not the bounding box of the mesh.
    p = sorted(set(map(tuple, xy)))
    if len(p) < 3:
        return None

    def chain(seq):
        stack = []
        for x, y in seq:
            while len(stack) > 1:
                (a, b), (c, d) = stack[-2:]
                if (c-a)*(y-b) - (d-b)*(x-a) > 0:
                    break
                stack.pop()
            stack.append((x, y))
        return stack[:-1]

    hull = np.array(chain(p) + chain(reversed(p)))
    if len(hull) < 3:
        return None
    edges = np.roll(hull, -1, axis=0) - hull
    d = target - hull
    distance = (edges[:, 0]*d[:, 1] - edges[:, 1]*d[:, 0]) / np.linalg.norm(edges, axis=1)
    return round(float(distance.min()), 4)


def checks(xyz, faces):
    from mathutils.bvhtree import BVHTree
    a, b, c = xyz[faces].astype(np.float64).transpose(1, 0, 2)
    normals = np.cross(b-a, c-a)
    areas = np.linalg.norm(normals, axis=1)
    tetra = np.einsum('ij,ij->i', a, normals)
    center = tetra @ (a+b+c) / (4 * tetra.sum())
    normals /= areas[:, None]
    centroids = (a+b+c) / 3
    above = centroids[:, 2] > .18
    overhang = areas[above & (normals[:, 2] < -math.sqrt(.5))].sum() / areas[above].sum()
    contact = xyz[xyz[:, 2] <= .08, :2].astype(np.float64)
    # Equally spaced samples in cumulative surface area. A short inward ray
    # is a thin-feature hint only, not a full wall thickness certification.
    tree = BVHTree.FromPolygons(xyz, faces, all_triangles=True)
    cumulative = np.cumsum(areas)
    targets = (np.arange(2500) + .5) * (cumulative[-1]/2500)
    depths = []
    for i in np.searchsorted(cumulative, targets):
        n = normals[i]
        _, normal, index, distance = tree.ray_cast(centroids[i] - .003*n, -n)
        if index is not None and index != i and normal.dot(-n) > .05:
            depths.append(distance + .003)
    return dict(support=support_margin(contact, center[:2]), samples=len(depths),
                thin=round(float(np.percentile(depths, 2)), 4) if depths else None,
                overhang=round(float(overhang), 5), volume=round(float(tetra.sum()/6), 3))
