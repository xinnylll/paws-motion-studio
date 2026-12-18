"""Run in Blender to exercise the same NumPy, mathutils and BVH as the rig worker."""
from pathlib import Path
import sys
import unittest
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from skin_guard import screen_weights
from skin_review import skin_positions
from pose_surface import Surface
from motion_fit import guard_folds
from contact_fit import isolated_pairs, separate_folds, separating_axes
from print_geometry import support_margin, add_base


def transforms(frames=1, bones=1):
    return np.tile(np.eye(4)[:3], (frames, bones, 1, 1))


class WeightTests(unittest.TestCase):
    def setUp(self):
        self.points = np.array([[0., 0, 0], [1., 0, 0], [0., 1., 0], [0., 1., 0], [-1., 0, 0]])
        self.tri = np.array([[0, 1, 2], [0, 3, 4]])
        self.weights = np.array([[1., 0], [1., 0], [.1, .9], [.1, .9], [1., 0]])
        self.mats = transforms(3, 2)
        self.mats[:, 1, 1, 3] = -1.

    def screen(self, new):
        return screen_weights(self.points, self.weights, new, self.mats, self.tri,
                              ['start', 'walk', 'walk'], skin_positions)

    def test_uv_seams_keep_matching_weights_and_sum(self):
        better = self.weights.copy()
        better[2:4] = [.9, .1]
        result, stats = self.screen(better)
        self.assertLess(stats['after'], stats['before'])
        self.assertEqual(stats['retained'], 2)
        np.testing.assert_allclose(result[2], result[3])
        np.testing.assert_allclose(result.sum(1), 1.)
        self.assertTrue((result >= 0).all())
        np.testing.assert_array_equal(result[[0, 1, 4]], self.weights[[0, 1, 4]])

    def test_more_compression_is_rejected(self):
        worse = self.weights.copy()
        worse[2:4] = [.01, .99]
        result, stats = self.screen(worse)
        self.assertEqual(stats['retained'], 0)
        np.testing.assert_array_equal(result, self.weights)
        result, stats = self.screen(self.weights.copy())
        self.assertEqual(stats['proposed'], 0)

    def test_welding_and_rigid_motion(self):
        surface = Surface(self.points, self.weights, self.tri)
        self.assertEqual(surface.weld[2], surface.weld[3])
        pose = transforms(1, 2)[0]
        pose[:, :, 3] = [1., 0., .6]
        offset = surface.correction(pose)
        self.assertTrue(np.isfinite(offset).all())
        np.testing.assert_allclose(offset, 0., atol=1e-8)

    def test_morph_projection_preserves_floor_and_raises_area(self):
        points = np.array([[0., 0, 0], [.01, 0., 0], [0., .01, 0.]])
        triangles = np.array([[0, 1, 2]])
        surface = Surface(points, np.ones((3, 1)), triangles)
        index = surface.weld[2]
        keys = np.zeros((2, 3, 3))
        keys[0, index, 1] = -.009
        result = guard_folds(surface, transforms(2), np.array([[1., 0.], [.96, .04]]), keys)
        a, b, c = (surface.p + result[0])[surface.weld]
        self.assertGreater(np.cross(b-a, c-a)[2], .000025)
        np.testing.assert_array_equal(result[:, :, 2], 0.)
        self.assertTrue(np.isfinite(result).all())

    def test_sparse_fold_separates_without_moving_inactive_keys(self):
        # A small fold, plus an unused key and a completely unrelated vertex.
        points = np.array([[0., 0., .2], [.02, 0., .2], [0., .02, .2],
                           [.005, .005, .1998], [.005, .01, .206], [.01, .005, .206],
                           [.04, .04, 0.]])
        surface = Surface(points, np.ones((7, 1)), np.array([[0, 1, 2], [3, 4, 5]]))
        matrices, factors = transforms(), np.array([[1., 0.]])
        keys = np.zeros((2, 7, 3))
        hits = isolated_pairs(surface, matrices, factors, keys, {'move': (0, 1, None)})
        np.testing.assert_array_equal(hits, [[0, 0, 1]])
        refined = separate_folds(surface, matrices, factors, keys, hits)
        self.assertTrue(np.isfinite(refined).all())
        self.assertLessEqual(np.linalg.norm(refined, axis=-1).max(), .00100001)
        np.testing.assert_array_equal(refined[1], 0.)
        np.testing.assert_array_equal(refined[:, surface.weld[6]], 0.)
        self.assertEqual(len(surface.pairs(surface.p + refined[0])), 0)

    def test_separation_skips_coplanar_and_degenerate_faces(self):
        a = np.array([[[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]], np.zeros((3, 3))])
        normal, depth = separating_axes(a, a)
        self.assertTrue(np.isfinite(normal).all())
        self.assertEqual(depth[0], 0.)
        self.assertTrue(np.isinf(depth[1]))

    def test_stability_uses_contact_hull_not_the_bounding_rectangle(self):
        feet = np.array([[0., 0.], [0., 2.], [2., 0.]])
        self.assertGreater(support_margin(feet, [.5, .5]), 0.)
        self.assertLess(support_margin(feet, [1.8, 1.8]), 0.)
        self.assertIsNone(support_margin(feet[:2], [0., 0.]))
        xyz = np.column_stack((feet, [0., 0., 0.]))
        for shape in ['circle', 'ellipse', 'paw']:
            vertices, faces = add_base(xyz, np.array([[0, 1, 2]]), shape, [])
            self.assertEqual(vertices[:, 2].min(), -3.)
            self.assertLess(faces.max(), len(vertices))


if __name__ == '__main__':
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(WeightTests)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise RuntimeError('Solver regression')

