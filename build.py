import base64
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DECK_ID = "f60dc03d2a90-sol-high"
MATCHUP = "Claude Opus 5.5 (medium) vs. GPT-6.2 Sol (high)"
AGENTS = ("claude", "codex")

PREVIEW_POLICY = (
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
    "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; "
    "media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'\">"
)


def encode_preview(path):
    page = path.read_text(encoding="utf-8")
    head = re.search(r"<head(?:\s[^>]*)?>", page, flags=re.IGNORECASE)
    if head is None:
        raise ValueError(f"{path} is missing a head element")
    page = page[:head.end()] + PREVIEW_POLICY + page[head.end():]
    return base64.b64encode(page.encode("utf-8")).decode("ascii")


def main():
    briefs = json.loads((ROOT / "briefs.json").read_text(encoding="utf-8"))
    rounds = []
    for brief in briefs:
        pair = ROOT / "previews" / brief["id"]
        pages = [encode_preview(pair / f"{agent}.html") for agent in AGENTS]
        rounds.append({**brief, "pages": pages})

    deck = {"id": DECK_ID, "rounds": rounds, "matchup": MATCHUP}
    serialized = json.dumps(deck, ensure_ascii=True, separators=(",", ":")).replace("<", "\\u003c")
    template = (ROOT / "game.html").read_text(encoding="utf-8")
    if template.count("__DECK_JSON__") != 1:
        raise ValueError("game.html must contain exactly one deck placeholder")

    output = ROOT / "dist" / "index.html"
    output.parent.mkdir(exist_ok=True)
    output.write_text(template.replace("__DECK_JSON__", serialized), encoding="utf-8", newline="\n")
    print(f"Built dist/index.html with {len(rounds)} rounds.")


if __name__ == "__main__":
    main()
