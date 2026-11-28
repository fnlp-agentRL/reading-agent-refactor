import { configureLegacyWorkspace } from "@reading-agent/core/reading";
import { resolve, join } from "node:path";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { loadChatConfig } from "./reading-chat/config.js";
import { ChatStore } from "./reading-chat/store.js";
import { ChatService } from "./reading-chat/service.js";
import { createChatExecutor } from "./reading-chat/executor.js";
import { buildReadingChatApp } from "./reading-chat/app.js";

const configIndex = process.argv.indexOf("--config");
const configPath = configIndex >= 0 ? process.argv[configIndex + 1] : process.env.READING_CHAT_CONFIG;
if (!configPath) throw new Error("Use --config <reading-chat.json> or READING_CHAT_CONFIG");
const config = loadChatConfig(resolve(configPath));
await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
// One process owns this file store. This is a storage integrity lock, not a user concurrency limit.
const lockPath = join(config.dataDir, ".server.lock");
try { const old = Number(await readFile(lockPath, "utf8")); try { process.kill(old, 0); throw new Error("reading_chat_data_directory_already_in_use"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } await unlink(lockPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
const lock = await open(lockPath, "wx", 0o600); await lock.writeFile(String(process.pid)); await lock.close();
try {
  Object.assign(process.env, config.backendEnv);
  delete process.env.READING_FILE_TOOL_ROOTS;
  process.env.READING_CHAT_DATA_DIR = config.dataDir;
  configureLegacyWorkspace(config.dataDir);
  process.env.AGENT_TRACE_DIR = join(config.dataDir, "traces");
  process.env.READING_AGENT_UNIFIED_DIGEST_ARTIFACTS = "true";
  if (config.mcp?.tokenFile) {
    const token = (await readFile(config.mcp.tokenFile, "utf8")).trim();
    if (token.length < 32) throw new Error("reading_mcp_token_too_short");
    if (!Object.prototype.hasOwnProperty.call(config.auth.tokens, token)) config.auth.tokens[token] = "reading-mcp";
  }
  const store = new ChatStore(config.dataDir); await store.recover();
  const app = buildReadingChatApp(new ChatService(store, createChatExecutor(config, store)), config.auth, config.mcp);
  let stopping = false;
  for (const name of ["SIGTERM", "SIGINT"] as const) process.on(name, () => {
    if (stopping) return; stopping = true;
    const deadline = setTimeout(() => process.exit(1), 15000); deadline.unref();
    void app.close().then(async () => { await unlink(lockPath); process.exit(0); });
  });
  await app.listen(config.server);
  console.info(`Reading Agent: http://${config.server.host}:${config.server.port}/ai?agent=reading`);
} catch (error) { await unlink(lockPath); throw error; }
