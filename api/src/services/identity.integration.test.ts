import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, query, runMigrations } from "../db.js";
import { buildApp } from "../server.js";
import { getEnrichmentStatus } from "./enrichment.js";
import { ingest } from "./ingest.js";
import { claimTask, failTask, submitTaskResult } from "./internal.js";
import { fetchUrls } from "./url-fetch.js";

// Must match the length of chunks.embedding.
const VECTOR_LENGTH = 1536;

vi.mock("../embeddings.js", () => ({
  embed: vi.fn(async (texts: string[]) => texts.map(() => Array(VECTOR_LENGTH).fill(0.1))),
}));

vi.mock("./url-fetch.js", () => ({ fetchUrls: vi.fn() }));

function mockFetchedPages(pages: Array<{ url: string; resolvedUrl: string; text: string }>): void {
  vi.mocked(fetchUrls).mockResolvedValueOnce({
    results: new Map(
      pages.map(({ url, resolvedUrl, text }) => [
        url,
        {
          url,
          resolvedUrl,
          contentType: "text/plain",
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
    await closePool();
  });

  it.each(["id", "utm_source"])("stores two URL items that differ only in the %s parameter", async (parameter) => {
    const urls = [`https://example.com/page?${parameter}=1`, `https://example.com/page?${parameter}=2`];
    mockFetchedPages(urls.map((url, index) => ({ url, resolvedUrl: url, text: `page ${index + 1}` })));

    const result = await ingest({ items: urls.map((url) => ({ url })) }, first);

    expect(result.skipped).toBe(0);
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
      expect(result.skipped).toBe(0);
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
});
