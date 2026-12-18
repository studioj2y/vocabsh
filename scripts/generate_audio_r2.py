#!/usr/bin/env python3
"""
批量生成 2026 上海高考词表英/美 MP3 音频（基于微软 edge-tts，免费高质量神经语音），
用于上传至 Cloudflare R2 对象存储。

使用方式：
  pip install edge-tts
  python3 scripts/generate_audio_r2.py \
    --vocab shanghai_vocab_2026_clean.json \
    --out-dir ./audio_out \
    --concurrency 8

生成目录结构（可直接用 rclone 或 wrangler 上传到 R2 存储桶的 audio/ 目录下）：
  audio_out/uk/<slug>.mp3
  audio_out/us/<slug>.mp3
"""
import argparse
import asyncio
import json
import re
from pathlib import Path

try:
    import edge_tts
except ImportError:
    raise SystemExit("请先安装 edge-tts：pip install edge-tts")

VOICES = {
    "uk": "en-GB-LibbyNeural",
    "us": "en-US-JennyNeural",
}


def word_to_slug(word: str) -> str:
    """与前端 JS 保持 100% 一致的音频文件名映射规则。"""
    s = word.strip().lower()
    s = re.sub(r"[^a-z0-9]+", "_", s)
    return s.strip("_") or "word"


async def synth_one(sem: asyncio.Semaphore, word: str, accent: str, out_file: Path, retries: int = 3):
    if out_file.exists() and out_file.stat().st_size > 200:
        return "skipped"
    voice = VOICES[accent]
    async with sem:
        for attempt in range(1, retries + 1):
            try:
                comm = edge_tts.Communicate(word, voice=voice, rate="-5%")
                await comm.save(str(out_file))
                return "ok"
            except Exception as e:
                if attempt == retries:
                    return f"err:{word}:{accent}:{e}"
                await asyncio.sleep(1.0 * attempt)


async def run(vocab_path: Path, out_dir: Path, concurrency: int, accents: list[str]):
    with open(vocab_path, encoding="utf-8") as f:
        doc = json.load(f)
    entries = doc["entries"] if isinstance(doc, dict) else doc

    # 按唯一 slug 去重（同形异义词共用一份发音文件）
    unique_words: dict[str, str] = {}
    for e in entries:
        w = (e.get("word") or "").strip()
        if not w:
            continue
        slug = word_to_slug(w)
        if slug not in unique_words:
            unique_words[slug] = w

    print(f"词表总条数: {len(entries)}，唯一发音词数: {len(unique_words)}，口音: {accents}")
    sem = asyncio.Semaphore(concurrency)
    tasks = []
    for accent in accents:
        (out_dir / accent).mkdir(parents=True, exist_ok=True)
        for slug, w in unique_words.items():
            tasks.append(synth_one(sem, w, accent, out_dir / accent / f"{slug}.mp3"))

    done = 0
    ok = 0
    skipped = 0
    errors = []
    total = len(tasks)
    for coro in asyncio.as_completed(tasks):
        res = await coro
        done += 1
        if res == "ok":
            ok += 1
        elif res == "skipped":
            skipped += 1
        else:
            errors.append(res)
        if done % 200 == 0 or done == total:
            print(f"进度: {done}/{total} (新生成 {ok}, 已跳过 {skipped}, 失败 {len(errors)})")

    if errors:
        err_log = out_dir / "failed_audio.txt"
        err_log.write_text("\n".join(errors), encoding="utf-8")
        print(f"有 {len(errors)} 条生成失败，已写入 {err_log}，可直接重跑脚本断点续传。")
    else:
        print("全部 MP3 生成完成！可使用 rclone 将 audio_out/ 同步至 Cloudflare R2 的 audio/ 目录。")


def main():
    parser = argparse.ArgumentParser(description="为上海高考词表批量生成 R2 MP3 音频")
    parser.add_argument("--vocab", required=True, type=Path, help="shanghai_vocab_2026_clean.json 路径")
    parser.add_argument("--out-dir", default=Path("./audio_out"), type=Path, help="输出目录")
    parser.add_argument("--concurrency", default=8, type=int, help="并发数（建议 6-10）")
    parser.add_argument("--accents", default="uk,us", help="要生成的口音，如 uk,us 或仅 uk")
    args = parser.parse_args()
    accents = [a.strip() for a in args.accents.split(",") if a.strip() in VOICES]
    asyncio.run(run(args.vocab, args.out_dir, args.concurrency, accents))


if __name__ == "__main__":
    main()
