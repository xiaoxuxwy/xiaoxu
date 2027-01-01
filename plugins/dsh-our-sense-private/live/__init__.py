# -*- coding: utf-8 -*-
"""私有「实时观听」识别引擎包（本地、默认不自行开启）。

    from live import LiveSenseEngine
    eng = LiveSenseEngine()
    eng.start()
    eng.feed_frame(frame_bgr, t_rel)
    record = eng.stop()
"""
from .engine import LiveEngineError, LiveSenseEngine, RECORD_MAX_S, VIDEO_MAX_S
from .identities import IdentityMatcher, DEFAULT_MATCH_T, DEFAULT_UNCERTAIN_T

__all__ = [
    "LiveSenseEngine",
    "LiveEngineError",
    "IdentityMatcher",
    "DEFAULT_MATCH_T",
    "DEFAULT_UNCERTAIN_T",
    "RECORD_MAX_S",
    "VIDEO_MAX_S",
]
