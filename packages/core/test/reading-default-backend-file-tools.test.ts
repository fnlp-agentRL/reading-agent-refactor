import { mkdtemp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createDefaultReadingAgentBackend } from "../src/reading/default-backend.js";

describe("reading default backend file tools", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map(async (dir) => {
        await import("node:fs/promises").then(({ rm }) => rm(dir, { recursive: true, force: true }));
      })
    );
  });

  it("restricts file reads and writes to configured roots", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "reading-file-root-"));
    tempDirs.push(rootDir);

    const allowedPath = join(rootDir, "notes", "inside.txt");
    const blockedPath = join(tmpdir(), `outside-${Date.now()}.txt`);
    await mkdir(join(rootDir, "notes"), { recursive: true });
    await writeFile(allowedPath, "inside", "utf8");
    await writeFile(blockedPath, "outside", "utf8");

    const backend = createDefaultReadingAgentBackend({
      fileToolRoots: [rootDir]
    });

    const allowedRead = await backend.readTextFile?.({
      filePath: allowedPath
    });
    expect(allowedRead).toMatchObject({
      status: "success",
      content: "inside"
    });

    const blockedRead = await backend.readTextFile?.({
      filePath: blockedPath
    });
    expect(blockedRead).toMatchObject({
      status: "error",
      error: "path_outside_allowed_roots"
    });

    const blockedWrite = await backend.writeTextFile?.({
      filePath: blockedPath,
      content: "mutated"
    });
    expect(blockedWrite).toMatchObject({
      status: "error",
      error: "path_outside_allowed_roots"
    });

    expect(await readFile(blockedPath, "utf8")).toBe("outside");
  });

  it("rejects glob requests rooted outside configured roots", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "reading-glob-root-"));
    tempDirs.push(rootDir);

    const backend = createDefaultReadingAgentBackend({
      fileToolRoots: [rootDir]
    });

    const result = await backend.globFiles?.({
      cwd: tmpdir(),
      pattern: "**/*.txt"
    });

    expect(result).toMatchObject({
      status: "error",
      error: "path_outside_allowed_roots"
    });
  });

  it("fails closed when file tool roots are not configured", async () => {
    const outsidePath = join(tmpdir(), `reading-no-root-${Date.now()}.txt`);
    const backend = createDefaultReadingAgentBackend();

    const readResult = await backend.readTextFile?.({
      filePath: outsidePath
    });
    expect(readResult).toMatchObject({
      status: "error",
      error: "file_tool_roots_not_configured"
    });

    const writeResult = await backend.writeTextFile?.({
      filePath: outsidePath,
      content: "blocked"
    });
    expect(writeResult).toMatchObject({
      status: "error",
      error: "file_tool_roots_not_configured"
    });

    const globResult = await backend.globFiles?.({
      pattern: "**/*.txt"
    });
    expect(globResult).toMatchObject({
      status: "error",
      error: "file_tool_roots_not_configured"
    });
  });

  it("supports standard glob wildcards for file matching", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "reading-glob-match-"));
    tempDirs.push(rootDir);
    const canonicalRootDir = await realpath(rootDir);

    await mkdir(join(rootDir, "nested", "deep"), { recursive: true });
    await writeFile(join(rootDir, "top.txt"), "top", "utf8");
    await writeFile(join(rootDir, "nested", "note.md"), "note", "utf8");
    await writeFile(join(rootDir, "nested", "deep", "paper.md"), "paper", "utf8");

    const backend = createDefaultReadingAgentBackend({
      fileToolRoots: [rootDir]
    });

    const topLevelTxt = await backend.globFiles?.({
      cwd: rootDir,
      pattern: "*.txt"
    });
    expect(topLevelTxt).toMatchObject({
      status: "success",
      count: 1
    });
    expect(topLevelTxt?.files).toEqual([join(canonicalRootDir, "top.txt")]);

    const markdownFiles = await backend.globFiles?.({
      cwd: rootDir,
      pattern: "**/*.md"
    });
    expect(markdownFiles).toMatchObject({
      status: "success",
      count: 2
    });
    expect(markdownFiles?.files).toEqual(
      expect.arrayContaining([
        join(canonicalRootDir, "nested", "note.md"),
        join(canonicalRootDir, "nested", "deep", "paper.md")
      ])
    );
  });

  it("rejects symlink escapes for direct reads and glob traversal", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "reading-symlink-root-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "reading-symlink-outside-"));
    tempDirs.push(rootDir, outsideDir);

    await writeFile(join(outsideDir, "escape.txt"), "outside", "utf8");
    const escapedDir = join(rootDir, "escaped");
    try {
      await symlink(outsideDir, escapedDir, "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw error;
    }

    const backend = createDefaultReadingAgentBackend({
      fileToolRoots: [rootDir]
    });

    const directRead = await backend.readTextFile?.({
      filePath: join(escapedDir, "escape.txt")
    });
    expect(directRead).toMatchObject({
      status: "error",
      error: "path_outside_allowed_roots"
    });

    const globResult = await backend.globFiles?.({
      cwd: rootDir,
      pattern: "**/*.txt"
    });
    expect(globResult).toMatchObject({
      status: "success",
      count: 0,
      files: []
    });
  });
});
