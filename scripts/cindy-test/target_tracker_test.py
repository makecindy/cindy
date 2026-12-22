import unittest

import cv2 as cv
import numpy as np
from target_tracker import Tracker


class TrackingTest(unittest.TestCase):
    def setUp(self):
        self.tracker = Tracker()
        self.seed = np.random.default_rng(32173)
        self.box = dict(left=400, top=300, right=600, bottom=650)
        self.src = self.make_target(800, 500, self.box)

    def make_target(self, width, height, box):
        canvas = np.full((height, width), 48, np.uint8)
        x, y = int(width * box["left"] / 1000), int(height * box["top"] / 1000)
        dx, dy = int(width * box["right"] / 1000), int(height * box["bottom"] / 1000)
        for i in range(100):
            point = (self.seed.integers(x+4, dx-4), self.seed.integers(y+4, dy-4))
            cv.circle(canvas, point, int(self.seed.integers(2, 6)), int(self.seed.integers(80, 250)), -1)
        return canvas

    def test_motion_and_scale_at_different_screen_positions_and_resolutions(self):
        for width, height, box, direction in [
            (800, 500, self.box, -1),
            (1024, 600, dict(left=125, top=100, right=375, bottom=550), 1),
            (600, 800, dict(left=625, top=420, right=925, bottom=630), -1)
        ]:
            with self.subTest(width=width):
                source = self.make_target(width, height, box)
                cx = width * (box["left"] + box["right"]) / 2000
                cy = height * (box["top"] + box["bottom"]) / 2000
                self.assertTrue(self.tracker.start(source, box)["ok"])
                for i in range(1, 10):
                    transform = cv.getRotationMatrix2D((cx, cy), 0, 1 + i * 0.04)
                    transform[:, 2] += [direction * i * 9, i * 3]
                    moved = cv.warpAffine(source, transform, (width, height))
                    sample = self.tracker.update(moved)
                    self.assertTrue(sample["ok"], sample)
                    self.assertAlmostEqual(sample["scale"], 1 + i * 0.04, delta=0.035)
                    bounds = sample["box"]
                    self.assertAlmostEqual(width * (bounds["left"] + bounds["right"]) / 2000,
                                           cx + direction * i * 9, delta=2.5)

    def test_lower_occlusion_preserves_visible_landmark(self):
        self.tracker.start(self.src, self.box)
        shifted = cv.warpAffine(self.src, np.float32([[1, 0, -9], [0, 1, 7]]), (800, 500))
        cv.rectangle(shifted, (298, 254), (484, 352), 155, -1)
        result = self.tracker.update(shifted)
        self.assertTrue(result["ok"], result)
        self.assertAlmostEqual(result["box"]["left"], 388.75, delta=3)
        self.assertAlmostEqual(result["box"]["bottom"], 664, delta=3)

    def test_disappeared_or_replaced_target_stays_lost_until_reset(self):
        for target in [np.full_like(self.src, 120), self.make_target(800, 500, self.box),
                       np.flip(self.src, axis=0).copy(), np.zeros((300, 200), np.uint8)]:
            self.tracker.start(self.src, self.box)
            self.assertFalse(self.tracker.update(target)["ok"])
            self.assertEqual(self.tracker.update(self.src)["reason"], "NO_TARGET")

    def test_static_background_cannot_substitute_for_target(self):
        source = self.make_target(800, 500, dict(left=0, top=0, right=1000, bottom=1000))
        updated = source.copy()
        source[150:325, 320:480] = self.src[150:325, 320:480]
        updated[150:325, 320:480] = 5
        self.tracker.start(source, self.box)
        self.assertFalse(self.tracker.update(updated)["ok"])

    def test_flat_or_invalid_initial_region(self):
        for box in [None, {}, dict(self.box, left=590), dict(self.box, top=-1),
                    dict(self.box, bottom=1100), dict(self.box, left=True), dict(self.box, extra=0)]:
            self.assertFalse(self.tracker.start(self.src, box)["ok"])
        result = self.tracker.start(np.zeros_like(self.src), self.box)
        self.assertEqual(result["reason"], "LOW_TEXTURE")


if __name__ == "__main__":
    unittest.main()
