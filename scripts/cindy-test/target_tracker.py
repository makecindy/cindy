import base64
import json
import math
import os
import sys

os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "16777216"
import cv2 as cv
import numpy as np

cv.setNumThreads(2)
FIELDS = ("left", "top", "right", "bottom")


def features(image, box, previous=None):
    height, width = image.shape
    x, y, r, b = np.rint(box).astype(int)
    mask = np.zeros_like(image)
    mask[max(0, y):min(height, b), max(0, x):min(width, r)] = 255
    spacing = max(3, round(min(r - x, b - y) / 16))
    if previous is not None:
        for point in np.rint(previous).astype(int):
            cv.circle(mask, tuple(point), spacing, 0, -1)
    found = cv.goodFeaturesToTrack(image, 120, 0.007, spacing, mask=mask, blockSize=5)
    return np.empty((0, 2), np.float32) if found is None else found.reshape(-1, 2)


def coverage(points, box):
    size = box[2:] - box[:2]
    spread = np.ptp(points, axis=0) / size
    area = cv.contourArea(cv.convexHull(points)) / float(np.prod(size))
    return min(1.0, float(np.min(spread)) / 0.42, area / 0.15)


class Tracker:
    def __init__(self):
        self.previous = None

    def lost(self, reason):
        self.previous = None
        return {"ok": False, "reason": reason}

    def result(self, confidence, count):
        h, w = self.previous.shape
        coords = np.clip(self.box * 1000 / [w, h, w, h], 0, 1000)
        return {"ok": True, "box": dict(zip(FIELDS, coords.round(3).tolist())),
                "confidence": round(confidence, 4), "points": count, "scale": round(self.scale, 5)}

    def start(self, image, box):
        if not isinstance(box, dict) or set(box) != set(FIELDS) or any(
                type(x) is not int or not 0 <= x <= 1000 for x in box.values()):
            return self.lost("INVALID_BOX")
        h, w = image.shape
        self.box = np.array([box[k] for k in FIELDS]) * np.array([w, h, w, h]) / 1000
        if min(self.box[2:] - self.box[:2]) < 12:
            return self.lost("INVALID_BOX")
        self.points = features(image, self.box)
        if len(self.points) < 7 or coverage(self.points, self.box) < 0.45:
            return self.lost("LOW_TEXTURE")
        self.previous = image
        self.scale = 1.0
        return self.result(1.0, len(self.points))

    def update(self, image):
        if self.previous is None:
            return self.lost("NO_TARGET")
        if image.shape != self.previous.shape:
            return self.lost("RESIZED")
        h, w = image.shape
        old = self.points
        params = dict(winSize=(21, 21), maxLevel=2,
                      criteria=(cv.TERM_CRITERIA_EPS | cv.TERM_CRITERIA_COUNT, 20, 0.03))
        new, ok1, err = cv.calcOpticalFlowPyrLK(self.previous, image, old, None, **params)
        back, ok2, _ = cv.calcOpticalFlowPyrLK(image, self.previous, new, None, **params)
        cycle = np.linalg.norm(back - old, axis=1)
        keep = ((ok1[:, 0] == 1) & (ok2[:, 0] == 1) & (err[:, 0] < 29) & (cycle < 1.8)
                & np.all((new >= 0) & (new < (w, h)), axis=1))
        if np.count_nonzero(keep) < 6:
            return self.lost("LOST_FLOW")
        a, b = old[keep], new[keep]
        transform, inliers = cv.estimateAffinePartial2D(
            a, b, method=cv.RANSAC, ransacReprojThreshold=2.9, maxIters=240, confidence=0.99)
        if transform is None or not np.all(np.isfinite(transform)):
            return self.lost("NO_CONSENSUS")
        good = inliers[:, 0] > 0
        tracked = b[good]
        count = len(tracked)
        support = count / len(a)
        if count < 6 or support < 0.54 or count / len(old) < 0.26:
            return self.lost("NO_CONSENSUS")
        extent = coverage(a[good], self.box)
        if extent < 0.38:
            return self.lost("OCCLUDED")
        linear = transform[:, :2]
        growth = math.hypot(*linear[0])
        size = self.box[2:] - self.box[:2]
        center = (self.box[:2] + self.box[2:]) / 2
        moved = linear @ center + transform[:, 2]
        if not 0.74 <= growth <= 1.42 or abs(math.atan2(*linear[1])) > 0.25 or (
                np.any(np.abs(moved - center) > np.array([w, h]) * 0.18)):
            return self.lost("DISCONTINUITY")
        size *= growth
        box = np.r_[moved - size / 2, moved + size / 2]
        visible = np.minimum(box[2:], [w, h]) - np.maximum(box[:2], 0)
        if np.min(visible / size) < 0.57 or min(size) < 10:
            return self.lost("OUT_OF_VIEW")
        confidence = float(0.4 * support + 0.3 * min(1, count / len(old) * 1.5)
                           + 0.2 * extent + 0.1 * min(1, count / 20))
        if confidence < 0.61:
            return self.lost("LOW_CONFIDENCE")
        self.scale *= growth
        self.previous = image
        self.box = box
        self.points = tracked
        if count < 85:
            extra = features(image, box, tracked)
            self.points = np.vstack([tracked, extra[:min(count // 3, 110 - count)]])
        return self.result(confidence, count)


def main():
    tracker = Tracker()
    print("READY", flush=True)
    for line in sys.stdin.buffer:
        if len(line) > 12_000_000:
            return
        try:
            data = json.loads(line)
            raw = base64.b64decode(data["jpeg"], validate=True)
            image = cv.imdecode(np.frombuffer(raw, np.uint8), cv.IMREAD_GRAYSCALE)
            if image is None or min(image.shape) < 40:
                result = tracker.lost("INVALID_FRAME")
            elif set(data) == {"box", "jpeg"}:
                result = tracker.start(image, data["box"])
            elif set(data) == {"jpeg"}:
                result = tracker.update(image)
            else:
                result = tracker.lost("INVALID_FRAME")
        except (ValueError, cv.error, KeyError, TypeError):
            result = tracker.lost("INVALID_FRAME")
        print(json.dumps(result, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
