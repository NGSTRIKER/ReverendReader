#!/usr/bin/env python3
"""
Arabic Noor-Book Volume 3 PDF to TXT and Chapter Manifest Converter
Extracts Chapters 406-649 (Volume 3) from:
  'Noor-Book.com القس المجنون reverend insanity master of gu ج3.pdf'
Removes translator chatter, CSS/HTML ad artifacts, decorative divider lines,
duplicate Chapter 640, and per-chapter credit headers/footers, while placing a
consolidated Translator & Proofreader Credits block at the end of Chapter 649.

Outputs:
  1. public/novel-ar.txt
  2. public/chapters-ar.json
"""

from __future__ import annotations

import datetime
import json
import os
import re
import subprocess
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path

DELIMITER = "=" * 80
BIDI_CONTROL_RE = re.compile(r"[\u200e\u200f\u202a-\u202e\u2066-\u2069]")
CHAPTER_MIN = 406
CHAPTER_MAX = 649

# Canonical display names matched cleanly across PDF typos/variants
TRANSLATOR_ALIASES = [
    (re.compile(r"tahtoh", re.I), "Tahtoh"),
    (re.compile(r"peewee", re.I), "PEEWEE"),
    (re.compile(r"scu?rb", re.I), "Scrub"),
    (re.compile(r"ismail", re.I), "Ismail"),
    (re.compile(r"ورشفآ?ني"), "ورشفآني"),
]
PROOFREADER_ALIASES = [
    (re.compile(r"don\s*kol", re.I), "Don Kol"),
    (re.compile(r"drake\s*hale", re.I), "Drake Hale"),
    (re.compile(r"ismail", re.I), "Ismail"),
]

# Sentence endings where a page break represents a true paragraph boundary
SENTENCE_END_RE = re.compile(r'[.!?؟"”\u2026:\u2014»)\]]\s*$')

# Exact boundary regexes in priority order for detecting chapter starts (406..649)
BOUNDARY_LINE_PATTERNS = [
    # e.g. "الفصل :406 فنغ جيو جي", "Tahtohالفصل :408...", "Tahtohالفصل “ :441...", "المدققIsmail :الفصل :646طريق الحياة", "****الفصل :485..."
    re.compile(
        r"^(?P<prefix>.*?)(?P<marker>(?:Tahtoh|PEEWEE|المدقق\s*Ismail\s*[:\-]*\s*)?(?:\*+\s*)?الفصل\s*[\]\[\(\)“\"”\s:\-]*?(?P<num>\d{3})\s*(?P<title>.*))$"
    ),
    # e.g. "تدقيق Don Kol525 :", "تدقيق Drake Hale531 :", "المدققIsmail635 :", "المترجم PEEWEE495 :"
    re.compile(
        r"^(?P<prefix>.*?)(?P<marker>(?:تدقيق|المدقق|المترجم)\s*\.?\s*(?:Don\s*Kol|Drake\s*Hale\.?|Ismail|PEEWEE)\s*\.?\s*(?P<num>\d{3})\s*[:\-]*)\s*(?P<title>.*)$",
        re.I,
    ),
    # e.g. "PEEWEE519", "– PEEWEE501خمسمائة ألف ذئب..."
    re.compile(
        r"^(?P<prefix>.*?)(?P<marker>[–\-]?\s*(?:PEEWEE|Ismail)\s*(?P<num>\d{3}))\s*(?P<title>.*)$",
        re.I,
    ),
    # e.g. "قراءة ممتعة...473."
    re.compile(
        r"^(?P<prefix>.*?)(?P<marker>قراءة\s+(?:ممتعة|جميلة)\.{2,}\s*(?P<num>\d{3})\.?)\s*(?P<title>.*)$"
    ),
    # e.g. "**************494" or "******* :481باي تساو تشوان"
    re.compile(
        r"^(?P<prefix>.*?)(?P<marker>\*{4,}\s*[:\-]?\s*(?P<num>\d{3}))\s*(?P<title>.*)$"
    ),
    # Collision fallback: chapter number glued at the end of the previous sentence ("...الكبير474." / "...شان511." / "...حدود المر :475إرتفاع الزراعة")
    re.compile(
        r"^(?P<prefix>.+?)(?P<marker>(?:\s*:\s*|(?<!\d))(?P<num>474|475|511)(?!\d)\.?)\s*(?P<title>.*)$"
    ),
]


@dataclass
class Boundary:
    chapter_num: int
    line_idx: int
    prefix: str
    title: str
    raw_line: str


def normalize_pdf_text(raw: str) -> str:
    norm = unicodedata.normalize("NFKC", raw)
    cleaned = BIDI_CONTROL_RE.sub("", norm)
    # Remove injected WordPress gambling ad CSS while preserving split word "بالنسبة"
    cleaned = re.sub(
        r"category-gambling\s*\.adrotate_widgets\s*\{\s*display\s*:\s*\.?\s*\n\s*\}\s*;?\s*none\s*;\s*\}\s*\.category-gambling\s*\.a-single\s*\{\s*display\s*:\s*none",
        "بة",
        cleaned,
    )
    cleaned = re.sub(
        r"\.?category-gambling[^\n]*?display\s*:\s*none[^\n]*",
        "",
        cleaned,
        flags=re.I,
    )
    return cleaned


def clean_chapter_title(num: int, raw_title: str) -> str:
    t = raw_title.strip()
    t = re.sub(r"^[\[\]\(\)\s:\-–\.]+", "", t)
    # Fix flipped parens common in RTL extraction: ")(1" -> "(1)"
    t = t.replace(")(", ") (")
    t = re.sub(r"\)\((\d+)", r"(\1)", t)
    t = re.sub(r"^(\d+)\)\s*$", r"(\1)", t)
    if t.endswith(")("):
        t = t[:-2].strip()
    t = re.sub(r"[\s\[\]]+$", "", t)
    t = re.sub(r" {2,}", " ", t).strip()
    # Clean stray trailing ' [' or ')(' artifacts in titles like ")(1"
    if re.search(r"\)\s*\(1\s*$", raw_title) or ")(" in raw_title:
        t = re.sub(r"\s*\)\s*\(?(\d*)$", lambda m: f" ({m.group(1)})" if m.group(1) else "", t).strip()
    if "”" in t and "“" not in t and t.index("”") > 0:
        t = "“" + t
    if not t or t.isdigit() or len(t) <= 1:
        return f"الفصل {num}"
    return f"الفصل {num} - {t}"


def extract_credits(lines: list[str]) -> tuple[list[str], list[str]]:
    translators: list[str] = []
    proofreaders: list[str] = []

    def add_unique(target: list[str], name: str):
        if name not in target:
            target.append(name)

    for line in lines:
        s = line.strip()
        if not s:
            continue
        is_proof_ctx = any(k in s for k in ["تدقيق", "المدقق"])
        is_trans_ctx = any(k in s for k in ["ترجمة", "المترجم", "Tahtoh", "PEEWEE"])
        if is_proof_ctx:
            for pat, canonical in PROOFREADER_ALIASES:
                if pat.search(s):
                    add_unique(proofreaders, canonical)
        if is_trans_ctx:
            for pat, canonical in TRANSLATOR_ALIASES:
                if pat.search(s):
                    add_unique(translators, canonical)
    return translators, proofreaders


def detect_boundaries(lines: list[str]) -> tuple[dict[int, Boundary], list[tuple[int, int]]]:
    """
    Finds exact start line for chapters 406..649 and returns duplicate spans to skip
    (specifically the duplicate Chapter 640 block present in the Noor-Book PDF).
    """
    candidates: dict[int, list[tuple[int, Boundary]]] = {}

    for li, raw_line in enumerate(lines):
        s = raw_line.strip()
        if not s:
            continue
        # Exclude prose reference like "في الفصل .442"
        if "في الفصل" in s:
            continue

        for pat_idx, pat in enumerate(BOUNDARY_LINE_PATTERNS):
            m = pat.match(s)
            if not m:
                continue
            num = int(m.group("num"))
            if not (CHAPTER_MIN <= num <= CHAPTER_MAX):
                continue
            prefix = (m.group("prefix") or "").strip()
            # Clean trailing/stray artifacts from prefix if pattern consumed part of credit
            raw_title = (m.group("title") or "").strip()

            # Reject false positives from pat_idx == 5 unless line matches known collision
            if pat_idx == 5 and num not in (474, 475, 511):
                continue
            # Clean noise prefixes like "Tahtoh" / "قراءة ممتعة..." / "لكنني..."
            if prefix in {"Tahtoh", "PEEWEE", "قراءة جميلة...", "قراءة ممتعة...", "–"}:
                prefix = ""
            if re.match(r"^(?:Tahtoh|PEEWEE|المدقق|المترجم|تدقيق|\*+)$", prefix):
                prefix = ""

            score = 100 - pat_idx * 10
            if "الفصل" in m.group("marker"):
                score += 20
            b = Boundary(
                chapter_num=num,
                line_idx=li,
                prefix=prefix,
                title=clean_chapter_title(num, raw_title),
                raw_line=s,
            )
            candidates.setdefault(num, []).append((score, b))
            break

    missing = [n for n in range(CHAPTER_MIN, CHAPTER_MAX + 1) if n not in candidates]
    if missing:
        raise RuntimeError(f"Missing chapter markers in PDF: {missing}")

    selected: dict[int, Boundary] = {}
    duplicate_spans: list[tuple[int, int]] = []
    prev_li = -1

    for n in range(CHAPTER_MIN, CHAPTER_MAX + 1):
        cands = candidates[n]
        # Prefer earliest valid candidate after prev_li; break ties by highest score
        valid = [item for item in cands if item[1].line_idx > prev_li]
        if not valid:
            raise RuntimeError(f"Non-monotonic chapter boundary at {n}: {cands}, prev_li={prev_li}")
        valid.sort(key=lambda item: (-item[0], item[1].line_idx))
        chosen = valid[0][1]
        selected[n] = chosen
        prev_li = chosen.line_idx

        # Detect duplicate Chapter 640 copy (appears between 640_a and 641)
        if len(cands) > 1:
            for _, other in cands:
                if other.line_idx > chosen.line_idx:
                    duplicate_spans.append((other.line_idx, -1))

    # Close duplicate span end at next chapter boundary
    resolved_dups: list[tuple[int, int]] = []
    for dup_start, _ in duplicate_spans:
        # Find earliest selected boundary strictly after dup_start
        next_starts = [b.line_idx for b in selected.values() if b.line_idx > dup_start]
        dup_end = min(next_starts) if next_starts else len(lines)
        resolved_dups.append((dup_start, dup_end))

    return selected, resolved_dups


def is_useless_line(s: str) -> bool:
    """Returns True for headers, footers, divider rules, promos, and translator chatter."""
    if not s:
        return False

    # Pure separator lines: stars, dots, dashes, equals
    if re.match(r"^[\*\.\-_=\u2014~•\s]{3,}$", s):
        return True

    # End of chapter / translator / proofreader lines (avoid \b since Arabic attaches cleanly to Latin)
    if re.match(r"^نهاية\s*الفصل[\.\s]*$", s):
        return True
    if re.match(r"^(?:ترجمة|تدقيق|المترجم|المدقق)(?:\s|$|[A-Za-z0-9:\.])", s):
        if len(s) < 60 or any(
            k in s.lower()
            for k in ["tahtoh", "peewee", "ismail", "scrub", "scurb", "don kol", "drake", "ورشفآني"]
        ):
            return True
    if re.match(r"^(?:Tahtoh|PEEWEE)(?:\s|$|[0-9:\-])", s, re.I):
        return True
    if re.match(r"^قراءة\s+(?:ممتعة|جميلة)", s):
        return True
    if re.match(r"^م\s*/\s*م(?:\s|$|:)", s):
        return True
    if re.search(r"noor-?book\.com", s, re.I):
        return True

    # Known inline translator commentary notes present in this translation
    note_markers = [
        "م/م:",
        "م/م :",
        "ملاحظة  :سأقوم بترجمة",
        "ملاحظة :سأقوم بترجمة",
        "لقد اتفق فريق الترجمة على التوضيح",
        "الغو الخالد كي لا تتلخبطوا بينهما",
        "فصول المترجم السابق الرجاء ذكرها في التعليقات",
        "و ترجمة المترجم السابق كانت هكذا",
        "يا جماعة لا تفعلوا هذا في البيت",
        "يا جماعة لا تؤاخذوني في أسماء الغو",
        "أظن أنكم عرفتم من هي ،باي نينغ بينغ",
        "القسم الثالث –",
    ]
    if any(m in s for m in note_markers):
        return True

    return False


def format_chapter_body(raw_lines: list[str]) -> str:
    """
    Reconstructs clean Arabic paragraphs from raw page lines while stripping
    noise lines and healing mid-sentence PDF page breaks.
    """
    # Step 1: Join lines cleanly into paragraphs respecting page breaks (\x0c)
    raw_block = "\n".join(raw_lines)
    pages = raw_block.split("\x0c")

    paragraphs: list[str] = []
    carry_over_open_para = False

    for page in pages:
        # Split page into candidate blocks separated by blank lines
        page_lines = page.splitlines()
        page_paras: list[str] = []
        buf: list[str] = []

        for line in page_lines:
            s = line.strip()
            if not s:
                if buf:
                    page_paras.append(" ".join(buf))
                    buf = []
                continue
            if is_useless_line(s):
                continue
            buf.append(s)

        if buf:
            page_paras.append(" ".join(buf))

        if not page_paras:
            continue

        for idx, para in enumerate(page_paras):
            cleaned = re.sub(r" {2,}", " ", para).strip()
            if not cleaned:
                continue
            if idx == 0 and carry_over_open_para and paragraphs:
                # Continue previous page's unfinished sentence in the same paragraph
                paragraphs[-1] = f"{paragraphs[-1]} {cleaned}".strip()
            else:
                paragraphs.append(cleaned)

        # If page ended mid-sentence (no terminal punctuation), merge next page's first block
        if paragraphs:
            carry_over_open_para = not bool(SENTENCE_END_RE.search(paragraphs[-1]))
        else:
            carry_over_open_para = False

    return "\n\n".join(paragraphs).strip()


def convert_arabic_pdf(pdf_path: Path, output_txt: Path, output_json: Path):
    print(f"Extracting PDF via pdftotext: {pdf_path.name} ({pdf_path.stat().st_size / (1024*1024):.2f} MB)")
    raw = subprocess.check_output(["pdftotext", str(pdf_path), "-"]).decode("utf-8", errors="replace")
    normalized = normalize_pdf_text(raw)
    lines = normalized.splitlines()

    translators, proofreaders = extract_credits(lines)
    print(f"Detected translators: {translators}")
    print(f"Detected proofreaders: {proofreaders}")

    boundaries, duplicate_spans = detect_boundaries(lines)
    print(f"Detected all {len(boundaries)} chapters ({CHAPTER_MIN}-{CHAPTER_MAX}). Duplicate spans skipped: {duplicate_spans}")

    # Build ordered chapter slices
    ordered_nums = sorted(boundaries.keys())
    output_txt.parent.mkdir(parents=True, exist_ok=True)
    output_json.parent.mkdir(parents=True, exist_ok=True)

    tmp_txt = output_txt.with_suffix(".tmp")
    tmp_json = output_json.with_suffix(".tmp")

    chapters_manifest = []
    current_offset = 0
    total_words = 0

    with open(tmp_txt, "wb") as txt_out:
        for idx, ch_num in enumerate(ordered_nums):
            b = boundaries[ch_num]
            start_li = b.line_idx + 1
            if idx + 1 < len(ordered_nums):
                next_b = boundaries[ordered_nums[idx + 1]]
                end_li = next_b.line_idx
                trailing_prefix = next_b.prefix
            else:
                end_li = len(lines)
                trailing_prefix = ""

            # Filter out duplicate span lines (e.g. duplicate copy of Chapter 640)
            slice_lines: list[str] = []
            for li in range(start_li, end_li):
                in_dup = any(ds <= li < de for ds, de in duplicate_spans)
                if not in_dup:
                    slice_lines.append(lines[li])

            if trailing_prefix:
                # Preserve trailing period when glued chapter number ate it (e.g., "...الكبير474.")
                if next_b.raw_line.rstrip().endswith(".") and not re.search(r"[.!?؟”\"]\s*$", trailing_prefix):
                    trailing_prefix = f"{trailing_prefix}."
                slice_lines.append(trailing_prefix)

            body_text = format_chapter_body(slice_lines)
            chapter_title = b.title

            # Promote wrapped standalone title on Chapter 487 when title wrapped onto next line
            if ch_num == 487 and chapter_title == "الفصل 487" and body_text.startswith("صفقة الغو الخالد\n\n"):
                chapter_title = "الفصل 487 - صفقة الغو الخالد"
                body_text = body_text.split("\n\n", 1)[1].strip()

            # Attach consolidated translator & proofreader credits at the end of the final chapter
            if ch_num == CHAPTER_MAX:
                credits_lines = [
                    "---",
                    "اعتمادات الترجمة العربية (المجلد الثالث: الفصول 406 – 649)",
                    f"المترجمون: {' · '.join(translators)}",
                    f"التدقيق والمراجعة: {' · '.join(proofreaders)}",
                ]
                body_text = f"{body_text}\n\n" + "\n\n".join(credits_lines)

            word_count = len(re.findall(r"\S+", body_text))
            total_words += word_count

            header = f"{DELIMITER}\nCHAPTER {ch_num}: {chapter_title}\n{DELIMITER}\n\n"
            chapter_str = f"{header}{body_text}\n\n\n"
            chapter_bytes = chapter_str.encode("utf-8")

            start_byte = current_offset
            txt_out.write(chapter_bytes)
            end_byte = start_byte + len(chapter_bytes)
            current_offset = end_byte

            chapters_manifest.append(
                {
                    "id": ch_num,
                    "number": ch_num,
                    "title": chapter_title,
                    "startByte": start_byte,
                    "endByte": end_byte,
                    "length": len(chapter_bytes),
                    "wordCount": word_count,
                }
            )

    manifest_data = {
        "novelTitle": "القس المجنون (المجلد الثالث)",
        "author": "Gu Zhenren (蛊真人)",
        "edition": "ar",
        "language": "ar",
        "volume": 3,
        "chapterRange": {"start": CHAPTER_MIN, "end": CHAPTER_MAX},
        "totalChapters": len(chapters_manifest),
        "totalWords": total_words,
        "totalBytes": current_offset,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "chapters": chapters_manifest,
    }

    with open(tmp_json, "w", encoding="utf-8") as json_out:
        json.dump(manifest_data, json_out, ensure_ascii=False, indent=2)

    os.replace(tmp_txt, output_txt)
    os.replace(tmp_json, output_json)

    print("\n=== ARABIC CONVERSION COMPLETE ===")
    print(f"Total Chapters: {len(chapters_manifest)} ({CHAPTER_MIN}-{CHAPTER_MAX})")
    print(f"Total Words: {total_words:,}")
    print(f"TXT File Size: {output_txt.stat().st_size / (1024*1024):.2f} MB -> {output_txt}")
    print(f"JSON Manifest Size: {output_json.stat().st_size / 1024:.2f} KB -> {output_json}")


if __name__ == "__main__":
    default_pdf = Path(
        "/home/nameless/Downloads/Noor-Book.com القس المجنون reverend insanity master of gu ج3.pdf"
    )
    pdf_file = Path(sys.argv[1]) if len(sys.argv) > 1 else default_pdf
    if not pdf_file.exists():
        print(f"ERROR: Arabic PDF not found at {pdf_file}", file=sys.stderr)
        sys.exit(1)

    convert_arabic_pdf(pdf_file, Path("public/novel-ar.txt"), Path("public/chapters-ar.json"))
