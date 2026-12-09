"""Word count of the text between two sentences of a manuscript, against a word limit.

The same rules are implemented in the browser extension (``browser_extension/lib.js``:
``countWords``, ``findAnchor``, ``countBetween``) so both give the same number.

- A word is a run of non-space characters that contains a letter or a digit (as Google Docs
  and Word count: "e.g." is one word, a lone "–" is none).
- The two sentences (anchors) are found after normalising spaces, quotes and dashes, so text
  copied from Google Docs or Word matches. If a sentence was edited since, its first or last
  six words are enough to find it (``approximate`` is then true).
- By default the two sentences themselves are not counted, only what lies between them.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Dict, Optional, Tuple

_SPACE = re.compile(r"\s+")
_WORD = re.compile(r"\S+")
_HAS_ALNUM = re.compile(r"[^\W_]", re.UNICODE)
_TRANS = str.maketrans({
    "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
    "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
    "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "−": "-",
    " ": " ", " ": " ", " ": " ", "​": "", "‌": "", "‍": "", "﻿": "",
})
EDGE_WORDS = 6


def normalize(text: str) -> str:
    """Lower case, straight quotes, hyphens for dashes, one space between words."""
    t = unicodedata.normalize("NFC", str(text or "")).translate(_TRANS).lower()
    return _SPACE.sub(" ", t).strip()


def count_words(text: str) -> int:
    return sum(1 for w in _WORD.findall(str(text or "")) if _HAS_ALNUM.search(w))


def find_anchor(norm_doc: str, sentence: str, start: int = 0) -> Optional[Tuple[int, int, bool]]:
    """(begin, end, approximate) of ``sentence`` in the normalised document, searching from ``start``."""
    s = normalize(sentence)
    if not s:
        return None
    i = norm_doc.find(s, start)
    if i >= 0:
        return i, i + len(s), False
    words = s.split(" ")
    if len(words) < 2 * EDGE_WORDS:          # too short to match by its ends
        return None
    head, tail = " ".join(words[:EDGE_WORDS]), " ".join(words[-EDGE_WORDS:])
    ih = norm_doc.find(head, start)
    it = norm_doc.find(tail, ih if ih >= 0 else start)
    if ih >= 0 and it >= 0 and it - ih <= 3 * len(s):
        return ih, it + len(tail), True
    if ih >= 0:                              # the end was edited: up to the end of that sentence
        m = re.compile(r"[.!?](?=\s|$)").search(norm_doc, ih + len(head))
        return ih, (m.end() if m else min(len(norm_doc), ih + len(s))), True
    if it >= 0:                              # the beginning was edited: from the previous sentence end
        b = max(norm_doc.rfind(". ", start, it), norm_doc.rfind("\n", start, it))
        return (b + 2 if b >= 0 else start), it + len(tail), True
    return None


def count_between(text: str, start_sentence: str, end_sentence: str, limit: Optional[int] = None,
                  include_anchors: bool = False) -> Dict:
    """Words between (or, with ``include_anchors``, including) two sentences of ``text``."""
    doc = normalize(text)
    out: Dict = {"found_start": False, "found_end": False, "words": None, "limit": limit,
                 "percent": None, "over": None, "remaining": None, "approximate": False}
    a = find_anchor(doc, start_sentence)
    if not a:
        out["error"] = "The start sentence is not in the text."
        return out
    out["found_start"] = True
    b = find_anchor(doc, end_sentence, a[1])
    if not b:
        out["error"] = "The end sentence is not in the text after the start sentence."
        return out
    out["found_end"] = True
    out["approximate"] = a[2] or b[2]
    span = doc[a[0]:b[1]] if include_anchors else doc[a[1]:b[0]]
    n = count_words(span)
    out["words"] = n
    if limit:
        out["percent"] = round(100.0 * n / limit, 1)
        out["over"] = n > limit
        out["remaining"] = limit - n
    return out
