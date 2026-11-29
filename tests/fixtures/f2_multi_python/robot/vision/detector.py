import numpy as np
import requests
from robot.util import clamp


def detect(frame):
    arr = np.asarray(frame)
    score = clamp(arr.mean(), 0, 1)
    requests.post("http://localhost:8000/api/frames", json={"score": score})
    return score
