import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as utils from "../lib/utils.js";
import { cmdIndex } from "./index.js";

describe("index command", () => {
  it("should exit with error when repo is missing", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({} as { repo: string });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  it("should validate repo URL is provided", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({ repo: "" });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  it("should reject non-numeric maxFiles value", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({ repo: "https://github.com/test/repo", maxFiles: "foo" });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  it("should reject negative maxFiles value", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({ repo: "https://github.com/test/repo", maxFiles: "-100" });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  it("should reject non-numeric maxBytes value", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({ repo: "https://github.com/test/repo", maxBytes: "bar" });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  it("should reject zero maxBytes value", async () => {
    const exitSpy = process.exit;
    let exitCode = 0;
    process.exit = ((code: number) => {
      exitCode = code;
      throw new Error("exit");
    }) as never;

    try {
      await cmdIndex({ repo: "https://github.com/test/repo", maxBytes: "0" });
    } catch (e) {
      // Expected to throw
    }

    expect(exitCode).toBe(2);
    process.exit = exitSpy;
  });

  describe("with a cloned repository", () => {
    let cloneDir: string;
    let output: string;

    beforeEach(() => {
      output = "";
      for (const method of ["log", "error"] as const) {
        vi.spyOn(console, method).mockImplementation((message: unknown) => {
          output += `${String(message)}\n`;
        });
      }
      // Writes 51 files instead of a clone, so that the command sends two batches.
      vi.spyOn(utils, "run").mockImplementation(async (_cmd, args) => {
        cloneDir = args[args.length - 1];
        await fs.mkdir(cloneDir);
        for (let index = 0; index < 51; index++) {
          await fs.writeFile(path.join(cloneDir, `${index}.txt`), "text");
        }
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function stubResponses(...responses: Array<Record<string, unknown>>): void {
      vi.stubGlobal("fetch", async () => Response.json({ ok: true, upserted: 1, ...responses.shift() }));
    }

    it("prints each error entry and the four counts, removes its folder and then exits with code 1", async () => {
      stubResponses(
        { created: 1, updated: 2, unchanged: 3, errors: [{ url: "repo#a.txt", reason: "ingest_failed" }] },
        { created: 10, updated: 20, unchanged: 30, errors: [{ url: "repo#b.txt", reason: "ingest_failed" }] },
      );
      let folderAtExit: boolean | undefined;
      vi.spyOn(process, "exit").mockImplementation((code) => {
        folderAtExit = existsSync(path.dirname(cloneDir));
        throw new Error(`exit ${code}`);
      });

      await expect(cmdIndex({ repo: "https://example.com/repo.git" })).rejects.toThrow("exit 1");

      expect(folderAtExit).toBe(false);
      expect(output).toContain("repo#a.txt — ingest_failed");
      expect(output).toContain("repo#b.txt — ingest_failed");
      expect(output).toContain("[rag-index] Done. created=11 updated=22 unchanged=33 failed=2\n");
    });

    it("does not exit if no document failed", async () => {
      stubResponses({ created: 50, updated: 0, unchanged: 0 }, { created: 0, updated: 0, unchanged: 1 });
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });

      await cmdIndex({ repo: "https://example.com/repo.git" });

      expect(exit).not.toHaveBeenCalled();
      expect(output).toContain("[rag-index] Done. created=50 updated=0 unchanged=1 failed=0\n");
    });
  });
});
