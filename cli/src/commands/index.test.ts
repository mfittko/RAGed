import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { IngestItem } from "../lib/types.js";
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
      process.exitCode = undefined;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function stubResponses(...responses: Array<Record<string, unknown>>): void {
      vi.stubGlobal("fetch", async () => Response.json({ ok: true, upserted: 1, ...responses.shift() }));
    }

    it("prints each error entry and the four counts, removes its folder and sets exit code 1", async () => {
      stubResponses(
        { created: 1, updated: 2, unchanged: 3, errors: [{ url: "repo#a.txt", reason: "ingest_failed" }] },
        { created: 10, updated: 20, unchanged: 30, errors: [{ url: "repo#b.txt", reason: "ingest_failed" }] },
      );

      await cmdIndex({ repo: "https://example.com/repo.git" });

      expect(process.exitCode).toBe(1);
      expect(existsSync(path.dirname(cloneDir))).toBe(false);
      expect(output).toContain("repo#a.txt — ingest_failed");
      expect(output).toContain("repo#b.txt — ingest_failed");
      expect(output).toContain("[rag-index] Done. created=11 updated=22 unchanged=33 failed=2\n");
    });

    it("sets no exit code if no document failed", async () => {
      stubResponses({ created: 50, updated: 0, unchanged: 0 }, { created: 0, updated: 0, unchanged: 1 });

      await cmdIndex({ repo: "https://example.com/repo.git" });

      expect(process.exitCode).toBeUndefined();
      expect(output).toContain("[rag-index] Done. created=50 updated=0 unchanged=1 failed=0\n");
    });

    it.each([
      ["https://made-up-user@example.com/repo.git", "https://example.com/repo.git"],
      ["https://made-up-user:made-up-pass@example.com/repo.git", "https://example.com/repo.git"], // secret-scan:allow made-up value
      ["https://example.com/repo.git", "https://example.com/repo.git"],
      ["git@example.com:org/repo.git", "git@example.com:org/repo.git"],
      ["ssh://git@example.com/org/repo.git", "ssh://git@example.com/org/repo.git"],
    ])("clones %s and sends %s to the API", async (repo, sentUrl) => {
      const items: IngestItem[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
        items.push(...JSON.parse(init.body).items);
        return Response.json({ ok: true, upserted: 1, created: 1, updated: 0, unchanged: 0 });
      });

      await cmdIndex({ repo });

      expect(utils.run).toHaveBeenCalledExactlyOnceWith("git", ["clone", "--depth", "1", repo, cloneDir]);
      expect(items).toHaveLength(51);
      for (const item of items) {
        const file = item.metadata?.path;
        expect(item).toMatchObject({
          id: `${sentUrl}:${file}`,
          source: `${sentUrl}#${file}`,
          metadata: { repoId: sentUrl, repoUrl: sentUrl },
        });
      }
    });

    describe("output for a URL with credentials", () => {
      const repo = "https://made-up-user:made-up-pass@example.com/repo.git"; // secret-scan:allow made-up value

      // Answers each request with a response that contains the received source.
      function stubSourceResponse(respond: (source: string) => Response): void {
        vi.stubGlobal("fetch", async (_url: string, init: { body: string }) =>
          respond(JSON.parse(init.body).items[0].source));
      }

      function expectNoCredentials(text: string): void {
        expect(text).toContain("https://example.com/repo.git");
        expect(text).not.toContain("made-up-user");
        expect(text).not.toContain("made-up-pass");
      }

      it("has no credentials when all documents are stored", async () => {
        stubResponses({ created: 50, updated: 0, unchanged: 0 }, { created: 1, updated: 0, unchanged: 0 });

        await cmdIndex({ repo });

        expect(output).toContain("failed=0");
        expectNoCredentials(output);
      });

      it("has no credentials when the API returns an error entry with the received source", async () => {
        stubSourceResponse((source) => Response.json({
          ok: true, upserted: 0, created: 0, updated: 0, unchanged: 0, errors: [{ url: source, reason: "ingest_failed" }],
        }));

        await cmdIndex({ repo });

        expect(output).toContain("Failed to ingest https://example.com/repo.git#");
        expectNoCredentials(output);
      });

      it("has no credentials when the API refuses the request", async () => {
        stubSourceResponse((source) => Response.json({ error: `refused ${source}` }, { status: 400 }));

        const error: Error = await cmdIndex({ repo }).then(() => expect.unreachable(), (e) => e);

        expect(error.message).toContain("Ingest failed: 400");
        expectNoCredentials(error.message);
        expectNoCredentials(output);
      });
    });
  });
});
