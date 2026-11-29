from html.parser import HTMLParser
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent.parent / "previews"
BRAND = re.compile(r"\b(?:GPT[ -]?6\.2|Opus 5\.5|Claude Code|Anthropic|OpenAI|Codex)\b", re.IGNORECASE)
NETWORK = re.compile(r"(?:https?:)?//", re.IGNORECASE)

class Audit(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.warnings = []
        self.nonvisible = []

    def handle_starttag(self, tag, attr_pairs):
        attrs = dict(attr_pairs)
        if tag in {"script", "style"}:
            self.nonvisible.append(tag)
        for attr in ("src", "href", "srcset", "action", "poster"):
            value = attrs.get(attr, "")
            if value and NETWORK.match(value):
                self.warnings.append(f"External {tag}[{attr}]")
        if tag == "meta" and str(attrs.get("name", "")).lower() in {"author", "generator"}:
            self.warnings.append("Attribution metadata")
        for attr in ("aria-label", "title", "alt"):
            if BRAND.search(attrs.get(attr, "") or ""):
                self.warnings.append(f"Visible attribution in {tag}[{attr}]")

    def handle_endtag(self, tag):
        if self.nonvisible and tag == self.nonvisible[-1]:
            self.nonvisible.pop()

    def handle_data(self, data):
        if not self.nonvisible and BRAND.search(data):
            self.warnings.append("Possible visible attribution")


def main():
    pages = sorted(ROOT.glob("*/*.html"))
    any_warning = False
    for path in pages:
        auditor = Audit()
        raw = path.read_text()
        auditor.feed(raw)
        if re.search(r"\b(?:window\.)?(?:alert|confirm|prompt)\s*\(", raw):
            auditor.warnings.append("Browser dialog call")
        if re.search(r"\b(?:localStorage|sessionStorage)\.", raw):
            auditor.warnings.append("Browser persistence call")
        if auditor.warnings:
            any_warning = True
            print(path.relative_to(ROOT), ", ".join(sorted(set(auditor.warnings))))
    print(f"Audited {len(pages)} generated documents.")
    return int(any_warning)


if __name__ == "__main__":
    raise SystemExit(main())
