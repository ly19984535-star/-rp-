#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""《拾光》自动内容清单生成工具

用法（在项目根目录或任意目录执行都可以）：
    python tools/build-content-manifest.py
    python tools/build-content-manifest.py --root examples/auto-content
    python tools/build-content-manifest.py --base-only

默认扫描项目根目录（或 --root 指定目录）下五个指定目录的第一层 .json 文件：
    characters/  角色卡（Character Card V2/V1 JSON）
    places/      本地自定义地点（schemaVersion = 1）
    events/      互动事件包（packType = "interaction-events"）
    actions/     动作包（packType = "actions"）
    stories/     剧情包（packType = "story" 可省略）

默认生成本地完整清单 content-manifest.local.js（通常被 .gitignore 忽略）；
--base-only 只生成云端跟踪的空基础清单 content-manifest.js（不扫描本地内容）。

所有文件都校验通过后才原子写入本地清单；只要有一个文件失败，
就打印扫描数量、错误文件列表与原因、返回非零退出码，并且不覆盖原有的有效清单。
"""

import argparse
import datetime
import json
import os
import re
import sys
from pathlib import Path

SCHEMA_VERSION = 1
LOCAL_OUTPUT_NAME = "content-manifest.local.js"
BASE_OUTPUT_NAME = "content-manifest.js"
DIRS = [
    ("characters", "characters", "角色卡"),
    ("places", "places", "地点"),
    ("events", "interactionEvents", "互动事件包"),
    ("actions", "actions", "动作包"),
    ("stories", "stories", "剧情包"),
]
CHAR_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PLACE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PACK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$")
STORY_PACK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$")
PACK_VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")
RESERVED_CHAR_IDS = {"player", "narrator", "colleague", "shopkeeper"}
RESERVED_PACK_PREFIX = "builtin."


def is_obj(v):
    return isinstance(v, dict)


def non_empty_str(v):
    return isinstance(v, str) and bool(v.strip())


def is_finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def validate_character(card, path, errors):
    if not is_obj(card):
        errors.append((path, "角色卡必须是 JSON 对象"))
        return None, ""
    data = card.get("data")
    name = data.get("name") if is_obj(data) else card.get("name")
    if not non_empty_str(name):
        errors.append((path, "角色卡缺少名字（data.name 或 name）"))
        return None, ""
    raw_id = card.get("id")
    if raw_id is not None and raw_id != "":
        if not isinstance(raw_id, str):
            errors.append((path, "顶层 id 必须是字符串"))
            return None, ""
        cid = raw_id.strip()
    else:
        cid = path.stem
    if not CHAR_ID_RE.match(cid):
        errors.append((path, "角色 id 不合法（需为 1~64 位字母/数字/下划线/短横线）：%s" % cid))
        return None, ""
    if cid in RESERVED_CHAR_IDS:
        errors.append((path, "角色 id「%s」与内置/保留角色冲突" % cid))
        return None, ""
    return card, cid


def validate_place(place, path, errors):
    if not is_obj(place):
        errors.append((path, "地点必须是 JSON 对象"))
        return None, ""
    if place.get("schemaVersion") != 1:
        errors.append((path, "schemaVersion 必须是 1"))
    raw_id = place.get("id")
    if not isinstance(raw_id, str) or not raw_id.strip():
        errors.append((path, "地点缺少 id"))
        return place, ""
    pid = raw_id.strip()
    if not PLACE_ID_RE.match(pid):
        errors.append((path, "地点 id 不合法（需为 1~64 位字母/数字/下划线/短横线）：%s" % pid))
    if not non_empty_str(place.get("name")):
        errors.append((path, "地点缺少 name"))
    for field in ("description", "category", "ambient"):
        if field in place and place[field] is not None and not isinstance(place[field], str):
            errors.append((path, "%s 必须是字符串" % field))
    if "map" in place and place["map"] is not None:
        mp = place["map"]
        if not is_obj(mp):
            errors.append((path, "map 必须是对象"))
        else:
            if "region" in mp and mp["region"] is not None and not isinstance(mp["region"], str):
                errors.append((path, "map.region 必须是字符串"))
            for axis in ("x", "y"):
                if axis in mp and mp[axis] is not None:
                    val = mp[axis]
                    if not is_finite_number(val):
                        errors.append((path, "map.%s 必须是数字" % axis))
                    elif val < 0 or val > 1:
                        errors.append((path, "map.%s 必须在 0~1 之间" % axis))
    if "tags" in place and place["tags"] is not None:
        if not isinstance(place["tags"], list) or any(not isinstance(t, str) for t in place["tags"]):
            errors.append((path, "tags 必须是字符串数组"))
    if "extensions" in place and place["extensions"] is not None and not is_obj(place["extensions"]):
        errors.append((path, "extensions 必须是对象"))
    return place, pid


def validate_pack(pack, path, expected_type, errors):
    if not is_obj(pack):
        errors.append((path, "内容包必须是一个 JSON 对象"))
        return None, ""
    if pack.get("schemaVersion") != 1:
        errors.append((path, "schemaVersion 必须是 1"))
    if expected_type == "story":
        if pack.get("packType") not in (None, "story"):
            errors.append((path, "packType 只能是 story（可省略）"))
        nodes = pack.get("nodes")
        if not isinstance(nodes, list) or not nodes:
            errors.append((path, "nodes 必须是非空数组"))
        if not non_empty_str(pack.get("entryNodeId")):
            errors.append((path, "缺少 entryNodeId"))
    else:
        if pack.get("packType") != expected_type:
            errors.append((path, "packType 必须是 %s（当前为 %r）" % (expected_type, pack.get("packType"))))
        list_key = "events" if expected_type == "interaction-events" else "actions"
        entries = pack.get(list_key)
        if not isinstance(entries, list) or not entries:
            errors.append((path, "%s 必须是非空数组" % list_key))
        else:
            seen = set()
            for i, entry in enumerate(entries):
                if not is_obj(entry):
                    errors.append((path, "%s[%d] 必须是对象" % (list_key, i)))
                    continue
                eid = entry.get("id")
                if not non_empty_str(eid):
                    errors.append((path, "%s[%d] 缺少 id" % (list_key, i)))
                elif eid in seen:
                    errors.append((path, "%s 内条目 id 重复：%s" % (list_key, eid)))
                else:
                    seen.add(eid)
    pid = pack.get("packId")
    if not non_empty_str(pid):
        errors.append((path, "缺少 packId"))
        return None, ""
    pid = pid.strip()
    id_re = STORY_PACK_ID_RE if expected_type == "story" else PACK_ID_RE
    if not id_re.match(pid):
        limit = "3~80" if expected_type == "story" else "3~64"
        errors.append((path, "packId 不合法（%s 位字母/数字/下划线/点/短横线，且以字母数字开头）：%s" % (limit, pid)))
    if pid.startswith(RESERVED_PACK_PREFIX):
        errors.append((path, "packId 不能以 builtin. 开头（系统保留）"))
    if not non_empty_str(pack.get("packName")):
        errors.append((path, "缺少 packName"))
    pv = pack.get("packVersion")
    if not non_empty_str(pv):
        errors.append((path, "缺少 packVersion"))
    elif not PACK_VERSION_RE.match(pv.strip()):
        errors.append((path, "packVersion 格式不合法：%s" % pv))
    return pack, pid


def manifest_skeleton(generated_at):
    return {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": generated_at,
        "characters": [],
        "places": [],
        "interactionEvents": [],
        "actions": [],
        "stories": [],
    }


def scan(root):
    """扫描并校验五个目录第一层，返回 (manifest, scanned_count, errors, type_counts)。"""
    manifest = manifest_skeleton(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    errors = []
    scanned = 0
    type_counts = {}
    seen_char_ids = {}
    seen_place_ids = {}
    seen_pack_ids = {"interactionEvents": {}, "actions": {}, "stories": {}}

    for dirname, manifest_key, _label in DIRS:
        directory = root / dirname
        files = []
        if directory.is_dir():
            files = sorted(
                [p for p in directory.iterdir() if p.is_file() and p.suffix.lower() == ".json"],
                key=lambda p: p.name.lower(),
            )
        type_counts[manifest_key] = 0
        for file_path in files:
            scanned += 1
            rel = "%s/%s" % (dirname, file_path.name)
            try:
                raw_text = file_path.read_text(encoding="utf-8-sig")
            except OSError as exc:
                errors.append((rel, "读取文件失败：%s" % exc))
                continue
            except UnicodeDecodeError as exc:
                errors.append((rel, "不是有效的 UTF-8 文本：%s" % exc))
                continue
            try:
                data = json.loads(raw_text)
            except json.JSONDecodeError as exc:
                errors.append((rel, "JSON 解析失败（第 %d 行第 %d 列）：%s" % (exc.lineno, exc.colno, exc.msg)))
                continue

            if manifest_key == "characters":
                card, cid = validate_character(data, file_path, errors)
                if card is None:
                    continue
                if cid in seen_char_ids:
                    errors.append((rel, "角色 id「%s」与 %s 重复" % (cid, seen_char_ids[cid])))
                    continue
                seen_char_ids[cid] = rel
                manifest["characters"].append({"file": rel, "id": cid, "card": card})
                type_counts[manifest_key] += 1
            elif manifest_key == "places":
                place, pid = validate_place(data, file_path, errors)
                if not pid:
                    continue
                if pid in seen_place_ids:
                    errors.append((rel, "地点 id「%s」与 %s 重复" % (pid, seen_place_ids[pid])))
                    continue
                seen_place_ids[pid] = rel
                manifest["places"].append({"file": rel, "id": pid, "place": place})
                type_counts[manifest_key] += 1
            else:
                expected = {"interactionEvents": "interaction-events", "actions": "actions", "stories": "story"}[manifest_key]
                pack, pid = validate_pack(data, file_path, expected, errors)
                if pack is None:
                    continue
                if pid in seen_pack_ids[manifest_key]:
                    errors.append((rel, "packId「%s」与 %s 重复" % (pid, seen_pack_ids[manifest_key][pid])))
                    continue
                seen_pack_ids[manifest_key][pid] = rel
                manifest[manifest_key].append({"file": rel, "pack": pack})
                type_counts[manifest_key] += 1

    return manifest, scanned, errors, type_counts


def write_atomic(root, output_name, content, failure_hint):
    output = root / output_name
    tmp = root / (output_name + ".tmp")
    try:
        tmp.write_text(content, encoding="utf-8", newline="\n")
        os.replace(str(tmp), str(output))
        return True
    except OSError as exc:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        print("写入 %s 失败：%s" % (output_name, exc))
        print(failure_hint)
        return False


def write_local_manifest(root):
    manifest, scanned, errors, type_counts = scan(root)
    ok_count = sum(type_counts.values())
    print("扫描根目录：%s" % root)
    print("扫描目录：characters/ places/ events/ actions/ stories/（仅第一层 .json）")
    print("扫描文件：%d 个" % scanned)
    for _dirname, key, label in DIRS:
        print("  %s：%d 个" % (label, type_counts.get(key, 0)))
    print("成功解析：%d 个" % ok_count)
    if errors:
        print("错误文件：%d 个" % len(errors))
        for rel, reason in errors:
            print("  - %s：%s" % (rel, reason))
        output = root / LOCAL_OUTPUT_NAME
        if output.exists():
            print("未生成 %s（生成失败，保留原有本地清单）" % LOCAL_OUTPUT_NAME)
        else:
            print("未生成 %s（生成失败）" % LOCAL_OUTPUT_NAME)
        return 1

    content = (
        "/* 自动生成，请勿手动编辑。运行 python tools/build-content-manifest.py 更新。 */\n"
        "window.SHIGUANG_CONTENT_MANIFEST_LOCAL = "
        + json.dumps(manifest, ensure_ascii=False, indent=2)
        + ";\n"
    )
    if not write_atomic(root, LOCAL_OUTPUT_NAME, content, "未覆盖原有有效本地清单"):
        return 1
    print("已生成本地清单：%s（成功 %d 个，错误 0 个）" % (LOCAL_OUTPUT_NAME, ok_count))
    return 0


def write_base_manifest(root):
    manifest = manifest_skeleton(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    content = (
        "/* 云端基础空清单（Git 跟踪，勿手改）。本地完整清单由 python tools/build-content-manifest.py 生成到 content-manifest.local.js（本地忽略）。 */\n"
        "window.SHIGUANG_CONTENT_MANIFEST = "
        + json.dumps(manifest, ensure_ascii=False, indent=2)
        + ";\n"
    )
    if not write_atomic(root, BASE_OUTPUT_NAME, content, "未覆盖原有基础清单"):
        return 1
    print("已生成基础空清单：%s（characters/places/interactionEvents/actions/stories 均为空）" % BASE_OUTPUT_NAME)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="生成《拾光》本地完整内容清单 content-manifest.local.js")
    parser.add_argument("--root", dest="root", default=None, help="项目根目录（默认：tools 的上一级目录）")
    parser.add_argument("--base-only", action="store_true", help="只生成云端基础空清单 content-manifest.js，不扫描本地内容")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parent.parent
    if args.base_only:
        return write_base_manifest(root)
    return write_local_manifest(root)


if __name__ == "__main__":
    sys.exit(main())
