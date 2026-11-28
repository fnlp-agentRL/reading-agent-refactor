import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveStaticAssets } from "../src/reading/remote-assets.js";
const id = "12345678-1234-1234-1234-123456789abc";
let root: string;
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });
async function setup() { root = await mkdtemp(join(tmpdir(), "reading-remote-")); vi.stubEnv("LITERATURE_HUB_URL", "http://replica:8080"); vi.stubEnv("READING_STATIC_ASSET_CACHE", root); }
it("materializes remote Markdown, drops foreign paths, and uses configured origin", async () => {
 await setup(); const fetcher = vi.fn(async (..._args: unknown[]) => new Response("# actual fulltext")); vi.stubGlobal("fetch", fetcher);
 const result = await resolveStaticAssets({ id, markdown_available: true, markdown_path: "/foreign/paper.md", pdf_path: "/foreign/paper.pdf", references_path: "/foreign/refs", source: { markdown_path: "/foreign/nested.md" } });
 expect(await readFile(String(result.markdown_path), "utf8")).toBe("# actual fulltext"); expect(result.pdf_path).toBeUndefined(); expect(result.references_path).toBeUndefined(); expect((result.source as any).markdown_path).toBe(result.markdown_path);
 expect(String(fetcher.mock.calls[0]![0])).toBe(`http://replica:8080/api/v1/papers/${id}/assets/markdown`);
});
it("keeps available PDF for the existing CPU conversion path", async () => {
 await setup(); vi.stubGlobal("fetch", vi.fn(async () => new Response("%PDF-test")));
 const result = await resolveStaticAssets({ id, pdf_available: true }); expect(result.markdown_path).toBeUndefined(); expect(await readFile(String(result.pdf_path), "utf8")).toBe("%PDF-test");
});
it("rejects missing assets and malicious identifiers before fetching", async () => {
 await setup(); const f = vi.fn(); vi.stubGlobal("fetch", f);
 await expect(resolveStaticAssets({ id, markdown_path: "/foreign/unavailable" })).rejects.toThrow("static_asset_not_available");
 await expect(resolveStaticAssets({ id: "../bad", markdown_available: true })).rejects.toThrow("invalid_static_asset_id"); expect(f).not.toHaveBeenCalled();
});
it("does not replace cached data with a failed or empty response", async () => {
 await setup(); vi.stubGlobal("fetch", vi.fn(async () => new Response("verified"))); const old = await resolveStaticAssets({ id, markdown_available: true });
 vi.stubGlobal("fetch", vi.fn(async () => new Response(""))); await expect(resolveStaticAssets({ id, markdown_available: true })).rejects.toThrow("static_asset_empty");
 expect(await readFile(String(old.markdown_path), "utf8")).toBe("verified"); expect((await readdir(root)).some(x => x.endsWith(".part"))).toBe(false);
 vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 }))); await expect(resolveStaticAssets({ id, markdown_available: true })).rejects.toThrow("static_asset_http_503");
});

it("follows only explicitly allowed HTTPS asset redirects without forwarding credentials", async () => {
 await setup(); vi.stubEnv("READING_STATIC_ASSET_REDIRECT_HOSTS", "library.example.org");
 const f = vi.fn(async (...args: unknown[]) => args[0] instanceof URL && args[0].hostname === "replica" ? new Response(null, { status: 302, headers: { location: "https://library.example.org/paper.pdf?signature=private" } }) : new Response("verified asset")); vi.stubGlobal("fetch", f);
 const result = await resolveStaticAssets({ id, pdf_available: true }); expect(await readFile(String(result.pdf_path), "utf8")).toBe("verified asset"); expect(f).toHaveBeenCalledTimes(2); expect(f.mock.calls[1]?.[1]).not.toHaveProperty("headers");
});
it("blocks unconfigured redirect origins before accessing them", async () => {
 await setup(); const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } })); vi.stubGlobal("fetch", f);
 await expect(resolveStaticAssets({ id, pdf_available: true })).rejects.toThrow("static_asset_redirect_not_allowed"); expect(f).toHaveBeenCalledTimes(1);
});
