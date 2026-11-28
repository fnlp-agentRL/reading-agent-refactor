import { LEGACY_PDF_CACHE_NAME } from "../compat/legacy-environment.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";

const execute = promisify(execFile);

/** Internal preparation step; deliberately absent from the agent tool catalog. */
export async function pdfTextToMarkdown(input: { pdfPath: string }): Promise<Record<string, unknown>> {
  try {
    const { stdout } = await execute(process.env.READING_PDF_TEXT_PYTHON?.trim() || "python3", [
      fileURLToPath(new URL("./pdf-text.py", import.meta.url)), input.pdfPath,
      process.env.READING_PDF_TEXT_OUTPUT_ROOT_DIR?.trim() || join(tmpdir(), LEGACY_PDF_CACHE_NAME)
    ], {
      timeout: 60_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, PYTHONPATH: [process.env.READING_PDF_TEXT_PYTHONPATH, process.env.PYTHONPATH].filter(Boolean).join(delimiter) }
    });
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch (error) {
    const result = error as { stdout?: string; message?: string };
    try { if (result.stdout) return JSON.parse(result.stdout) as Record<string, unknown>; } catch { /* Return explicit diagnostics below. */ }
    return { status: "error", error: "pdf_text_conversion_unavailable", message: result.message ?? String(error), pdf_path: input.pdfPath };
  }
}
