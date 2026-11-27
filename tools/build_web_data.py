import argparse
import json
import pathlib
import subprocess

BASE = pathlib.Path(__file__).resolve().parent.parent


def cut_mp3(src, dst, start, dur, bitrate):
    dst.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-ss", f"{start:.3f}", "-i", str(src), "-t", f"{dur:.3f}",
         "-vn", "-ac", "1", "-ar", "48000", "-c:a", "libmp3lame", "-b:a", bitrate,
         str(dst)],
        check=True,
    )


def main():
    p = argparse.ArgumentParser(description="sentences.json → 웹용 데이터 + 문장별 MP3")
    p.add_argument("--src", default=str(BASE / "sentences.json"))
    p.add_argument("--audio", default=str(BASE / "audio_48k_mono.mp3"))
    p.add_argument("--out", default=str(BASE / "web"))
    p.add_argument("--bitrate", default="64k")
    p.add_argument("--part", default="", help="특정 파트만 처리 (예: 1-100)")
    p.add_argument("--limit", type=int, default=0, help="파트당 앞 N문장만 (테스트용)")
    a = p.parse_args()

    src = json.loads(pathlib.Path(a.src).read_text(encoding="utf-8"))
    out = pathlib.Path(a.out)
    parts_dir = out / "data" / "parts"
    parts_dir.mkdir(parents=True, exist_ok=True)
    made = skipped = 0

    for part in src["parts"]:
        pid = part["part_id"]
        if a.part and pid != a.part:
            continue
        items = part["items"][: a.limit] if a.limit else part["items"]
        out_items = []
        for it in items:
            rel = f"audio/{pid}/{it['id']:04d}.mp3"
            dst = out / rel
            if dst.exists():
                skipped += 1
            else:
                cut_mp3(a.audio, dst, it["start_sec"], it["duration_sec"], a.bitrate)
                made += 1
                if made % 100 == 0:
                    print(f"  MP3 {made}개 생성 (파트 {pid})", flush=True)
            out_items.append({
                "id": it["id"],
                "part": pid,
                "number": it["number"],
                "en": it["english"],
                "ko": it["korean"],
                "audio": rel,
                "duration": it["duration_sec"],
            })
        (parts_dir / f"{pid}.json").write_text(
            json.dumps({"part_id": pid, "items": out_items}, ensure_ascii=False), encoding="utf-8"
        )
        print(f"[{pid}] {len(out_items)}문장 완료", flush=True)

    index_parts = [
        {"part_id": part["part_id"], "count": part["count"], "file": f"data/parts/{part['part_id']}.json"}
        for part in src["parts"]
        if (parts_dir / f"{part['part_id']}.json").exists()
    ]
    (out / "data" / "index.json").write_text(
        json.dumps({"meta": src["meta"], "parts": index_parts}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    total_size = sum(f.stat().st_size for f in (out / "audio").rglob("*.mp3")) if (out / "audio").exists() else 0
    print(f"\n완료: 새로 만든 MP3 {made}개, 기존 유지 {skipped}개")
    print(f"파트 {len(index_parts)}개 / 오디오 총 용량 {total_size / 1024 / 1024:.1f}MB")
    print(f"출력: {out.resolve()}")


if __name__ == "__main__":
    main()
