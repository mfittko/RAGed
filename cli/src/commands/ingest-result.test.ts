import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IngestItem } from "../lib/types.js";
import * as urlCheck from "../lib/url-check.js";
import * as utils from "../lib/utils.js";
import { cmdIngest } from "./ingest.js";

const INGEST_FAILED_HINT =
  "ingest_failed: Read the API log for the original error, correct the cause and run the command again.";
const NO_TEXT_HINT =
  "no_extractable_text: raged found no text layer and has no text recognition. Run OCR on scanned documents and ingest the results.";

function stored(counts: Record<string, unknown>): Response {
  return Response.json({ ok: true, upserted: 1, created: 0, updated: 0, unchanged: 0, ...counts });
}

describe("ingest command result", () => {
  let tempDir: string;
  let requests: IngestItem[][];
  let output: string;
  let respond: (items: IngestItem[]) => Response;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "raged-result-test-"));
    requests = [];
    output = "";
    respond = (items) => stored({ created: items.length });
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { items } = JSON.parse(String(init.body)) as { items: IngestItem[] };
      requests.push(items);
      return respond(items);
    });
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((message: unknown) => {
        output += `${String(message)}\n`;
      });
    }
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function exitCodeOf(options: Parameters<typeof cmdIngest>[0]): Promise<number> {
    await cmdIngest(options);
    return Number(process.exitCode ?? 0);
  }

  async function writeFiles(files: Record<string, string>): Promise<void> {
    for (const [name, text] of Object.entries(files)) {
      await fs.writeFile(path.join(tempDir, name), text);
    }
  }

  async function writeUrlsFile(count: number): Promise<{ urlsFile: string; urls: string[] }> {
    const urls = Array.from({ length: count }, (_, index) => `https://example.com/${index + 1}`);
    await writeFiles({ "urls.list": urls.join("\n") });
    return { urlsFile: path.join(tempDir, "urls.list"), urls };
  }

  it("reports a PDF without text with its path, sends no request and counts it as failed", async () => {
    const file = fileURLToPath(new URL("../lib/fixtures/no-text.pdf", import.meta.url));

    expect(await exitCodeOf({ file })).toBe(1);

    expect(requests).toEqual([]);
    expect(output).toContain(`${file} — no_extractable_text`);
    expect(output).toContain("[rag-index] Done. created=0 updated=0 unchanged=0 failed=1\n");
  });

  it("counts an empty file as failed and sends the other files in one request", async () => {
    await writeFiles({ "a.txt": "a", "b.txt": " \n", "c.txt": "c" });

    expect(await exitCodeOf({ dir: tempDir })).toBe(1);

    expect(requests.map((items) => items.map((item) => item.text).sort())).toEqual([["a", "c"]]);
    expect(output).toContain(`${path.join(tempDir, "b.txt")} — no_extractable_text`);
    expect(output).toContain("[rag-index] Done. created=2 updated=0 unchanged=0 failed=1\n");
  });

  it.each(["files", "URLs"])("prints each error entry and the sum of the counts over two batches of %s", async (kind) => {
    const responses = [
      { created: 1, updated: 2, unchanged: 3, errors: [{ url: "first", reason: "ingest_failed" }] },
      {
        created: 10,
        updated: 20,
        unchanged: 30,
        errors: [
          { url: "second", reason: "ingest_failed" },
          { url: "third", reason: "timeout" },
        ],
      },
    ];
    respond = () => stored(responses[requests.length - 1]);
    let options;
    if (kind === "URLs") {
      options = { urlsFile: (await writeUrlsFile(3)).urlsFile };
    } else {
      await writeFiles({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
      options = { dir: tempDir };
    }

    expect(await exitCodeOf({ ...options, batchSize: "2" })).toBe(1);

    expect(requests.map((items) => items.length)).toEqual([2, 1]);
    expect(output).toContain("first — ingest_failed");
    expect(output).toContain("second — ingest_failed");
    expect(output).toContain("third — timeout");
    expect(output).toContain("[rag-index] Done. created=11 updated=22 unchanged=33 failed=3\n");
  });

  it("tells the user to read the API log and run the command again after ingest_failed", async () => {
    respond = () => stored({ errors: [{ url: "first", reason: "ingest_failed" }] });

    expect(await exitCodeOf({ url: "https://example.com/1" })).toBe(1);

    expect(output).toContain(`first — ingest_failed\n${INGEST_FAILED_HINT}\n[rag-index] Done.`);
    expect(output).not.toContain(NO_TEXT_HINT);
  });

  it("says that raged has no text recognition after a PDF without text", async () => {
    const file = fileURLToPath(new URL("../lib/fixtures/no-text.pdf", import.meta.url));

    expect(await exitCodeOf({ file })).toBe(1);

    expect(output).toContain(`${file} — no_extractable_text\n${NO_TEXT_HINT}\n[rag-index] Done.`);
    expect(output).not.toContain(INGEST_FAILED_HINT);
  });

  it("gives the same hint for a URL whose reason includes the content type", async () => {
    respond = () => stored({ errors: [{ url: "first", reason: "no_extractable_text: application/pdf" }] });

    expect(await exitCodeOf({ url: "https://example.com/1" })).toBe(1);

    expect(output).toContain(`first — no_extractable_text: application/pdf\n${NO_TEXT_HINT}\n[rag-index] Done.`);
  });

  it("prints each hint once, directly above the final line, after failures in two batches", async () => {
    const { urlsFile } = await writeUrlsFile(4);
    respond = () =>
      stored({
        errors: [
          { url: "scan", reason: "no_extractable_text: application/pdf" },
          { url: "broken", reason: "ingest_failed" },
        ],
      });

    expect(await exitCodeOf({ urlsFile, batchSize: "2" })).toBe(1);

    expect(requests.map((items) => items.length)).toEqual([2, 2]);
    expect(output.split(INGEST_FAILED_HINT)).toHaveLength(2);
    expect(output.split(NO_TEXT_HINT)).toHaveLength(2);
    expect(output.trimEnd().split("\n").slice(-3)).toEqual([
      INGEST_FAILED_HINT,
      NO_TEXT_HINT,
      "[rag-index] Done. created=0 updated=0 unchanged=0 failed=4",
    ]);
  });

  it("prints no hint if the only failure has another reason", async () => {
    respond = () => stored({ errors: [{ url: "first", reason: "timeout" }] });

    expect(await exitCodeOf({ url: "https://example.com/1" })).toBe(1);

    expect(output).toContain("first — timeout\n[rag-index] Done.");
    expect(output).not.toContain(INGEST_FAILED_HINT);
    expect(output).not.toContain(NO_TEXT_HINT);
  });

  it("exits with code 1 if one file cannot be read and another one is stored", async () => {
    await writeFiles({ "a.txt": "a", "b.txt": "b" });
    vi.spyOn(utils, "readFileContent").mockRejectedValueOnce(new Error("EACCES"));

    expect(await exitCodeOf({ dir: tempDir })).toBe(1);

    expect(output).toContain("[rag-index] Done. created=1 updated=0 unchanged=0 failed=1\n");
  });

  it.each([413, 429])("exits with code 1 if the API refuses one file with %i and stores another one", async (status) => {
    await writeFiles({ "a.txt": "a", "b.txt": "b" });
    respond = (items) =>
      items.some((item) => item.text === "b") ? new Response("refused", { status }) : stored({ created: 1 });

    expect(await exitCodeOf({ dir: tempDir })).toBe(1);

    expect(output).toContain("[rag-index] Done. created=1 updated=0 unchanged=0 failed=1\n");
  });

  it("exits with code 0 if the document of a URL is unchanged", async () => {
    respond = () => stored({ upserted: 0, unchanged: 1 });

    expect(await exitCodeOf({ url: "https://example.com/1" })).toBe(0);

    expect(output).toContain("[rag-index] Done. created=0 updated=0 unchanged=1 failed=0\n");
  });

  it("prints a URL that --url-check cannot reach as skipped and exits with code 0", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const url = "https://example.com/1";
    vi.spyOn(urlCheck, "checkUrls").mockResolvedValue([
      { url, reachable: false, meaningful: false, reason: "HTTP 503" },
    ]);

    expect(await exitCodeOf({ url, urlCheck: true })).toBe(0);

    expect(requests).toEqual([]);
    expect(output).toContain(`Skipped: ${url} — HTTP 503`);
    expect(output).toContain("[rag-index] Done. created=0 updated=0 unchanged=0 failed=0\n");
  });

  it("sends at most 50 URLs in one request with a larger --batchSize", async () => {
    const { urlsFile, urls } = await writeUrlsFile(120);

    expect(await exitCodeOf({ urlsFile, batchSize: "100" })).toBe(0);

    expect(requests.map((items) => items.length)).toEqual([50, 50, 20]);
    expect(requests.flat().map((item) => item.url)).toEqual(urls);
  });

  it("sends each URL of a refused batch alone and counts only the URLs that fail again", async () => {
    const { urlsFile, urls } = await writeUrlsFile(3);
    respond = (items) =>
      items.some((item) => item.url === urls[1]) ? new Response("refused", { status: 500 }) : stored({ created: 1 });

    expect(await exitCodeOf({ urlsFile })).toBe(1);

    expect(requests.map((items) => items.map((item) => item.url))).toEqual([urls, [urls[0]], [urls[1]], [urls[2]]]);
    expect(output.match(/Failed to ingest .*/g)).toEqual([`Failed to ingest ${urls[1]}:`]);
    expect(output).toContain("[rag-index] Done. created=2 updated=0 unchanged=0 failed=1\n");
  });
});
