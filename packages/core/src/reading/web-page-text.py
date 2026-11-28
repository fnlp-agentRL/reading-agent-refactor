"""Convert supplied HTML into page text. No HTTP listener or network calls."""
import json
import re
import sys
from html.parser import HTMLParser
from typing import List

class _HtmlTextExtractor(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._title = ""
        self._in_title = False
        self._chunks: List[str] = []

    @property
    def title(self) -> str:
        return self._title.strip()

    @property
    def text(self) -> str:
        joined = " ".join(chunk.strip() for chunk in self._chunks if chunk.strip())
        joined = re.sub(r"\s+", " ", joined).strip()
        return joined

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lowered = tag.lower()
        if lowered in {"script", "style", "noscript"}:
            self._skip_depth += 1
        if lowered == "title":
            self._in_title = True

    def handle_endtag(self, tag: str) -> None:
        lowered = tag.lower()
        if lowered in {"script", "style", "noscript"} and self._skip_depth > 0:
            self._skip_depth -= 1
        if lowered == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        if self._in_title:
            self._title += data
            return
        text = data.strip()
        if text:
            self._chunks.append(text)


if __name__ == "__main__":
    parser = _HtmlTextExtractor()
    parser.feed(sys.stdin.read())
    parser.close()
    print(json.dumps({"title": parser.title, "content": parser.text}, ensure_ascii=False))
