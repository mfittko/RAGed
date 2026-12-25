import { describe, it, expect, afterAll } from "vitest";
import { getPool, query, runMigrations, closePool } from "./db.js";
import { formatVector } from "./pg-helpers.js";

// No fallback URL: runMigrations() would change the schema of whatever database answers.
describe.skipIf(!process.env.DATABASE_URL)("db module (requires DATABASE_URL)", () => {
  afterAll(async () => {
    await closePool();
  });

  it("getPool returns a pool instance", () => {
    const pool = getPool();
    expect(pool).toBeDefined();
  });

  it("query executes a simple SELECT", async () => {
    const result = await query("SELECT 1 as value");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].value).toBe(1);
  });

  it("runMigrations creates schema_migrations table", async () => {
    await runMigrations();
    const result = await query("SELECT version FROM schema_migrations");
    expect(result.rows.length).toBeGreaterThanOrEqual(0);
  });

  it("runMigrations is idempotent", async () => {
    await runMigrations();
    const beforeCount = await query("SELECT COUNT(*) as count FROM schema_migrations");
    await runMigrations();
    const afterCount = await query("SELECT COUNT(*) as count FROM schema_migrations");
    // Should not create duplicate migration entries
    expect(afterCount.rows[0].count).toBe(beforeCount.rows[0].count);
  });

  it("chunks.embedding stores a 768-dimension vector that a cosine query returns", async () => {
    await runMigrations();
    const vector = formatVector(Array(768).fill(0.1));
    const doc = await query<{ id: string }>(
      "INSERT INTO documents (identity_key, source) VALUES (gen_random_uuid()::text, 'db.test.ts') RETURNING id",
    );
    const documentId = doc.rows[0].id;

    try {
      await query(
        "INSERT INTO chunks (document_id, chunk_index, text, embedding) VALUES ($1, 0, 'hello', $2::vector)",
        [documentId, vector],
      );
      const result = await query<{ document_id: string; distance: number }>(
        `SELECT document_id, embedding <=> $2::vector AS distance
         FROM chunks WHERE document_id = $1
         ORDER BY embedding <=> $2::vector LIMIT 1`,
        [documentId, vector],
      );

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].distance).toBeCloseTo(0);
    } finally {
      await query("DELETE FROM documents WHERE id = $1", [documentId]);
    }
  });
});
