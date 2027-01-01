#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""《拾光》自动内容清单生成工具

用法（在项目根目录或任意目录执行都可以）：
    python tools/build-content-manifest.py
    python tools/build-content-manifest.py --root examples/auto-content

只扫描四个指定目录的第一层 .json 文件：
    characters/  角色卡（Character Card V2/V1 JSON）
    events/      互动事件包（packType = "interaction-events"）
    actions/     动作包（packType = "actions"）
    stories/     剧情包（packType = "story" 可省略）

所有文件都校验通过后才原子写入 content-manifest.js；只要有一个文件失败，
就打印错误列表、返回非零退出码，并且不覆盖原有的有效清单。
"""

import argparse
import datetime
import json
import os
import re
import sys
from pathlib import Path

SCHEMA_VERSION = 1
OUTPUT_NAME = "content-manifest.js"
DIRS = [
    ("characters", "characters"),
    ("events", "interactionEvents"),
    ("actions", "actions"),
    ("stories", "stories"),
]
CHAR_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
PACK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$")
STORY_PACK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$")
PACK_VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")
RESERVED_CHAR_IDS = {"player", "narrator", "colleague", "shopkeeper"}
RESERVED_PACK_PREFIX = "builtin."


def is_obj(v):
    return isinstance(v, dict)


def non_empty_str(v):
    return isinstance(v, str) and bool(v.strip())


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


def scan(root):
    """扫描并校验四个目录第一层，返回 (manifest, scanned_count, errors, type_counts)。"""
    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "characters": [],
        "interactionEvents": [],
        "actions": [],
        "stories": [],
    }
    errors = []
    scanned = 0
    type_counts = {}
    seen_char_ids = {}
    seen_pack_ids = {"interactionEvents": {}, "actions": {}, "stories": {}}

    for dirname, manifest_key in DIRS:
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


def main(argv=None):
    parser = argparse.ArgumentParser(description="生成《拾光》自动内容清单 content-manifest.js")
    parser.add_argument("--root", dest="root", default=None, help="项目根目录（默认：tools 的上一级目录）")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parent.parent
    manifest, scanned, errors, type_counts = scan(root)

    print("扫描根目录：%s" % root)
    print("扫描目录：characters/ events/ actions/ stories/（仅第一层 .json）")
    print("扫描文件：%d 个" % scanned)
    if errors:
        print("错误文件：%d 个" % len(errors))
        for rel, reason in errors:
            print("  - %s：%s" % (rel, reason))
        output = root / OUTPUT_NAME
        if output.exists():
            print("未生成 %s（生成失败，保留原有清单）" % OUTPUT_NAME)
        else:
            print("未生成 %s（生成失败）" % OUTPUT_NAME)
        return 1

    output = root / OUTPUT_NAME
    tmp = root / (OUTPUT_NAME + ".tmp")
    content = (
        "/* 自动生成，请勿手动编辑。运行 python tools/build-content-manifest.py 更新。 */\n"
        "window.SHIGUANG_CONTENT_MANIFEST = "
        + json.dumps(manifest, ensure_ascii=False, indent=2)
        + ";\n"
    )
    try:
        tmp.write_text(content, encoding="utf-8", newline="\n")
        os.replace(str(tmp), str(output))
    except OSError as exc:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        print("写入 %s 失败：%s" % (OUTPUT_NAME, exc))
        print("未覆盖原有有效清单")
        return 1

    print("成功文件：%d 个" % scanned)
    print("  characters/：%d 张角色卡" % type_counts["characters"])
    print("  events/：%d 个互动事件包" % type_counts["interactionEvents"])
    print("  actions/：%d 个动作包" % type_counts["actions"])
    print("  stories/：%d 个剧情包" % type_counts["stories"])
    print("已生成 %s" % output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
