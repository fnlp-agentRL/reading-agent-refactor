"""CPU-only PDF text extraction. No MinerU, GPU, OCR, network, or shared DB writes."""
import hashlib
import json
import os
from pathlib import Path
import sys

VERSION = "pdf-text-v1"


def convert(pdf_name: str, output_root: str) -> dict:
    import pypdfium2 as pdfium

    pdf = Path(pdf_name).resolve(strict=True)
    source_hash = hashlib.sha256(pdf.read_bytes()).hexdigest()
    directory = Path(output_root).resolve() / source_hash
    markdown = directory / "paper.md"
    metadata = directory / "source.json"
    if markdown.is_file() and metadata.is_file():
        try:
            cached = json.loads(metadata.read_text())
            if cached.get("version") == VERSION and hashlib.sha256(markdown.read_bytes()).hexdigest() == cached.get("markdown_sha256"):
                return {**cached, "pdf_path": str(pdf), "status": "success", "markdown_path": str(markdown), "cache_hit": True}
        except (ValueError, OSError):
            pass  # Broken local cache is regenerated from the original PDF.

    doc = pdfium.PdfDocument(str(pdf))
    pages = []
    try:
        page_count = len(doc)
        for index in range(page_count):
            page = doc[index]
            textpage = page.get_textpage()
            try:
                text = textpage.get_text_range().strip()
                if text:
                    pages.append((index + 1, text))
            finally:
                textpage.close()
                page.close()
    finally:
        doc.close()
    if not pages:
        return {"status": "error", "error": "pdf_has_no_extractable_text", "pdf_path": str(pdf), "requires_ocr": True}

    content = "# Extracted PDF text\n\n> CPU text extraction. Layout, tables and formulas may be incomplete.\n\n"
    content += "\n\n".join(f"## Page {number}\n\n{text}" for number, text in pages) + "\n"
    info = {
        "version": VERSION, "pdf_path": str(pdf), "source_sha256": source_hash,
        "markdown_sha256": hashlib.sha256(content.encode()).hexdigest(),
        "conversion_method": "cpu_pdf_text", "conversion_quality": "text_only_no_layout_no_tables_no_formula_structure",
        "page_count": page_count, "pages_with_text": len(pages), "source_chars": len(content),
    }
    directory.mkdir(parents=True, exist_ok=True)
    # A concurrent reader must never consume a half-written artifact.
    temp = directory / f"paper.{os.getpid()}.tmp"
    temp.write_text(content, encoding="utf-8")
    temp.replace(markdown)
    temp_meta = directory / f"source.{os.getpid()}.tmp"
    temp_meta.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    temp_meta.replace(metadata)
    return {**info, "status": "success", "markdown_path": str(markdown), "cache_hit": False}


if __name__ == "__main__":
    try:
        print(json.dumps(convert(sys.argv[1], sys.argv[2]), ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"status": "error", "error": f"pdf_text_extraction_failed:{type(exc).__name__}", "message": str(exc)}))
        sys.exit(1)
