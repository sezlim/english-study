#!/usr/bin/env python3
"""
일일영어회화 12시간 영상(video.mp4) 자동 문장 분할 + OCR + JSON 분류기

기능:
  1. ffmpeg로 1초 간격 프레임 스캔 (멀티프로세싱) -> 텍스트 변화 기반 문장 구간(start_sec ~ end_sec) 감지
  2. 각 문장의 중앙 프레임 1장씩만 추출 -> 좌상단(구간), 중상단(번호), 중앙(한글/영어) 영역 분리 OCR
  3. 구간별(parts) 및 순번별 검증/보정 후 웹 앱용 sentences.json 생성
  4. 중간 캐시(_cache/) 자동 저장 -> 중단 후 재실행 시 이어서 처리 가능

사용법:
  python extract_sentences.py                  # 전체 12시간 처리 -> sentences.json
  python extract_sentences.py --test 300       # 초반 5분(300초)만 테스트 -> sentences_test.json
  python extract_sentences.py --workers 4      # 병렬 워커 수 지정 (기본: 4)
  python extract_sentences.py --reset          # 캐시 무시하고 처음부터 다시 실행
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np


# ──────────────────────────────────────────────
# 공통 유틸
# ──────────────────────────────────────────────
KERNEL_STROKE = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
KERNEL_KEEP = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17))


def sec_to_hms(sec: int) -> str:
    sec = max(0, int(sec))
    h = sec // 3600
    m = (sec % 3600) // 60
    s = sec % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


def probe_duration(video_path: str) -> float:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        video_path,
    ]
    out = subprocess.check_output(cmd, text=True).strip()
    return float(out)


def make_text_masks(im: np.ndarray):
    """검은 테두리(stroke)가 있는 밝은 텍스트만 분리 (배경 눈/구름/커피잔 노이즈 제거)"""
    hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV)
    h_ch, s_ch, v_ch = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    dark = (v_ch < 45).astype(np.uint8)
    near_dark = cv2.dilate(dark, KERNEL_STROKE)

    # 흰색/하늘색 테두리 텍스트 (좌상단 범위, 중상단 번호, 한국어)
    white_mask = ((v_ch > 190) & (s_ch < 95) & (near_dark > 0)).astype(np.uint8) * 255
    # 연두색/노란색 테두리 텍스트 (영어)
    color_mask = (
        (v_ch > 160) & (s_ch > 85) & (h_ch >= 12) & (h_ch <= 85) & (near_dark > 0)
    ).astype(np.uint8) * 255
    return white_mask, color_mask


def frame_signature(im: np.ndarray):
    """1초 프레임에서 텍스트 유무와 저해상도 텍스트 마스크 시그니처 반환"""
    wm, cm = make_text_masks(im)
    ko_px = int((wm[70:155, 10:630] > 0).sum())
    en_px = int((cm[150:325, 10:630] > 0).sum())
    if ko_px < 50 or en_px < 60:
        return False, None

    comb = np.zeros((325, 640), dtype=np.uint8)
    comb[12:155, 10:630] = wm[12:155, 10:630]
    comb[150:325, 10:630] = np.maximum(comb[150:325, 10:630], cm[150:325, 10:630])
    small = cv2.resize(comb[12:325, 10:630], (155, 78), interpolation=cv2.INTER_AREA) > 0
    return True, small


# ──────────────────────────────────────────────
# Step 1: 1fps 스캔 및 문장 구간 감지
# ──────────────────────────────────────────────
def _scan_chunk_worker(args):
    chunk_id, video_path, frames_dir, start_s, end_s, keep_start, keep_end = args
    dur = end_s - start_s
    t0 = time.time()

    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", str(start_s),
        "-t", str(dur),
        "-i", video_path,
        "-vf", "fps=1",
        "-f", "rawvideo",
        "-pix_fmt", "bgr24",
        "-",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, bufsize=640 * 360 * 3 * 4)
    frame_bytes = 640 * 360 * 3

    segs = []
    cur_start = None
    cur_ref = None
    cur_frames = []

    def flush(end_t: int):
        nonlocal cur_start, cur_ref, cur_frames
        if cur_start is None:
            return
        seg_dur = end_t - cur_start
        if seg_dur >= 3 and keep_start <= cur_start < keep_end:
            # 페이드인 완료된 안정적인 중앙 프레임 선택
            mid_idx = min(len(cur_frames) - 1, max(0, len(cur_frames) // 2))
            mid_sec, mid_im = cur_frames[mid_idx]
            fname = f"t_{cur_start:05d}_{end_t:05d}.jpg"
            fpath = os.path.join(frames_dir, fname)
            ok, buf = cv2.imencode(".jpg", mid_im, [int(cv2.IMWRITE_JPEG_QUALITY), 95])
            if ok:
                with open(fpath, "wb") as img_f:
                    img_f.write(buf.tobytes())
            segs.append({
                "start_sec": cur_start,
                "end_sec": end_t,
                "duration_sec": seg_dur,
                "mid_sec": mid_sec,
                "frame_file": fname,
            })
        cur_start = None
        cur_ref = None
        cur_frames = []

    count = 0
    for i in range(dur):
        raw = proc.stdout.read(frame_bytes)
        if len(raw) < frame_bytes:
            break
        t = start_s + i
        im = np.frombuffer(raw, dtype=np.uint8).reshape((360, 640, 3))
        has_txt, sig = frame_signature(im)

        if not has_txt:
            flush(t)
        elif cur_start is None:
            cur_start = t
            cur_ref = sig
            cur_frames = [(t, im.copy())]
        else:
            inter = np.logical_and(sig, cur_ref).sum()
            union = np.logical_or(sig, cur_ref).sum()
            iou_dist = 1.0 - (inter / max(union, 1))
            if iou_dist > 0.35:
                flush(t)
                cur_start = t
                cur_ref = sig
                cur_frames = [(t, im.copy())]
            else:
                if len(cur_frames) < 40:
                    cur_frames.append((t, im.copy()))
                if len(cur_frames) == 2:
                    cur_ref = sig  # 1초 페이드인 안정화

        count += 1
        if count % 2500 == 0:
            print(f"  [스캔 워커 {chunk_id}] {count}/{dur}초 완료 ({time.time() - t0:.1f}s) | 누적 {len(segs)}개", flush=True)

    flush(start_s + count)
    proc.wait()
    print(f"  [스캔 워커 {chunk_id}] 종료: {count}초 처리 ({time.time() - t0:.1f}s) -> {len(segs)}개 문장", flush=True)
    return segs


def run_step1_scan(video_path: str, cache_dir: Path, total_sec: int, workers: int) -> list:
    seg_json = cache_dir / "segments.json"
    frames_dir = cache_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    if seg_json.exists():
        segs = json.loads(seg_json.read_text(encoding="utf-8"))
        print(f"[Step 1] 캐시 사용: {seg_json} ({len(segs)}개 구간)")
        return segs

    print(f"[Step 1] 1fps 문장 구간 스캔 시작 (총 {total_sec}초, 워커 {workers}개)...", flush=True)
    t0 = time.time()

    num_chunks = max(1, min(workers, max(1, total_sec // 120)))
    step = total_sec // num_chunks
    seams = [i * step for i in range(num_chunks)] + [total_sec]

    tasks = []
    for k in range(num_chunks):
        ks, ke = seams[k], seams[k + 1]
        s = max(0, ks - 40)
        e = min(total_sec, ke + 40)
        tasks.append((k, video_path, str(frames_dir), s, e, ks, ke))

    all_segs = []
    if num_chunks == 1:
        all_segs.extend(_scan_chunk_worker(tasks[0]))
    else:
        with ProcessPoolExecutor(max_workers=num_chunks) as ex:
            for res in ex.map(_scan_chunk_worker, tasks):
                all_segs.extend(res)

    all_segs.sort(key=lambda x: x["start_sec"])
    for idx, seg in enumerate(all_segs, 1):
        seg["seg_idx"] = idx

    seg_json.write_text(json.dumps(all_segs, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[Step 1] 완료 ({time.time() - t0:.1f}s): 총 {len(all_segs)}개 문장 구간 추출\n", flush=True)
    return all_segs


# ──────────────────────────────────────────────
# Step 2: ROI 분할 + RapidOCR (한글/영어 PP-OCRv5)
# ──────────────────────────────────────────────
_WORKER_REC_KO = None
_WORKER_REC_EN = None


def _init_ocr_worker():
    global _WORKER_REC_KO, _WORKER_REC_EN
    os.environ["OMP_NUM_THREADS"] = "1"
    from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

    _WORKER_REC_KO = RapidOCR(params={
        "Global.use_det": False,
        "Global.use_cls": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.lang_type": LangRec.KOREAN,
        "Rec.model_type": ModelType.MOBILE,
    })
    _WORKER_REC_EN = RapidOCR(params={
        "Global.use_det": False,
        "Global.use_cls": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.lang_type": LangRec.EN,
        "Rec.model_type": ModelType.MOBILE,
    })


def _split_lines_tight(im, mask, min_h=8, min_row_px=2, pad_x=10, pad_y=5, clean_bg=False):
    h, w = mask.shape
    row_sum = (mask > 0).sum(axis=1)
    in_band, bands, start = False, [], 0
    for y in range(h):
        if row_sum[y] >= min_row_px and not in_band:
            in_band, start = True, y
        elif row_sum[y] < min_row_px and in_band:
            in_band = False
            if y - start >= min_h:
                bands.append((start, y))
    if in_band and h - start >= min_h:
        bands.append((start, h))

    crops = []
    for y1, y2 in bands:
        sub = mask[y1:y2, :]
        col_sum = (sub > 0).sum(axis=0)
        xs = np.where(col_sum >= 1)[0]
        if len(xs) == 0:
            continue
        x1 = max(0, int(xs[0]) - pad_x)
        x2 = min(w, int(xs[-1]) + 1 + pad_x)
        yy1 = max(0, y1 - pad_y)
        yy2 = min(h, y2 + pad_y)
        crop = im[yy1:yy2, x1:x2].copy()
        if clean_bg:
            keep = cv2.dilate((mask[yy1:yy2, x1:x2] > 0).astype(np.uint8), KERNEL_KEEP)
            crop[keep == 0] = (30, 30, 30)
        crops.append(crop)
    return crops


def _run_rec_list(engine, crops):
    txts, scores = [], []
    for c in crops:
        r = engine(c)
        if r and r.txts:
            txts.append(r.txts[0])
            scores.append(float(r.scores[0]))
    return " ".join(txts).strip(), (min(scores) if scores else 0.0)


def _ocr_batch_worker(batch):
    frames_dir, seg_list = batch
    results = []
    for seg in seg_list:
        fpath = os.path.join(frames_dir, seg["frame_file"])
        im = None
        if os.path.exists(fpath):
            raw_img = np.fromfile(fpath, dtype=np.uint8)
            im = cv2.imdecode(raw_img, cv2.IMREAD_COLOR)
        if im is None:
            results.append({**seg, "raw_part": "", "raw_num": "", "korean": "", "english": "", "scores": {}})
            continue

        wm, cm = make_text_masks(im)
        cp = _split_lines_tight(im[0:46, 0:185], wm[0:46, 0:185], min_h=8, min_row_px=2, pad_x=10, pad_y=4, clean_bg=True)
        cn = _split_lines_tight(im[12:72, 240:400], wm[12:72, 240:400], min_h=8, min_row_px=2, pad_x=22, pad_y=6, clean_bg=True)
        ck = _split_lines_tight(im[70:155, 8:632], wm[70:155, 8:632], min_h=10, min_row_px=4, pad_x=10, pad_y=5, clean_bg=False)
        ce = _split_lines_tight(im[150:325, 8:632], cm[150:325, 8:632], min_h=12, min_row_px=4, pad_x=10, pad_y=5, clean_bg=True)

        tp, sp = _run_rec_list(_WORKER_REC_EN, cp)
        tn, sn = _run_rec_list(_WORKER_REC_EN, cn)
        tk, sk = _run_rec_list(_WORKER_REC_KO, ck)
        te, se = _run_rec_list(_WORKER_REC_EN, ce)

        # 숫자 인식이 비었으면 clean_bg=False로 한 번 더 시도 (단일 숫자 보강)
        if not re.search(r"\d", tn):
            cn2 = _split_lines_tight(im[12:72, 240:400], wm[12:72, 240:400], min_h=6, min_row_px=1, pad_x=26, pad_y=8, clean_bg=False)
            tn2, sn2 = _run_rec_list(_WORKER_REC_EN, cn2)
            if re.search(r"\d", tn2):
                tn, sn = tn2, sn2

        results.append({
            **seg,
            "raw_part": tp,
            "raw_num": tn,
            "korean": tk,
            "english": te,
            "scores": {
                "part": round(sp, 4),
                "num": round(sn, 4),
                "korean": round(sk, 4),
                "english": round(se, 4),
            },
        })
    return results


def run_step2_ocr(segs: list, cache_dir: Path, workers: int) -> list:
    raw_jsonl = cache_dir / "ocr_raw.jsonl"
    frames_dir = str(cache_dir / "frames")

    done_map = {}
    if raw_jsonl.exists():
        for line in raw_jsonl.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            done_map[row["seg_idx"]] = row
        print(f"[Step 2] 기존 OCR 캐시 로드: {len(done_map)}/{len(segs)}개 완료됨")

    todo = [s for s in segs if s["seg_idx"] not in done_map]
    if not todo:
        print("[Step 2] 모든 프레임 OCR이 이미 완료되어 있습니다.\n")
        return [done_map[s["seg_idx"]] for s in segs]

    # 모델이 아직 없다면 메인 프로세스에서 먼저 다운로드(동시 다운로드 충돌 방지)
    from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR
    _ = RapidOCR(params={
        "Global.use_det": False, "Global.use_cls": False,
        "Rec.ocr_version": OCRVersion.PPOCRV5, "Rec.lang_type": LangRec.KOREAN, "Rec.model_type": ModelType.MOBILE,
    })
    _ = RapidOCR(params={
        "Global.use_det": False, "Global.use_cls": False,
        "Rec.ocr_version": OCRVersion.PPOCRV5, "Rec.lang_type": LangRec.EN, "Rec.model_type": ModelType.MOBILE,
    })

    print(f"[Step 2] OCR 시작: 남은 {len(todo)}개 프레임 (워커 {workers}개)...", flush=True)
    t0 = time.time()
    batch_size = 20
    batches = [(frames_dir, todo[i:i + batch_size]) for i in range(0, len(todo), batch_size)]

    completed = len(done_map)
    total = len(segs)

    with open(raw_jsonl, "a", encoding="utf-8") as fout:
        with ProcessPoolExecutor(max_workers=workers, initializer=_init_ocr_worker) as ex:
            futs = [ex.submit(_ocr_batch_worker, b) for b in batches]
            for fut in as_completed(futs):
                batch_res = fut.result()
                for r in batch_res:
                    done_map[r["seg_idx"]] = r
                    fout.write(json.dumps(r, ensure_ascii=False) + "\n")
                fout.flush()
                completed += len(batch_res)
                elapsed = time.time() - t0
                done_now = completed - (total - len(todo))
                rate = done_now / max(elapsed, 0.01)
                eta = (total - completed) / max(rate, 0.01)
                print(
                    f"  [OCR 진행] {completed}/{total} ({completed / total * 100:.1f}%) "
                    f"| 속도 {rate:.2f}개/초 | 남은 예상시간 {eta / 60:.1f}분",
                    flush=True,
                )

    print(f"[Step 2] OCR 완료 ({time.time() - t0:.1f}s)\n", flush=True)
    return [done_map[s["seg_idx"]] for s in segs]


# ──────────────────────────────────────────────
# Step 3: 구간/번호 정규화, 검증 및 최종 JSON 생성
# ──────────────────────────────────────────────
def parse_part_range(raw: str):
    cleaned = raw.replace(" ", "").replace("~", "-").replace("_", "-")
    m = re.search(r"(\d{1,4})-(\d{1,4})", cleaned)
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        if b > a and (b - a + 1) in (50, 100):
            return (a, b)
    # 하이픈이 누락된 경우 (예: "35013550" -> (3501, 3550))
    digits = re.sub(r"\D", "", cleaned)
    if len(digits) in (4, 6, 8):
        half = len(digits) // 2
        a, b = int(digits[:half]), int(digits[half:])
        if b > a and (b - a + 1) in (50, 100):
            return (a, b)
    return None


def parse_item_num(raw: str):
    m = re.search(r"\d{1,3}", raw)
    if not m:
        return None
    v = int(m.group(0))
    return v if 1 <= v <= 100 else None


def clean_english(txt: str) -> str:
    txt = re.sub(r"\s+", " ", txt).strip()
    # 단독 소문자 l -> 대문자 I 보정 (예: "Where do l pay?" -> "Where do I pay?")
    txt = re.sub(r"(^|\s)l(\s|'m|'ll|'ve|'d)", r"\1I\2", txt)
    return txt


def clean_korean(txt: str) -> str:
    return re.sub(r"\s+", " ", txt).strip()


def run_step3_build_json(rows: list, video_path: str, duration_sec: float, out_path: Path, report_path: Path):
    print("[Step 3] 구간/번호 보정 및 최종 JSON 생성 중...", flush=True)

    # 1) 각 행의 raw_part 파싱
    parsed_parts = [parse_part_range(r.get("raw_part", "")) for r in rows]

    # 2) 주변 이웃 다수결로 간헐적 파트 오인식/누락 보정 (예: 1번 문장에서 배지가 늦게 뜬 경우)
    n = len(rows)
    fixed_parts = list(parsed_parts)
    for i in range(n):
        if fixed_parts[i] is None:
            # 좌우 가까운 유효 파트 참조 (보통 다음 문장이 같은 파트)
            neighbors = [parsed_parts[j] for j in range(max(0, i - 2), min(n, i + 4)) if parsed_parts[j] is not None]
            if neighbors:
                fixed_parts[i] = Counter(neighbors).most_common(1)[0][0]
        else:
            # 앞뒤 모두 동일한 다른 파트인데 본인만 튀는 1개 오인식 보정
            if 0 < i < n - 1 and parsed_parts[i - 1] == parsed_parts[i + 1] and parsed_parts[i - 1] is not None:
                if parsed_parts[i] != parsed_parts[i - 1]:
                    fixed_parts[i] = parsed_parts[i - 1]

    # 3) 파트별 그룹핑 (연속된 같은 part_range 기준)
    parts_list = []
    low_conf = []
    global_id = 0

    idx = 0
    part_index = 0
    while idx < n:
        pr = fixed_parts[idx]
        group = []
        while idx < n and fixed_parts[idx] == pr:
            group.append(rows[idx])
            idx += 1

        part_index += 1
        if pr is not None:
            r_start, r_end = pr
            part_id = f"{r_start}-{r_end}"
            expected_count = r_end - r_start + 1
        else:
            r_start, r_end = None, None
            part_id = f"unknown-{part_index}"
            expected_count = len(group)

        items = []
        for pos, r in enumerate(group, 1):
            ocr_num = parse_item_num(r.get("raw_num", ""))
            # 파트 내 개수가 기대치와 정확히 일치하면 순서 번호를 신뢰, 아니면 OCR 번호 우선
            if len(group) == expected_count:
                num = pos
            else:
                num = ocr_num if ocr_num is not None else pos

            global_id = (r_start + num - 1) if r_start is not None else (global_id + 1)
            ko = clean_korean(r.get("korean", ""))
            en = clean_english(r.get("english", ""))

            item = {
                "id": global_id,
                "part": part_id,
                "number": num,
                "korean": ko,
                "english": en,
                "start_sec": r["start_sec"],
                "end_sec": r["end_sec"],
                "duration_sec": r["duration_sec"],
                "start_hms": sec_to_hms(r["start_sec"]),
                "end_hms": sec_to_hms(r["end_sec"]),
            }
            items.append(item)

            sc = r.get("scores", {})
            if (
                not ko
                or not en
                or sc.get("korean", 1.0) < 0.85
                or sc.get("english", 1.0) < 0.85
                or (ocr_num is not None and len(group) == expected_count and ocr_num != pos)
            ):
                low_conf.append({
                    "id": global_id,
                    "part": part_id,
                    "number": num,
                    "ocr_num": ocr_num,
                    "korean": ko,
                    "english": en,
                    "scores": sc,
                    "start_hms": item["start_hms"],
                    "frame_file": r["frame_file"],
                })

        parts_list.append({
            "part_index": part_index,
            "part_id": part_id,
            "range_start": r_start,
            "range_end": r_end,
            "count": len(items),
            "expected_count": expected_count,
            "start_sec": items[0]["start_sec"],
            "end_sec": items[-1]["end_sec"],
            "start_hms": items[0]["start_hms"],
            "end_hms": items[-1]["end_hms"],
            "items": items,
        })

    output = {
        "meta": {
            "source_video": os.path.basename(video_path),
            "duration_sec": round(duration_sec, 2),
            "duration_hms": sec_to_hms(int(duration_sec)),
            "total_parts": len(parts_list),
            "total_sentences": sum(p["count"] for p in parts_list),
        },
        "parts": parts_list,
    }

    out_path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")

    mismatch_parts = [
        {"part_id": p["part_id"], "count": p["count"], "expected": p["expected_count"], "start_hms": p["start_hms"]}
        for p in parts_list
        if p["count"] != p["expected_count"]
    ]
    report = {
        "total_parts": len(parts_list),
        "total_sentences": output["meta"]["total_sentences"],
        "mismatch_parts": mismatch_parts,
        "low_confidence_count": len(low_conf),
        "low_confidence_items": low_conf,
    }
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"[Step 3] 완료!")
    print(f"  -> 결과 파일: {out_path}")
    print(f"  -> 총 파트 수: {len(parts_list)}개 / 총 문장 수: {output['meta']['total_sentences']}개")
    print(f"  -> 개수 불일치 파트: {len(mismatch_parts)}개")
    print(f"  -> 확인 권장(저신뢰도) 문장: {len(low_conf)}개 -> {report_path}")


def main():
    parser = argparse.ArgumentParser(description="video.mp4 문장 구간 추출 + OCR + JSON 분류")
    parser.add_argument("--video", default="video.mp4", help="입력 영상 파일 경로 (기본: video.mp4)")
    parser.add_argument("--out", default=None, help="출력 JSON 파일 경로")
    parser.add_argument("--workers", type=int, default=4, help="병렬 워커 수 (기본: 4)")
    parser.add_argument("--test", type=int, default=0, help="앞부분 N초만 테스트 (예: --test 300)")
    parser.add_argument("--reset", action="store_true", help="기존 캐시(_cache) 삭제 후 처음부터 실행")
    args = parser.parse_args()

    base_dir = Path(__file__).resolve().parent
    video_path = Path(args.video)
    if not video_path.is_absolute():
        video_path = base_dir / video_path
    if not video_path.exists():
        print(f"[오류] 영상 파일을 찾을 수 없습니다: {video_path}", file=sys.stderr)
        sys.exit(1)

    full_dur = probe_duration(str(video_path))
    if args.test > 0:
        total_sec = min(int(full_dur), args.test)
        cache_dir = base_dir / f"_cache_test_{total_sec}s"
        out_path = Path(args.out) if args.out else base_dir / f"sentences_test_{total_sec}s.json"
        report_path = base_dir / f"ocr_report_test_{total_sec}s.json"
    else:
        total_sec = int(full_dur) + 1
        cache_dir = base_dir / "_cache"
        out_path = Path(args.out) if args.out else base_dir / "sentences.json"
        report_path = base_dir / "ocr_report.json"

    if args.reset and cache_dir.exists():
        print(f"기존 캐시 삭제: {cache_dir}")
        shutil.rmtree(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)

    t_all = time.time()
    segs = run_step1_scan(str(video_path), cache_dir, total_sec, args.workers)
    ocr_rows = run_step2_ocr(segs, cache_dir, args.workers)
    run_step3_build_json(ocr_rows, str(video_path), full_dur, out_path, report_path)
    print(f"\n전체 소요 시간: {(time.time() - t_all) / 60:.1f}분")


if __name__ == "__main__":
    main()
