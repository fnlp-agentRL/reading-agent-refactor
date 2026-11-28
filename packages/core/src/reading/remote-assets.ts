/** Optional remote snapshot assets; never interpret another host's paths as local files. */
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
export const staticSnapshotMode = () => process.env.READING_STATIC_SNAPSHOT_MODE === "true";
const pending = new Map<string, Promise<string>>();
async function download(id: string, kind: "markdown" | "pdf"): Promise<string> {
  const base = process.env.LITERATURE_HUB_URL;
  const root = process.env.READING_STATIC_ASSET_CACHE;
  if (!base || !root) throw new Error("static_asset_configuration_required");
  const dest = join(root, `${id}.${kind === "markdown" ? "md" : "pdf"}`);
  const key = `${base}|${dest}`;
  const existing = pending.get(key); if (existing) return existing;
  const task = (async () => {
    // Revalidate with the asset API every time; a path alone is not a freshness receipt.
    let url = new URL(`/api/v1/papers/${id}/assets/${kind}`, base);
    const origin = url.origin;
    const allowed = new Set((process.env.READING_STATIC_ASSET_REDIRECT_HOSTS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean));
    const signal = AbortSignal.timeout(120_000);
    let response: Response;
    for (let hop = 0; ; hop++) {
      response = await fetch(url, { redirect: "manual", signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop >= 3) throw new Error("static_asset_redirect_limit");
      const next = new URL(location, url);
      if (next.username || next.password || !(next.origin === origin || (next.protocol === "https:" && !next.port && allowed.has(next.hostname.toLowerCase())))) {
        throw new Error("static_asset_redirect_not_allowed");
      }
      url = next;
    }
    if (!response.ok) {
      await response.body?.cancel(); throw new Error(`static_asset_http_${response.status}`);
    }
    const max = 64 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > max) {
      await response.body?.cancel(); throw new Error("static_asset_too_large");
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temp = `${dest}.${randomUUID()}.part`;
    try {
      const file = await open(temp, "wx", 0o600); let size = 0;
      try {
        if (!response.body) throw new Error("static_asset_empty");
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > max) throw new Error("static_asset_too_large");
          await file.writeFile(chunk);
        }
      } finally { await file.close(); }
      if (!size) throw new Error("static_asset_empty");
      await rename(temp, dest); return dest;
    } finally { await unlink(temp).catch(() => {}); }
  })().finally(() => pending.delete(key));
  pending.set(key, task); return task;
}
export async function resolveStaticAssets(row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = String(row.id || row.paper_id || "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("invalid_static_asset_id");
  const available = row.markdown_available ? "markdown" : row.pdf_available ? "pdf" : undefined;
  if (!available) throw new Error("static_asset_not_available");
  const path = await download(id, available);
  return {
    ...row, markdown_path: available === "markdown" ? path : undefined,
    pdf_path: available === "pdf" ? path : undefined,
    references_path: undefined, structured_path: undefined,
    source: typeof row.source === "object" && row.source ? {
      ...row.source, markdown_path: available === "markdown" ? path : undefined,
      pdf_path: available === "pdf" ? path : undefined, references_path: undefined, structured_path: undefined
    } : row.source
  };
}
