"""face_lib CLI：enroll / match / list / delete / rename / cluster。

用法（在私有包根目录下）：
  python -X utf8 -m face_lib list
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

from .engine import DEFAULT_DET_T, FaceEngine, cosine, read_image
from .store import IMG_EXT, MATCH_T, UNCERTAIN_T, Gallery


class CliError(Exception):
    pass


def emit(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def images_in(d: Path) -> list[Path]:
    return sorted(p for p in d.rglob("*") if p.is_file() and p.suffix.lower() in IMG_EXT)


def engine_from(args) -> FaceEngine:
    return FaceEngine(model_dir=args.model_dir, det_threshold=args.det_t)


def collect_images(args) -> list[Path]:
    paths: list[Path] = []
    for p in args.image or []:
        q = Path(p)
        if q.is_dir():
            paths += images_in(q)
        elif q.is_file():
            paths.append(q)
        else:
            raise CliError(f"图像不存在: {q}")
    for d in args.dir or []:
        q = Path(d)
        if not q.is_dir():
            raise CliError(f"目录不存在: {q}")
        paths += images_in(q)
    seen, out = set(), []
    for p in paths:
        r = str(p.resolve())
        if r not in seen:
            seen.add(r)
            out.append(p)
    return out


def resolve_pid(gal: Gallery, args) -> str:
    if getattr(args, "person_id", None):
        if args.person_id not in gal.persons:
            raise CliError(f"person_id 不存在: {args.person_id}")
        return args.person_id
    if getattr(args, "name", None):
        pid = gal.find_by_name(args.name)
        if pid is None:
            raise CliError(f"名字不存在: {args.name}")
        return pid
    raise CliError("必须给出 --name 或 --person-id")


def validate_name(name: str) -> str:
    if name is None:
        raise CliError("缺少 --name")
    n = name.strip()
    if not n or len(n) > 64 or any(ord(c) < 32 for c in n):
        raise CliError("名字不合法（1–64 字符、无控制字符）")
    return n


# ---------------- enroll ----------------
def cmd_enroll(args) -> int:
    name = validate_name(args.name)
    imgs = collect_images(args)
    if not imgs:
        raise CliError("没有可入库的图片（用 --image 或 --dir 指定）")
    gal = Gallery(args.data_dir)
    eng = engine_from(args)
    pid = gal.find_by_name(name)
    created = pid is None
    if created:
        pid = gal.create_person(name)
    added, skipped = [], []
    det_ms_total = emb_ms_total = 0.0
    for img_path in imgs:
        try:
            img = read_image(img_path)
        except Exception as e:  # 坏图跳过，不阻断其它图
            skipped.append({"image": str(img_path), "reason": f"read_error: {type(e).__name__}: {e}"})
            continue
        faces, det_ms, emb_ms = eng.analyze(img, take_all=bool(args.all))
        det_ms_total += det_ms
        emb_ms_total += emb_ms
        if not faces:
            skipped.append({"image": str(img_path), "reason": "no_face"})
            continue
        for i, f in enumerate(faces):
            rel = gal.save_face_image(pid, f["aligned"], img_path.stem)
            gal.add_embedding(pid, f["embedding"], str(img_path.resolve()), rel, f["det_score"])
            added.append(
                {
                    "image": str(img_path),
                    "face_index": i,
                    "box": f["box"],
                    "det_score": f["det_score"],
                    "gallery_image": rel,
                }
            )
    if not added and created:
        gal.persons.pop(pid, None)  # 一个人脸也没入库，不留空条目
    if added:
        gal.save()
    out = {
        "ok": bool(added),
        "person_id": pid if added else None,
        "name": name,
        "created": created and bool(added),
        "added": len(added),
        "faces": added,
        "skipped": skipped,
        "gallery": str(gal.gallery_path),
        "timings_ms": {"detect": round(det_ms_total, 2), "embed": round(emb_ms_total, 2)},
    }
    emit(out)
    return 0 if added else 1


# ---------------- match ----------------
def cmd_match(args) -> int:
    if not (0.0 <= args.uncertain_t <= args.match_t <= 1.0):
        raise CliError("要求 0 <= uncertain-t <= match-t <= 1")
    eng = engine_from(args)
    gal = Gallery(args.data_dir)
    img = read_image(args.image)
    t_start = time.perf_counter()
    faces_rows, det_ms = eng.detect(img)
    thresholds = {"match": args.match_t, "uncertain": args.uncertain_t}
    base = {"gallery_size": len(gal.persons), "thresholds": thresholds}
    if faces_rows is None:
        emit(
            {
                "state": "no_face",
                "score": 0.0,
                "det_score": 0.0,
                **base,
                "timings_ms": {"detect": round(det_ms, 2), "embed": 0.0, "total": round((time.perf_counter() - t_start) * 1000.0, 2)},
            }
        )
        return 0
    per_face = []
    emb_ms_total = 0.0
    for row in faces_rows:
        t0 = time.perf_counter()
        emb, _ = eng.embed(img, row)
        emb_ms_total += (time.perf_counter() - t0) * 1000.0
        m = gal.match(emb, match_t=args.match_t, uncertain_t=args.uncertain_t, top_k=args.top_k)
        item = {
            "state": m["state"],
            "score": m["score"],
            "det_score": round(float(row[-1]), 4),
            "box": [round(float(x), 1) for x in row[:4]],
            "margin": m.get("margin"),
            "candidates": m.get("candidates", []),
        }
        if "name" in m:
            item["name"] = m["name"]
            item["person_id"] = m["person_id"]
        per_face.append(item)
    best = max(per_face, key=lambda x: x["score"])
    main = best if best["score"] >= args.uncertain_t else per_face[0]
    out = {"state": main["state"], "score": main["score"], "det_score": main["det_score"], **base}
    if "name" in main:
        out["name"] = main["name"]
        out["person_id"] = main["person_id"]
    out["box"] = main["box"]
    out["faces"] = per_face
    out["timings_ms"] = {
        "detect": round(det_ms, 2),
        "embed": round(emb_ms_total, 2),
        "total": round((time.perf_counter() - t_start) * 1000.0, 2),
    }
    emit(out)
    return 0


# ---------------- list ----------------
def cmd_list(args) -> int:
    gal = Gallery(args.data_dir)
    emit(
        {
            "gallery": str(gal.gallery_path),
            "exists": gal.gallery_path.is_file(),
            "count": len(gal.persons),
            "persons": gal.list_persons(),
        }
    )
    return 0


# ---------------- delete ----------------
def cmd_delete(args) -> int:
    if not args.person_id and not args.name:
        raise CliError("必须给出 --name 或 --person-id")
    gal = Gallery(args.data_dir)
    ids: list[str] = []
    if args.person_id:
        if args.person_id not in gal.persons:
            raise CliError(f"person_id 不存在: {args.person_id}")
        ids.append(args.person_id)
    if args.name:
        hits = [pid for pid, p in gal.persons.items() if p.get("name") == args.name]
        if not hits:
            raise CliError(f"名字不存在: {args.name}")
        ids += [h for h in hits if h not in ids]
    deleted = []
    for pid in ids:
        info = {"person_id": pid, "name": gal.persons[pid].get("name")}
        gal.delete(pid)
        deleted.append(info)
    emit({"ok": True, "deleted": deleted, "count": len(deleted), "gallery": str(gal.gallery_path)})
    return 0


# ---------------- rename ----------------
def cmd_rename(args) -> int:
    new_name = validate_name(args.to)
    gal = Gallery(args.data_dir)
    pid = resolve_pid(gal, args)
    other = gal.find_by_name(new_name)
    if other and other != pid:
        raise CliError(f"名字已被占用: {new_name}")
    old_name = gal.persons[pid].get("name")
    gal.rename(pid, new_name)
    gal.save()
    emit({"ok": True, "person_id": pid, "old_name": old_name, "new_name": new_name, "gallery": str(gal.gallery_path)})
    return 0


# ---------------- cluster（可选加分项：匿名 track）----------------
def cmd_cluster(args) -> int:
    d = Path(args.dir)
    if d.is_dir():
        imgs = images_in(d)
    elif d.is_file():
        imgs = [d]
    else:
        raise CliError(f"目录不存在: {d}")
    eng = engine_from(args)
    tracks: list[dict] = []
    n_faces = 0
    det_ms_total = emb_ms_total = 0.0
    skipped = []
    for p in imgs:
        try:
            img = read_image(p)
        except Exception as e:
            skipped.append({"image": str(p), "reason": f"read_error: {e}"})
            continue
        faces, det_ms, emb_ms = eng.analyze(img, take_all=bool(args.all))
        det_ms_total += det_ms
        emb_ms_total += emb_ms
        for f in faces:
            n_faces += 1
            emb = f["embedding"]
            n = float(np.linalg.norm(emb))
            if n > 0:
                emb = emb / n
            best_i, best_s = -1, -1.0
            for i, t in enumerate(tracks):
                s = cosine(emb, t["centroid"])
                if s > best_s:
                    best_s, best_i = s, i
            if best_i >= 0 and best_s >= args.cluster_t:
                t = tracks[best_i]
                t["members"].append(
                    {"image": str(p), "det_score": f["det_score"], "box": f["box"], "score_to_track": round(best_s, 4)}
                )
                cnt = len(t["members"])
                c = t["centroid"] * (cnt - 1) + emb
                nc = float(np.linalg.norm(c))
                t["centroid"] = c / nc if nc > 0 else emb
            else:
                tracks.append(
                    {
                        "centroid": emb.copy(),
                        "members": [{"image": str(p), "det_score": f["det_score"], "box": f["box"]}],
                    }
                )
    out_tracks = [
        {"track_id": f"track_{i + 1:03d}", "size": len(t["members"]), "members": t["members"]}
        for i, t in enumerate(tracks)
    ]
    emit(
        {
            "dir": str(d),
            "images": len(imgs),
            "faces": n_faces,
            "cluster_t": args.cluster_t,
            "tracks": out_tracks,
            "skipped": skipped,
            "timings_ms": {"detect": round(det_ms_total, 2), "embed": round(emb_ms_total, 2)},
        }
    )
    return 0


# ---------------- argparse ----------------
def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--data-dir", default=None, help="库目录（默认 <our-sense-private>/data/faces 或 FACE_DATA_DIR）")
    common.add_argument("--model-dir", default=None, help="模型目录（FACE_MODEL_DIR > OUR_SENSE_MODELS_DIR/vision/face > 旧布局/包根 models）")
    common.add_argument("--det-t", type=float, default=DEFAULT_DET_T, help="YuNet 检测分数阈值（默认 0.6）")

    p = argparse.ArgumentParser(prog="face_lib", description="本地人脸库（自用，数据不出本机）")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("enroll", parents=[common], help="建库/追加人脸")
    s.add_argument("--name", required=True)
    s.add_argument("--image", action="append", default=[], help="图片路径（可多次；也可是目录）")
    s.add_argument("--dir", action="append", default=[], help="目录（递归取图）")
    s.add_argument("--all", action="store_true", help="每张图取所有检测到的人脸（默认只取主脸）")
    s.set_defaults(func=cmd_enroll)

    s = sub.add_parser("match", parents=[common], help="认人：matched/uncertain/unknown/no_face")
    s.add_argument("image")
    s.add_argument("--match-t", type=float, default=MATCH_T, help=f"matched 阈值（默认 {MATCH_T}）")
    s.add_argument("--uncertain-t", type=float, default=UNCERTAIN_T, dest="uncertain_t", help=f"uncertain 阈值（默认 {UNCERTAIN_T}）")
    s.add_argument("--top-k", type=int, default=3, dest="top_k", help="候选数（默认 3）")
    s.set_defaults(func=cmd_match)

    s = sub.add_parser("list", parents=[common], help="列出人员")
    s.set_defaults(func=cmd_list)

    s = sub.add_parser("delete", parents=[common], help="删除人员及其库图")
    s.add_argument("--name", default=None)
    s.add_argument("--person-id", dest="person_id", default=None)
    s.set_defaults(func=cmd_delete)

    s = sub.add_parser("rename", parents=[common], help="改名")
    s.add_argument("--name", default=None)
    s.add_argument("--person-id", dest="person_id", default=None)
    s.add_argument("--to", required=True)
    s.set_defaults(func=cmd_rename)

    s = sub.add_parser("cluster", parents=[common], help="把目录里的脸聚成匿名 track（不写库）")
    s.add_argument("dir")
    s.add_argument("--cluster-t", type=float, default=MATCH_T, dest="cluster_t")
    s.add_argument("--all", action="store_true", help="每张图取所有人脸（默认只取主脸）")
    s.set_defaults(func=cmd_cluster)

    return p


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        rc = args.func(args)
        return int(rc) if rc is not None else 0
    except CliError as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except Exception as e:  # 统一成 JSON 错误，便于调用方解析
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False), file=sys.stderr)
        return 2
