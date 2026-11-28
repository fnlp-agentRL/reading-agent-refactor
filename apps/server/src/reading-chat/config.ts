import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
const schema = z.object({
  server: z.object({ host: z.string().default("127.0.0.1"), port: z.number().int().min(1).max(65535).default(8080) }).default({ host: "127.0.0.1", port: 8080 }),
  dataDir: z.string(), cacheDir: z.string().optional(),
  auth: z.object({ allowAnonymous: z.boolean().default(false), tokens: z.record(z.string(), z.string()).default({}) }).default({ allowAnonymous: false, tokens: {} }),
  llm: z.object({ model: z.string(), baseUrl: z.string(), apiKey: z.string().optional(), apiKeyEnv: z.string().default("READING_LLM_API_KEY"), timeoutMs: z.number().positive().default(3600000), contextWindowTokens: z.number().positive().optional(), maxOutputTokens: z.number().positive().optional(), provider: z.string().optional(), thinking: z.boolean().optional() }),
  mcp: z.object({ tokenFile: z.string().optional(), isolatedAccounts: z.array(z.string()).default([]) }).default({ isolatedAccounts: [] }),
  maxRounds: z.number().int().positive().default(50),
  toolNames: z.array(z.string()), skillRoots: z.array(z.string()), toolRoots: z.array(z.string()),
  fileRoots: z.array(z.string()).default([]), backendEnv: z.record(z.string(), z.string()).default({})
});
export type ChatConfig = Omit<z.infer<typeof schema>, "mcp"> & { mcp?: { tokenFile?: string; isolatedAccounts?: string[] } };
export function loadChatConfig(file: string): ChatConfig {
  const config = schema.parse(JSON.parse(readFileSync(file, "utf8")));
  const root = dirname(resolve(file));
  if (config.mcp?.tokenFile) config.mcp.tokenFile = resolve(root, config.mcp.tokenFile);
  config.dataDir = resolve(root, config.dataDir);
  config.cacheDir = resolve(root, config.cacheDir ?? `${config.dataDir}/cache`);
  for (const key of ["skillRoots", "toolRoots", "fileRoots"] as const) config[key] = config[key].map(path => resolve(root, path));
  if (config.fileRoots.includes("/")) throw new Error("reading_chat_file_roots_must_be_specific_directories");
  for (const name of Object.keys(config.backendEnv)) if (!/^(READING_|LITERATURE_HUB)/.test(name) || ["READING_FILE_TOOL_ROOTS", "READING_CHAT_DATA_DIR"].includes(name)) throw new Error(`invalid_backend_environment_key:${name}`);
  return config;
}
