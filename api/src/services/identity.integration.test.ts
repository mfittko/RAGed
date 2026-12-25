import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { shouldStoreRawBlob, uploadRawBlob } from "../blob-store.js";
import { closePool, getPool, query, runMigrations } from "../db.js";
import { embed } from "../embeddings.js";
import { buildApp } from "../server.js";
import { getEnrichmentStatus } from "./enrichment.js";
import { ingest } from "./ingest.js";
import { claimTask, failTask, submitTaskResult } from "./internal.js";
import { fetchUrls } from "./url-fetch.js";

// Must match the length of chunks.embedding.
const VECTOR_LENGTH = 1536;

const FAILING_TEXT = "text without an embedding";
const EMBED_ERROR = "embedding service detail";

vi.mock("../embeddings.js", () => ({
  embed: vi.fn(async (texts: string[]) => {
    if (texts.includes(FAILING_TEXT)) throw new Error(EMBED_ERROR);
    return texts.map(() => Array(VECTOR_LENGTH).fill(0.1));
  }),
}));

vi.mock("./url-fetch.js", () => ({ fetchUrls: vi.fn() }));

vi.mock("../blob-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../blob-store.js")>()),
  shouldStoreRawBlob: vi.fn(() => false),
  uploadRawBlob: vi.fn(),
}));

function mockFetchedPages(
  pages: Array<{ url: string; resolvedUrl: string; text: string; contentType?: string }>,
): void {
  vi.mocked(fetchUrls).mockResolvedValueOnce({
    results: new Map(
      pages.map(({ url, resolvedUrl, text, contentType = "text/plain" }) => [
        url,
        {
          url,
          resolvedUrl,
          contentType,
          status: 200,
          body: Buffer.from(text),
          fetchedAt: "2026-01-01T00:00:00Z",
        },
      ]),
    ),
    errors: [],
  });
}

describe.skipIf(!process.env.DATABASE_URL)("document identity (requires DATABASE_URL)", () => {
  // Other data in the database stays untouched: every test uses its own collections.
  const prefix = `identity-test-${randomUUID()}`;
  const baseId = "shared-base-id";
  let first: string;
  let second: string;

  async function storedTexts(collection: string): Promise<string[]> {
    const result = await query<{ text: string }>(
      `SELECT c.text FROM chunks c JOIN documents d ON c.document_id = d.id
       WHERE d.collection = $1 ORDER BY c.text`,
      [collection],
    );
    return result.rows.map((row) => row.text);
  }

  async function ingestSharedBaseId(): Promise<void> {
    for (const collection of [first, second]) {
      await ingest(
        { items: [{ id: baseId, source: "/docs/shared.md", text: `text of ${collection}` }] },
        collection,
      );
    }
  }

  // Puts the task of one collection at the head of the queue, because claimTask reads all collections.
  async function claimTaskOf(collection: string) {
    await query(
      `UPDATE task_queue SET run_after = '-infinity' WHERE payload->>'collection' = $1`,
      [collection],
    );
    const claimed = await claimTask({ workerId: "identity-test" });
    expect(claimed.task?.payload.collection).toBe(collection);
    return claimed;
  }

  async function documentState(collection: string) {
    const result = await query<{ summary: string | null; enrichment_status: string; error: string | null }>(
      `SELECT d.summary, c.enrichment_status, c.tier3_meta->'_error'->>'message' AS error
       FROM documents d JOIN chunks c ON c.document_id = d.id
       WHERE d.collection = $1`,
      [collection],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0];
  }

  beforeAll(async () => {
    await runMigrations();
  });

  beforeEach(() => {
    vi.stubEnv("ENRICHMENT_ENABLED", "true");
    vi.stubEnv("RAGED_API_TOKEN", "");
    first = `${prefix}-${randomUUID()}`;
    second = `${prefix}-${randomUUID()}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await query(`DELETE FROM task_queue WHERE starts_with(payload->>'collection', $1)`, [prefix]);
    await query(`DELETE FROM documents WHERE starts_with(collection, $1)`, [prefix]);
    await query(`DELETE FROM entities WHERE starts_with(name, $1)`, [prefix]);
    await closePool();
  });

  it.each(["id", "utm_source"])("stores two URL items that differ only in the %s parameter", async (parameter) => {
    const urls = [`https://example.com/page?${parameter}=1`, `https://example.com/page?${parameter}=2`];
    mockFetchedPages(urls.map((url, index) => ({ url, resolvedUrl: url, text: `page ${index + 1}` })));

    const result = await ingest({ items: urls.map((url) => ({ url })) }, first);

    expect(result.created).toBe(2);
    expect(await storedTexts(first)).toEqual(["page 1", "page 2"]);
  });

  it("keeps one identity for one requested URL when its redirect target changes", async () => {
    const url = "https://example.com/download?id=1";
    for (const resolvedUrl of ["https://cdn-1.example.com/x/report.md", "https://cdn-2.example.com/y/report.md"]) {
      mockFetchedPages([{ url, resolvedUrl, text: "report" }]);
      await ingest({ items: [{ url }] }, first);
    }

    const result = await query(
      `SELECT identity_key, source, item_url FROM documents WHERE collection = $1`,
      [first],
    );
    expect(result.rows).toEqual([
      { identity_key: url, source: "https://cdn-1.example.com/x/report.md", item_url: url },
    ]);
  });

  it("derives the identity from the sent source, or from the URL of a text item, without null bytes", async () => {
    const url = "https://example.com/page?id=1";
    mockFetchedPages([{ url, resolvedUrl: url, text: "fetched" }]);

    await ingest(
      {
        items: [
          { url, source: "fixed\u0000-source" },
          { url: `${url}\u0000`, text: "sent" },
        ],
      },
      first,
    );

    const result = await query(
      `SELECT identity_key FROM documents WHERE collection = $1 ORDER BY identity_key`,
      [first],
    );
    expect(result.rows).toEqual([{ identity_key: "fixed-source" }, { identity_key: url }]);
  });

  it("stores the same document with the same id in two collections", async () => {
    for (const collection of [first, second]) {
      const result = await ingest(
        { items: [{ id: baseId, source: "/docs/same.md", text: "same text" }] },
        collection,
      );
      expect(result.created).toBe(1);
    }

    expect(await storedTexts(first)).toEqual(["same text"]);
    expect(await storedTexts(second)).toEqual(["same text"]);
  });

  describe("with one base_id in two collections", () => {
    beforeEach(ingestSharedBaseId);

    it("reads the enrichment status of the given collection", async () => {
      await query(
        `UPDATE chunks SET enrichment_status = 'enriched'
         WHERE document_id = (SELECT id FROM documents WHERE collection = $1)`,
        [second],
      );

      expect((await getEnrichmentStatus({ baseId }, first)).status).toBe("pending");
      expect((await getEnrichmentStatus({ baseId }, second)).status).toBe("enriched");
    });

    it("claims a task with the chunks of its collection", async () => {
      for (const collection of [first, second]) {
        const claimed = await claimTaskOf(collection);
        expect(claimed.chunks).toEqual([{ chunkIndex: 0, text: `text of ${collection}` }]);
      }
    });

    it("writes a task result with a summary and an entity only to its collection", async () => {
      const { task } = await claimTaskOf(second);
      const entity = `${prefix}-entity`;

      await submitTaskResult(task!.id, {
        chunkId: `${baseId}:0`,
        collection: second,
        summary: "second summary",
        entities: [{ name: entity, type: "test" }],
      });

      const mentions = await query(
        `SELECT d.collection FROM document_entity_mentions m
         JOIN documents d ON d.id = m.document_id
         JOIN entities e ON e.id = m.entity_id
         WHERE e.name = $1`,
        [entity],
      );
      await query(`DELETE FROM entities WHERE name = $1`, [entity]);

      expect(mentions.rows).toEqual([{ collection: second }]);
      expect(await documentState(first)).toEqual({ summary: null, enrichment_status: "pending", error: null });
      expect(await documentState(second)).toEqual({
        summary: "second summary",
        enrichment_status: "enriched",
        error: null,
      });
    });

    it("records a task failure only in its collection", async () => {
      const { task } = await claimTaskOf(second);

      await failTask(task!.id, { error: "broken" });

      expect(await documentState(first)).toEqual({ summary: null, enrichment_status: "pending", error: null });
      expect(await documentState(second)).toEqual({ summary: null, enrichment_status: "failed", error: "broken" });
    });

    it.each(["/query/download-first", "/query/fulltext-first"])("%s returns the document of the given collection", async (url) => {
      const app = buildApp();
      for (const collection of [first, second]) {
        const res = await app.inject({
          method: "POST",
          url,
          payload: { collection, query: "text", strategy: "semantic" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe(`text of ${collection}`);
      }
      await app.close();
    });
  });

  describe("failed documents", () => {
    async function postItems(items: Array<Record<string, unknown>>) {
      const app = buildApp();
      const res = await app.inject({ method: "POST", url: "/ingest", payload: { collection: first, items } });
      await app.close();
      return res;
    }

    async function storedSources(): Promise<string[]> {
      const result = await query<{ source: string }>(
        `SELECT source FROM documents WHERE collection = $1 ORDER BY source`,
        [first],
      );
      return result.rows.map((row) => row.source);
    }

    it("stores the documents before and after a failed one, with a task for each pending chunk", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementationOnce(() => {});
      // More chunks than one batch of 100 tasks holds.
      const manyChunks = Array(101).fill("a".repeat(1500)).join("\n");

      const res = await postItems([
        { source: "/docs/1.md", text: manyChunks },
        { source: "/docs/2.md", text: FAILING_TEXT },
        { source: "/docs/3.md", text: "third" },
      ]);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        upserted: 102,
        created: 2,
        updated: 0,
        unchanged: 0,
        enrichment: { enqueued: 102, docTypes: { article: 102 } },
        errors: [{ url: "/docs/2.md", status: null, reason: "ingest_failed" }],
      });
      expect(res.body).not.toContain(EMBED_ERROR);
      expect(consoleError).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ message: EMBED_ERROR }),
      );
      expect(await storedSources()).toEqual(["/docs/1.md", "/docs/3.md"]);
      const chunks = await query<{ tasks: number }>(
        `SELECT (SELECT count(*)::int FROM task_queue t
                 WHERE t.payload->>'collection' = d.collection
                   AND t.payload->>'chunkId' = d.base_id || ':' || c.chunk_index) AS tasks
         FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE d.collection = $1 AND c.enrichment_status = 'pending'`,
        [first],
      );
      expect(chunks.rows).toEqual(Array(102).fill({ tasks: 1 }));
    });

    it("stores neither document, chunks nor raw original if the insert of its task fails", async () => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      vi.mocked(shouldStoreRawBlob).mockReturnValueOnce(true);
      const url = "https://example.com/no-task";
      const source = `${prefix}-no-task`;
      await query(
        `ALTER TABLE task_queue ADD CONSTRAINT identity_test_no_task
         CHECK (payload->>'source' IS DISTINCT FROM '${source}') NOT VALID`,
      );

      try {
        const res = await postItems([{ url, source, text: "no task" }, { source: "/docs/next.md", text: "next" }]);

        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          ok: true,
          upserted: 1,
          created: 1,
          updated: 0,
          unchanged: 0,
          enrichment: { enqueued: 1, docTypes: { article: 1 } },
          errors: [{ url, status: null, reason: "ingest_failed" }],
        });
      } finally {
        await query(`ALTER TABLE task_queue DROP CONSTRAINT identity_test_no_task`);
      }
      expect(await storedSources()).toEqual(["/docs/next.md"]);
      expect(await storedTexts(first)).toEqual(["next"]);
      expect(uploadRawBlob).not.toHaveBeenCalled();
    });

    it("reports no_extractable_text for a fetched PDF without text and stores nothing", async () => {
      const url = "https://example.com/scan.pdf";
      const body = await readFile(new URL("./fixtures/no-text.pdf", import.meta.url));
      mockFetchedPages([{ url, resolvedUrl: url, text: body.toString("latin1"), contentType: "application/pdf" }]);

      const res = await postItems([{ url }]);

      expect(res.json()).toMatchObject({
        created: 0,
        errors: [{ url, status: 200, reason: "no_extractable_text: application/pdf" }],
      });
      expect(await storedSources()).toEqual([]);
    });
  });

  describe("update of a stored document", () => {
    const source = "/docs/updated.md";
    const longText = ["a", "b", "c"].map((letter) => letter.repeat(1500)).join("\n");

    function ingestText(text: string, overwrite = false) {
      return ingest({ overwrite, items: [{ id: baseId, source, text }] }, first);
    }

    async function storedRows() {
      const documents = await query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(d) AS row FROM documents d WHERE collection = $1 ORDER BY identity_key`,
        [first],
      );
      const chunks = await query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(c) - 'embedding' AS row FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE d.collection = $1 ORDER BY d.identity_key, c.chunk_index`,
        [first],
      );
      const mentions = await query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(m) AS row FROM document_entity_mentions m JOIN documents d ON d.id = m.document_id
         WHERE d.collection = $1 ORDER BY m.entity_id`,
        [first],
      );
      return {
        documents: documents.rows.map(({ row }) => row),
        chunks: chunks.rows.map(({ row }) => row),
        mentions: mentions.rows.map(({ row }) => row),
      };
    }

    function submitEnrichment() {
      return submitTaskResult(randomUUID(), {
        chunkId: `${baseId}:0`,
        collection: first,
        tier2: { old: true },
        tier3: { old: true, summary_short: "short", summary_medium: "medium", summary_long: "long" },
        entities: [{ name: `${prefix}-old-entity`, type: "test" }],
      });
    }

    async function ingestEnriched(text: string) {
      await ingestText(text);
      await submitEnrichment();
      const stored = await storedRows();
      expect(stored.documents).toMatchObject([
        { summary: "medium", summary_short: "short", summary_medium: "medium", summary_long: "long" },
      ]);
      expect(stored.chunks[0]).toMatchObject({
        tier2_meta: { old: true },
        tier3_meta: { old: true },
        enriched_at: expect.any(String),
      });
      expect(stored.mentions).toHaveLength(1);
      return stored;
    }

    it("stores a changed text, checksum and metadata on the same document row without overwrite", async () => {
      await ingest({ items: [{ id: baseId, source, text: "old", metadata: { version: 1 } }] }, first);
      const before = await storedRows();

      const result = await ingest({ items: [{ source, text: "new", metadata: { version: 2 } }] }, first);

      const after = await storedRows();
      expect(result).toMatchObject({ created: 0, updated: 1, unchanged: 0 });
      expect(after.documents).toEqual([
        {
          ...before.documents[0],
          metadata: { version: 2 },
          payload_checksum: createHash("sha256").update("new").digest("hex"),
          raw_data: `\\x${Buffer.from("new").toString("hex")}`,
          updated_at: expect.any(String),
          last_seen: expect.any(String),
        },
      ]);
      expect(await storedTexts(first)).toEqual(["new"]);
    });

    it.each([false, true])("replaces all chunks and enrichment data of the old text with overwrite %s", async (overwrite) => {
      const before = await ingestEnriched(longText);
      expect(before.chunks).toHaveLength(3);

      await ingestText("short text", overwrite);

      const after = await storedRows();
      expect(after.chunks).toMatchObject([
        { chunk_index: 0, text: "short text", tier2_meta: null, tier3_meta: null, enriched_at: null },
      ]);
      expect(after.documents).toMatchObject([
        { id: before.documents[0].id, summary: null, summary_short: null, summary_medium: null, summary_long: null },
      ]);
      expect(after.mentions).toEqual([]);
    });

    it("keeps the old document and uploads no raw original if a chunk insert fails", async () => {
      const before = await ingestEnriched("old");
      vi.mocked(shouldStoreRawBlob).mockReturnValueOnce(true);
      vi.mocked(embed).mockResolvedValueOnce([Array(VECTOR_LENGTH - 1).fill(0.1)]);

      const consoleError = vi.spyOn(console, "error").mockImplementationOnce(() => {});

      const result = await ingestText("new");

      expect(result).toEqual({
        ok: true,
        upserted: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        errors: [{ url: source, status: null, reason: "ingest_failed" }],
      });
      expect(consoleError).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ message: expect.stringContaining("dimensions") }),
      );
      expect(await storedRows()).toEqual(before);
      expect(uploadRawBlob).not.toHaveBeenCalled();
    });

    it("lets a result submit with a summary wait for an update of the same document", async () => {
      await ingestText("old");
      const updater = await getPool().connect();
      try {
        await updater.query("BEGIN");
        const updated = await updater.query<{ id: string; pid: number }>(
          `UPDATE documents SET summary = NULL WHERE collection = $1 RETURNING id, pg_backend_pid() AS pid`,
          [first],
        );
        const { id, pid } = updated.rows[0];
        const outcome = submitEnrichment().then(
          () => "submitted",
          (error: Error) => error.message,
        );
        await vi.waitFor(async () => {
          const waiting = await query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid]);
          expect(waiting.rowCount).toBe(1);
        });

        await updater.query(`DELETE FROM chunks WHERE document_id = $1`, [id]);
        await updater.query("COMMIT");

        expect(await outcome).toBe("submitted");
      } finally {
        await updater.query("ROLLBACK");
        updater.release();
      }
      expect((await storedRows()).documents).toMatchObject([{ summary: "medium" }]);
    });

    it("reports a new source with the id of another document as failed and keeps that document", async () => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      await ingestText("first text");
      const before = await storedRows();
      const app = buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/ingest",
        payload: { collection: first, items: [{ id: baseId, source: "/docs/other.md", text: "other text" }] },
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ok: true,
        created: 0,
        updated: 0,
        errors: [{ url: "/docs/other.md", status: null, reason: "ingest_failed" }],
      });
      expect(await storedRows()).toEqual(before);
    });

    it("writes unchanged bytes again with overwrite and reports an update", async () => {
      const before = await ingestEnriched("same");

      const result = await ingestText("same", true);

      const after = await storedRows();
      expect(result).toMatchObject({ upserted: 1, created: 0, updated: 1, unchanged: 0 });
      expect(after.documents[0].id).toBe(before.documents[0].id);
      expect(after.chunks).toHaveLength(1);
      expect(after.chunks[0].id).not.toBe(before.chunks[0].id);
      expect(after.chunks[0].text).toBe("same");
    });

    it("writes nothing for unchanged bytes without overwrite", async () => {
      const before = await ingestEnriched("same");

      const result = await ingestText("same");

      expect(result).toMatchObject({ upserted: 0, created: 0, updated: 0, unchanged: 1 });
      expect(await storedRows()).toEqual(before);
    });

    it("POST /ingest counts created, updated and unchanged documents", async () => {
      const unchanged = { source: "/docs/unchanged.md", text: "same" };
      await ingest({ items: [{ source, text: "old" }, unchanged] }, first);
      const app = buildApp();

      const res = await app.inject({
        method: "POST",
        url: "/ingest",
        payload: {
          collection: first,
          items: [{ source: "/docs/created.md", text: "new" }, { source, text: longText }, unchanged],
        },
      });
      await app.close();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, upserted: 4, created: 1, updated: 1, unchanged: 1 });
      expect(res.json()).not.toHaveProperty("skipped");
    });
  });
});
