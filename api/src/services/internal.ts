// Internal endpoints for worker communication
// These endpoints allow the worker to claim tasks and submit results

import { getPool } from "../db.js";

/**
 * Type-safe non-empty string extraction
 */
function getNonEmptyString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return null;
}

/**
 * Remove summary fields from tier3 metadata
 */
function removeTier3SummaryFields(tier3: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!tier3) return undefined;

  const { summary, summary_short, summary_medium, summary_long, ...rest } = tier3;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export interface TaskClaimRequest {
  workerId?: string;
  leaseDuration?: number; // seconds
}

export interface TaskClaimResult {
  task?: {
    id: string;
    payload: Record<string, unknown>;
    attempt: number;
  };
  chunks?: Array<{
    chunkIndex: number;
    text: string;
  }>;
}

export interface TaskResultRequest {
  chunkId: string;
  collection: string;
  tier2?: Record<string, unknown>;
  tier3?: Record<string, unknown>;
  entities?: Array<{
    name: string;
    type: string;
    description?: string;
  }>;
  relationships?: Array<{
    source: string;
    target: string;
    type: string;
    description?: string;
  }>;
  summary?: string;
}

export interface TaskFailRequest {
  error: string;
}

/**
 * Claim next available task from the queue using SKIP LOCKED
 */
export async function claimTask(request: TaskClaimRequest): Promise<TaskClaimResult> {
  const pool = getPool();
  const workerId = request.workerId || "unknown";
  const leaseDuration = request.leaseDuration || 300; // 5 minutes default

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Dequeue next task with SKIP LOCKED (PostgreSQL 9.5+)
    const result = await client.query<{
      id: string;
      payload: Record<string, unknown>;
      attempt: number;
    }>(
      `UPDATE task_queue
       SET status = 'processing',
           leased_by = $1,
           lease_expires_at = now() + interval '1 second' * $2,
           started_at = now(),
           attempt = attempt + 1
       WHERE id = (
         SELECT id
         FROM task_queue
         WHERE queue = 'enrichment'
           AND status = 'pending'
           AND run_after <= now()
         ORDER BY run_after, created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, payload, attempt`,
      [workerId, leaseDuration]
    );

    if (result.rows.length === 0) {
      await client.query("COMMIT");
      return {}; // No tasks available
    }

    const task = result.rows[0];
    const payload = task.payload as any;

    // Fetch chunk texts for the entire document
    const chunksResult = await client.query<{ chunk_index: number; text: string }>(
      `SELECT c.chunk_index, c.text
       FROM chunks c
       JOIN documents d ON c.document_id = d.id
       WHERE d.base_id = $1 AND d.collection = $2
       ORDER BY c.chunk_index`,
      [payload.baseId, payload.collection]
    );

    await client.query("COMMIT");

    return {
      task: {
        id: task.id,
        payload: task.payload,
        attempt: task.attempt,
      },
      chunks: chunksResult.rows.map((r) => ({
        chunkIndex: r.chunk_index,
        text: r.text,
      })),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Submit enrichment results - writes all data in one transaction
 */
export async function submitTaskResult(taskId: string, result: TaskResultRequest): Promise<void> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Parse chunkId to get document base_id and chunk_index
    const separatorIndex = result.chunkId.lastIndexOf(":");
    if (separatorIndex <= 0 || separatorIndex === result.chunkId.length - 1) {
      throw new Error(`Invalid chunkId format: ${result.chunkId}`);
    }
    const baseId = result.chunkId.slice(0, separatorIndex);
    const chunkIndex = parseInt(result.chunkId.slice(separatorIndex + 1), 10);
    
    if (isNaN(chunkIndex) || chunkIndex < 0) {
      throw new Error(`Invalid chunk index in chunkId: ${result.chunkId}`);
    }

    // Extract summaries from tier3 and result
    const summaryShort = getNonEmptyString(result.tier3?.summary_short);
    const summaryLong = getNonEmptyString(result.tier3?.summary_long);
    const summaryMedium = getNonEmptyString(result.tier3?.summary_medium)
      ?? getNonEmptyString(result.summary)
      ?? getNonEmptyString(result.tier3?.summary);

    // Remove summary fields from tier3
    const tier3WithoutSummaries = removeTier3SummaryFields(result.tier3);

    // Lock the document before its chunk, in the same order as ingest, so the two cannot deadlock
    const docResult = await client.query<{ id: string }>(
      `SELECT id FROM documents WHERE base_id = $1 AND collection = $2 FOR NO KEY UPDATE`,
      [baseId, result.collection]
    );

    if (docResult.rows.length === 0) {
      throw new Error(`Document not found for baseId: ${baseId}`);
    }

    const documentId = docResult.rows[0].id;

    // Update chunk with enrichment results (without summaries)
    await client.query(
      `UPDATE chunks c
       SET enrichment_status = 'enriched',
           enriched_at = now(),
           tier2_meta = $1,
           tier3_meta = (
             COALESCE(c.tier3_meta, '{}'::jsonb)
             - 'summary'
             - 'summary_short'
             - 'summary_medium'
             - 'summary_long'
             - '_error'
           ) || $2::jsonb
       FROM documents d
       WHERE c.document_id = d.id
         AND d.base_id = $3
         AND d.collection = $4
         AND c.chunk_index = $5`,
      [
        result.tier2 ? JSON.stringify(result.tier2) : null,
        tier3WithoutSummaries ? JSON.stringify(tier3WithoutSummaries) : '{}',
        baseId,
        result.collection,
        chunkIndex,
      ]
    );

    // Update document summaries if any are provided
    if (summaryShort || summaryMedium || summaryLong) {
      await client.query(
        `UPDATE documents SET
          summary_short = COALESCE($1, summary_short),
          summary_medium = COALESCE($2, summary_medium),
          summary_long = COALESCE($3, summary_long),
          summary = COALESCE($2, summary_medium, summary)
        WHERE base_id = $4 AND collection = $5`,
        [summaryShort, summaryMedium, summaryLong, baseId, result.collection]
      );
    }

    // Batch upsert entities
    if (result.entities && result.entities.length > 0) {
      const entityValues: string[] = [];
      const entityParams: unknown[] = [];
      let paramIndex = 1;

      for (const entity of result.entities) {
        entityValues.push(
          `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2})`
        );
        entityParams.push(entity.name, entity.type, entity.description || null);
        paramIndex += 3;
      }

      await client.query(
        `INSERT INTO entities (name, type, description)
         VALUES ${entityValues.join(", ")}
         ON CONFLICT (name) DO UPDATE
         SET type = COALESCE(EXCLUDED.type, entities.type),
             description = COALESCE(EXCLUDED.description, entities.description),
             mention_count = entities.mention_count + 1,
             last_seen = now()`,
        entityParams
      );

      // Batch create document-entity mentions
      const mentionValues: string[] = [];
      const mentionParams: unknown[] = [documentId];
      paramIndex = 2; // $1 is documentId

      for (const entity of result.entities) {
        mentionValues.push(`($${paramIndex})`);
        mentionParams.push(entity.name);
        paramIndex++;
      }

      await client.query(
        `INSERT INTO document_entity_mentions (document_id, entity_id, mention_count)
         SELECT $1, e.id, 1
         FROM (VALUES ${mentionValues.join(", ")}) AS names(name)
         JOIN entities e ON e.name = names.name
         ON CONFLICT (document_id, entity_id) DO UPDATE
         SET mention_count = document_entity_mentions.mention_count + 1`,
        mentionParams
      );
    }

    // Batch upsert relationships
    if (result.relationships && result.relationships.length > 0) {
      const relValues: string[] = [];
      const relParams: unknown[] = [];
      let paramIndex = 1;

      for (const rel of result.relationships) {
        relValues.push(
          `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3})`
        );
        relParams.push(rel.source, rel.target, rel.type, rel.description || null);
        paramIndex += 4;
      }

      await client.query(
        `INSERT INTO entity_relationships (source_id, target_id, relationship_type, description)
         SELECT 
           source_entity.id,
           target_entity.id,
           rels.relationship_type,
           rels.description
         FROM (VALUES ${relValues.join(", ")}) AS rels(source_name, target_name, relationship_type, description)
         JOIN entities AS source_entity ON source_entity.name = rels.source_name
         JOIN entities AS target_entity ON target_entity.name = rels.target_name
         ON CONFLICT (source_id, target_id, relationship_type) DO UPDATE
         SET description = COALESCE(EXCLUDED.description, entity_relationships.description)`,
        relParams
      );
    }

    // Mark task as completed
    await client.query(
      `UPDATE task_queue
       SET status = 'completed',
           completed_at = now()
       WHERE id = $1`,
      [taskId]
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Mark task as failed with retry/dead-letter logic
 */
export async function failTask(taskId: string, failRequest: TaskFailRequest): Promise<void> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Get current task state and payload
    const taskResult = await client.query<{
      attempt: number;
      max_attempts: number;
      payload: Record<string, unknown>;
    }>(
      `SELECT attempt, max_attempts, payload FROM task_queue WHERE id = $1`,
      [taskId]
    );

    if (taskResult.rows.length === 0) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const { attempt, max_attempts, payload } = taskResult.rows[0];
    const isFinal = attempt >= max_attempts;

    // Extract chunk index from payload
    let chunkIndex: number | null = null;
    if (typeof payload.chunkIndex === "number") {
      chunkIndex = payload.chunkIndex;
    } else if (typeof payload.chunkId === "string") {
      // Parse from chunkId format "base-id:N"
      const lastColonIndex = payload.chunkId.lastIndexOf(":");
      if (lastColonIndex > 0 && lastColonIndex < payload.chunkId.length - 1) {
        const parsedIndex = parseInt(payload.chunkId.slice(lastColonIndex + 1), 10);
        if (!isNaN(parsedIndex) && parsedIndex >= 0) {
          chunkIndex = parsedIndex;
        }
      }
    }

    // Record error metadata in chunk tier3_meta if we have the necessary info
    if (payload.baseId && payload.collection && chunkIndex !== null) {
      await client.query(
        `UPDATE chunks c SET
          enrichment_status = 'failed',
          tier3_meta = COALESCE(c.tier3_meta, '{}'::jsonb) || jsonb_build_object(
            '_error', jsonb_build_object(
              'message', $4::text,
              'taskId', $5::text,
              'attempt', $6::int,
              'maxAttempts', $7::int,
              'final', $8::boolean,
              'failedAt', now()::text,
              'chunkIndex', $3::int
            )
          )
        FROM documents d
        WHERE c.document_id = d.id
          AND d.base_id = $1
          AND d.collection = $2
          AND c.chunk_index = $3`,
        [
          payload.baseId,
          payload.collection,
          chunkIndex,
          failRequest.error,
          taskId,
          attempt,
          max_attempts,
          isFinal,
        ]
      );
    }

    if (isFinal) {
      // Move to dead-letter (dead status)
      await client.query(
        `UPDATE task_queue
         SET status = 'dead',
             error = $1,
             completed_at = now()
         WHERE id = $2`,
        [failRequest.error, taskId]
      );
    } else {
      // Retry with 60-second delay
      await client.query(
        `UPDATE task_queue
         SET status = 'pending',
             error = $1,
             run_after = now() + interval '60 seconds',
             leased_by = NULL,
             lease_expires_at = NULL
         WHERE id = $2`,
        [failRequest.error, taskId]
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Recover stale tasks with expired leases (watchdog)
 */
export async function recoverStaleTasks(): Promise<{ recovered: number }> {
  const pool = getPool();

  const result = await pool.query<{ count: number }>(
    `UPDATE task_queue
     SET status = 'pending',
         leased_by = NULL,
         lease_expires_at = NULL,
         run_after = now()
     WHERE queue = 'enrichment'
       AND status = 'processing'
       AND lease_expires_at < now()
     RETURNING id`
  );

  return { recovered: result.rowCount || 0 };
}
