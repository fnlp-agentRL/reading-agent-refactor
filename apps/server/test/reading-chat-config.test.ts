import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatConfig } from "../src/reading-chat/config.js";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function config(extra: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "reading-config-")); dirs.push(dir);
  const path = join(dir, "reading.json");
  await writeFile(path, JSON.stringify({ dataDir: "data", llm: { model: "test", baseUrl: "http://unused" }, toolNames: ["read_papers"], toolRoots: ["tools"], skillRoots: ["skills"], ...extra }));
  return { dir, path };
}
describe("Reading chat configuration", () => {
  it("resolves storage and capability roots relative to the config file", async () => {
    const { dir, path } = await config(); const result = loadChatConfig(path);
    expect(result.dataDir).toBe(join(dir, "data")); expect(result.cacheDir).toBe(join(dir, "data", "cache"));
    expect(result.toolRoots).toEqual([join(dir, "tools")]); expect(result.skillRoots).toEqual([join(dir, "skills")]);
    expect(result.auth.allowAnonymous).toBe(false); expect(result.server.port).toBe(8080);
  });
  it("rejects a global filesystem root as a public corpus directory", async () => {
    const { path } = await config({ fileRoots: ["/"] });
    expect(() => loadChatConfig(path)).toThrow("reading_chat_file_roots_must_be_specific_directories");
  });
  it("rejects backend environment overrides of file/session boundaries", async () => {
    const { path } = await config({ backendEnv: { READING_FILE_TOOL_ROOTS: "/" } });
    expect(() => loadChatConfig(path)).toThrow("invalid_backend_environment_key");
  });
});
