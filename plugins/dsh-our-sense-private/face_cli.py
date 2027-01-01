#!/usr/bin/env python
"""face_lib 命令行入口（不依赖 cwd：python face_cli.py ...）。"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from face_lib.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
