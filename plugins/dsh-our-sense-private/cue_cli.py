#!/usr/bin/env python
"""face_cue 命令行入口（不依赖 cwd：python cue_cli.py <image> [--all]）。"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from face_cue.cues import main

if __name__ == "__main__":
    raise SystemExit(main())
