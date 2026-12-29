"""Is a paper retracted? Read from its Crossref record.

Crossref lists the notices about a paper in ``updated-by``, including the Retraction Watch
database. Only the DOI is sent to Crossref.
"""
from __future__ import annotations

from typing import Dict, Optional

RETRACTED = {"retraction": "Retracted", "partial_retraction": "Partially retracted",
             "withdrawal": "Withdrawn", "removal": "Removed"}
CONCERN = "expression_of_concern"
CLEARED = "reinstatement"


def _date(update: Dict) -> str:
    parts = ((update.get("updated") or {}).get("date-parts") or [[]])[0] or []
    return "-".join(f"{int(p):02d}" for p in parts if p)


def retraction_notice(msg: Dict) -> Optional[Dict]:
    """The retraction (or expression of concern) in a Crossref message, or None.

    ``{"kind": "retracted" | "concern", "label", "date", "doi" (of the notice)}``. Corrections
    are ignored; a retraction followed by a reinstatement does not count.
    """
    updates = []
    for u in msg.get("updated-by") or []:
        kind = str(u.get("type") or "").lower().replace("-", "_").replace(" ", "_")
        updates.append((_date(u), kind, u.get("DOI") or ""))
    cleared = max((d for d, k, _ in updates if k == CLEARED), default="")
    active = sorted((u for u in updates if not cleared or u[0] > cleared), reverse=True)
    for date, kind, doi in active:
        if kind in RETRACTED:
            return {"kind": "retracted", "label": RETRACTED[kind], "date": date, "doi": doi}
    title = str((msg.get("title") or [""])[0]).strip().lower()
    if not cleared and title.startswith(("retracted:", "retracted article:", "[retracted]")):
        return {"kind": "retracted", "label": "Retracted", "date": "", "doi": ""}
    for date, kind, doi in active:
        if kind == CONCERN:
            return {"kind": "concern", "label": "Expression of concern", "date": date, "doi": doi}
    return None
