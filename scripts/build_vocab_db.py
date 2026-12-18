#!/usr/bin/env python3
"""
上海高考英语词库清洗与 Cloudflare D1 导入脚本
功能：
1. 读取上海高考英语考纲词表 CSV
2. 按词性拆分考纲多义释义为 JSON 数组
3. 关联开源词典 ECDICT (ecdict.csv) 补全音标、词形变化、词频与星级
4. 输出：
   - shanghai_vocab.sqlite（本地 SQLite 预览/备份）
   - shanghai_vocab.json（标准 JSON）
   - seed_words.sql（可直接通过 wrangler d1 execute 导入 Cloudflare D1 的 SQL 文件）

用法示例：
  python3 scripts/build_vocab_db.py \
      --syllabus 2024上海市高考英语考纲词汇用法手册.csv \
      --ecdict ecdict.csv \
      --unit-size 50 \
      --audio-base-url https://你的R2域名/audio \
      --out-sql seed_words.sql
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sqlite3
from pathlib import Path
from typing import Any


POS_PATTERN = re.compile(
    r"(?<![A-Za-z])("
    r"vt\.|vi\.|v\.|n\.|adj\.|adv\.|prep\.|conj\.|pron\.|"
    r"aux\.|modal\s*v\.|art\.|num\.|int\.|interj\.|abbr\.|phr\.|pl\."
    r")",
    re.IGNORECASE,
)

EXCHANGE_MAP = {
    "p": "past",
    "d": "past_participle",
    "i": "present_participle",
    "3": "third_person_singular",
    "r": "comparative",
    "t": "superlative",
    "s": "plural",
    "0": "lemma",
    "1": "lemma_form",
}


def parse_meanings(raw_translation: str) -> list[dict[str, Any]]:
    text = (raw_translation or "").replace("\r", " ").replace("\n", " ").strip()
    if not text:
        return []

    matches = list(POS_PATTERN.finditer(text))
    if not matches:
        defs = [d.strip() for d in re.split(r"[;；]", text) if d.strip()]
        return [{"pos": "", "defs": defs}] if defs else []

    result: list[dict[str, Any]] = []
    leading = text[: matches[0].start()].strip(" ;；,，")
    if leading:
        defs = [d.strip() for d in re.split(r"[;；]", leading) if d.strip()]
        if defs:
            result.append({"pos": "", "defs": defs})

    for idx, match in enumerate(matches):
        pos = re.sub(r"\s+", " ", match.group(1).lower())
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        segment = text[start:end].strip(" ;；,，")
        defs = [d.strip() for d in re.split(r"[;；]", segment) if d.strip()]
        if defs:
            result.append({"pos": pos, "defs": defs})

    return result


def parse_exchange(raw_exchange: str) -> dict[str, str]:
    parsed: dict[str, str] = {}
    if not raw_exchange:
        return parsed
    for item in raw_exchange.split("/"):
        if ":" not in item:
            continue
        code, value = item.split(":", 1)
        key = EXCHANGE_MAP.get(code.strip())
        if key and value.strip():
            parsed[key] = value.strip()
    return parsed


def slugify_word(word: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", word.strip().lower()).strip("_")
    return slug or "word"


def normalize_lookup_key(word: str) -> str:
    cleaned = re.sub(r"\s*\(\d+\)\s*$|\s+\d+$", "", word.strip())
    return cleaned.lower()


def load_ecdict(ecdict_path: Path, target_keys: set[str]) -> dict[str, dict[str, Any]]:
    index: dict[str, dict[str, Any]] = {}
    with ecdict_path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            w = (row.get("word") or "").strip().lower()
            if w in target_keys and w not in index:
                index[w] = {
                    "phonetic": (row.get("phonetic") or "").strip(),
                    "definition_en": (row.get("definition") or "").strip(),
                    "ecdict_translation": (row.get("translation") or "").strip(),
                    "collins": int(row["collins"]) if (row.get("collins") or "").isdigit() else 0,
                    "oxford": int(row["oxford"]) if (row.get("oxford") or "").isdigit() else 0,
                    "bnc": int(row["bnc"]) if (row.get("bnc") or "").isdigit() else 0,
                    "frq": int(row["frq"]) if (row.get("frq") or "").isdigit() else 0,
                    "exchange": parse_exchange(row.get("exchange") or ""),
                }
    return index


def detect_syllabus_columns(fieldnames: list[str] | None) -> tuple[str, str]:
    if not fieldnames:
        raise ValueError("考纲 CSV 文件为空。")
    lower_map = {name.strip().lower(): name for name in fieldnames}
    word_col = next(
        (lower_map[k] for k in ("word", "单词", "spelling", "term", "headword") if k in lower_map),
        fieldnames[0],
    )
    trans_col = next(
        (
            lower_map[k]
            for k in ("translation", "meaning", "meanings", "释义", "中文释义", "trans")
            if k in lower_map
        ),
        fieldnames[1] if len(fieldnames) > 1 else fieldnames[0],
    )
    return word_col, trans_col


def load_syllabus(syllabus_path: Path) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    with syllabus_path.open("r", encoding="utf-8-sig", newline="") as f:
        sample = f.read(2048)
        f.seek(0)
        first_line = sample.splitlines()[0].lower() if sample.splitlines() else ""
        has_header = any(k in first_line for k in ("word", "translation", "单词", "释义", "meaning"))

        if has_header:
            reader = csv.DictReader(f)
            word_col, trans_col = detect_syllabus_columns(reader.fieldnames)
            for row in reader:
                w = (row.get(word_col) or "").strip()
                t = (row.get(trans_col) or "").strip() if trans_col != word_col else ""
                if w:
                    rows.append({"word": w, "translation": t})
        else:
            reader = csv.reader(f)
            for cols in reader:
                if not cols:
                    continue
                w = cols[0].strip()
                t = cols[1].strip() if len(cols) > 1 else ""
                if w:
                    rows.append({"word": w, "translation": t})
    return rows


def sql_quote(val: str) -> str:
    return "'" + (val or "").replace("'", "''") + "'"


def build_dataset(
    syllabus_rows: list[dict[str, str]],
    ecdict_index: dict[str, dict[str, Any]],
    unit_size: int,
    audio_base_url: str,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    base = audio_base_url.rstrip("/")

    for idx, row in enumerate(syllabus_rows, start=1):
        word = row["word"]
        lookup_key = normalize_lookup_key(word)
        extra = ecdict_index.get(lookup_key, {})

        raw_trans = row["translation"] or extra.get("ecdict_translation", "")
        meanings = parse_meanings(raw_trans)
        first_alpha = next((ch.upper() for ch in word if ch.isalpha()), "#")
        slug = slugify_word(lookup_key)

        records.append(
            {
                "seq_id": idx,
                "unit": (idx - 1) // unit_size + 1,
                "initial_letter": first_alpha,
                "word": word,
                "phonetic": extra.get("phonetic", ""),
                "raw_translation": raw_trans,
                "meanings": meanings,
                "definition_en": extra.get("definition_en", ""),
                "exchange": extra.get("exchange", {}),
                "collins": extra.get("collins", 0),
                "oxford": extra.get("oxford", 0),
                "bnc": extra.get("bnc", 0),
                "frq": extra.get("frq", 0),
                "audio_uk_url": f"{base}/uk/{slug}.mp3" if base else "",
                "audio_us_url": f"{base}/us/{slug}.mp3" if base else "",
            }
        )
    return records


def write_d1_seed_sql(sql_path: Path, records: list[dict[str, Any]]) -> None:
    """生成适合 Cloudflare D1 `wrangler d1 execute --file` 导入的纯 SQL 种子文件。"""
    lines: list[str] = []
    for r in records:
        meanings_str = json.dumps(r["meanings"], ensure_ascii=False)
        exchange_str = json.dumps(r["exchange"], ensure_ascii=False)
        lines.append(
            "INSERT OR IGNORE INTO words "
            "(seq_id, unit, initial_letter, word, phonetic, raw_translation, meanings_json, "
            "definition_en, exchange_json, collins, oxford, bnc, frq, audio_uk_url, audio_us_url) "
            f"VALUES ({r['seq_id']}, {r['unit']}, {sql_quote(r['initial_letter'])}, "
            f"{sql_quote(r['word'])}, {sql_quote(r['phonetic'])}, {sql_quote(r['raw_translation'])}, "
            f"{sql_quote(meanings_str)}, {sql_quote(r['definition_en'])}, {sql_quote(exchange_str)}, "
            f"{r['collins']}, {r['oxford']}, {r['bnc']}, {r['frq']}, "
            f"{sql_quote(r['audio_uk_url'])}, {sql_quote(r['audio_us_url'])});"
        )
    lines.append(
        "INSERT OR IGNORE INTO word_progress (word_id, status) SELECT id, 'new' FROM words;"
    )
    sql_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_sqlite(db_path: Path, schema_path: Path, records: list[dict[str, Any]]) -> None:
    if db_path.exists():
        db_path.unlink()
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(schema_path.read_text(encoding="utf-8"))
        conn.executemany(
            """
            INSERT INTO words (
                seq_id, unit, initial_letter, word, phonetic, raw_translation,
                meanings_json, definition_en, exchange_json, collins, oxford,
                bnc, frq, audio_uk_url, audio_us_url
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    r["seq_id"],
                    r["unit"],
                    r["initial_letter"],
                    r["word"],
                    r["phonetic"],
                    r["raw_translation"],
                    json.dumps(r["meanings"], ensure_ascii=False),
                    r["definition_en"],
                    json.dumps(r["exchange"], ensure_ascii=False),
                    r["collins"],
                    r["oxford"],
                    r["bnc"],
                    r["frq"],
                    r["audio_uk_url"],
                    r["audio_us_url"],
                )
                for r in records
            ],
        )
        conn.execute("INSERT INTO word_progress (word_id, status) SELECT id, 'new' FROM words")
        conn.commit()
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="构建上海高考英语背单词应用词库 (D1 SQL + SQLite + JSON)")
    parser.add_argument("--syllabus", required=True, type=Path, help="上海高考考纲词表 CSV 路径")
    parser.add_argument("--ecdict", type=Path, default=None, help="可选：ECDICT ecdict.csv 路径")
    parser.add_argument("--unit-size", type=int, default=50, help="每个单元的单词数（默认 50）")
    parser.add_argument(
        "--audio-base-url",
        default="",
        help="可选：静态音频 CDN / R2 前缀（留空则前端自动使用浏览器语音读音）",
    )
    parser.add_argument("--out-sql", type=Path, default=Path("seed_words.sql"), help="输出 D1 导入 SQL 路径")
    parser.add_argument("--out-db", type=Path, default=Path("shanghai_vocab.sqlite"), help="输出本地 SQLite 路径")
    parser.add_argument("--out-json", type=Path, default=Path("shanghai_vocab.json"), help="输出 JSON 路径")
    args = parser.parse_args()

    syllabus_rows = load_syllabus(args.syllabus)
    target_keys = {normalize_lookup_key(r["word"]) for r in syllabus_rows}
    ecdict_index = load_ecdict(args.ecdict, target_keys) if args.ecdict else {}
    records = build_dataset(syllabus_rows, ecdict_index, args.unit_size, args.audio_base_url)

    write_d1_seed_sql(args.out_sql, records)
    schema_path = Path(__file__).resolve().parent.parent / "schema.sql"
    if schema_path.exists():
        write_sqlite(args.out_db, schema_path, records)
    args.out_json.write_text(json.dumps(records, ensure_ascii=False, indent=2), encoding="utf-8")

    matched = sum(1 for r in records if r["phonetic"])
    print(f"构建完成：共处理 {len(records)} 条考纲词条（其中 {matched} 条匹配到 ECDICT 音标）。")
    print(f"Cloudflare D1 种子文件：{args.out_sql.resolve()}")


if __name__ == "__main__":
    main()
