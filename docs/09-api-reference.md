# API Reference

HTTP API for the raged service.

**Base URL:** `http://localhost:8080` (local) or your Ingress hostname (remote)

## Authentication

When `RAGED_API_TOKEN` is set, all endpoints except `GET /healthz` require:

```
Authorization: Bearer <token>
```

## Rate limiting

The API accepts `RATE_LIMIT_MAX` requests per minute from each client address. The default is 100. The API refuses further requests with status `429` until the minute ends. Each API replica keeps its own count.

These routes are exempt:

- `GET /healthz`
- The [internal worker endpoints](#internal-worker-endpoints)

The API counts by the client address that it sees. Behind a proxy, this is the proxy address, so all clients share one limit. Set `TRUST_PROXY=true` to count by the address that the proxy forwards. Use this only if the proxy replaces the `X-Forwarded-For` header that the client sends and clients cannot reach the API directly. Otherwise a client can send a false address and avoid the limit.

The CLI command `ingest` counts each file and URL that the API refuses with `429` as failed. Before a bulk ingest that needs more requests per minute than the limit, set a higher `RATE_LIMIT_MAX` on the API.

## Endpoints

### GET /healthz

Liveness endpoint. Always unauthenticated.

```json
{ "ok": true }
```

---

### POST /ingest

Ingest items by text or URL fetch.

**Request:**
```json
{
  "collection": "docs",
  "enrich": true,
  "items": [
    {
      "id": "my-repo:src/auth.ts",
      "text": "...",
      "source": "https://github.com/org/repo/blob/main/src/auth.ts",
      "docType": "code",
      "metadata": {
        "repoId": "my-repo",
        "path": "src/auth.ts",
        "lang": "ts"
      }
    }
  ]
}
```

**URL-based item:**
```json
{
  "items": [
    {
      "url": "https://example.com/article"
    }
  ]
}
```

- `collection` defaults to `docs`
- `items` is required (`1..1000`)
- Each item must provide `text` or `url`
- If `text` is used without `url`, `source` is required
- A request can contain at most 50 items with a `url`
- The API stores each document separately. A document that fails does not stop the other documents. See [Failed documents](#failed-documents)
- `overwrite` defaults to `false`. See [Update of a stored document](#update-of-a-stored-document)
- `id` is unique within a collection. The same `id` can be used in several collections. If a new source sends an `id` that another document of the collection has, the item fails with the reason `ingest_failed` and that document stays unchanged

**Document identity:**

The API stores one document per identity key and collection. It derives the key as follows:

- The key comes from `source`. If the item has no `source`, the key comes from the requested `url`. A redirect does not change the key.
- If the value is a URL, the key is the full normalized URL, including query and fragment. The case of an HTTP or HTTPS host, a default port, the user name and the password do not change the key.
- Any other value, for example an absolute path that starts with `/`, is its own key.

Every query parameter is part of the identity, including tracking parameters. Two URLs that differ only in `utm_source` become two documents. To get one document, remove the parameter from the URL or send a fixed `source`.

#### Update of a stored document

The API compares the checksum of the item with the checksum of the stored document. If the item has a non-empty `rawData`, the checksum covers `rawData`. Otherwise it covers `text`. For an item that the API fetches from a `url`, `rawData` is the fetched response body.

- If the checksum differs, the API replaces the text, the metadata and all chunks. The document keeps its `id`.
- If the checksum is the same, the API writes nothing. This also applies if only the metadata differs.
- With `"overwrite": true`, the API also writes unchanged documents again.

Each update removes the enrichment data of the document: the summaries, the tier 2 and tier 3 metadata and the entity mentions. This includes unchanged documents that `overwrite` writes again. The data returns only after enrichment runs again. If enrichment is enabled for the request, the API stores a document and its enrichment tasks together.

**Response (example):**
```json
{
  "ok": true,
  "upserted": 12,
  "created": 1,
  "updated": 2,
  "unchanged": 3,
  "fetched": 1,
  "errors": [
    {
      "url": "/docs/broken.md",
      "status": null,
      "reason": "ingest_failed"
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `upserted` | Number of written chunks |
| `created` | Number of new documents |
| `updated` | Number of stored documents that the API wrote again |
| `unchanged` | Number of documents that the API did not write, because their content is unchanged |
| `errors` | Failed documents, for text items and for URL items. The field is absent if no document failed |

The counts `upserted`, `created`, `updated`, `unchanged` and `enrichment` do not include failed documents.

#### Failed documents

The status is `200` and `ok` is `true` also when some or all documents fail. Check `errors` after each request. Each entry has these fields:

| Field | Description |
|-------|-------------|
| `url` | The `url` of the item, or its `source` if it has no `url` |
| `status` | HTTP status of the fetched page, or `null` |
| `reason` | Reason code. Some reasons have a detail after a colon |

| Reason | Cause |
|--------|-------|
| `ingest_failed` | The API could not embed or store the document. A new document is not stored, and an existing document stays unchanged. The server log contains the original error |
| `no_extractable_text: <type>` | The fetched content has no text, for example a scanned PDF |
| `missing_text: <detail>` | The text contains only null bytes, or only null bytes and white space. Text of only white space fails the schema validation with status `400` |
| `invalid_metadata: <detail>` | The API cannot process the `metadata` of the item, for example because it is nested deeper than 64 levels |

For the reasons of a failed fetch, see [URL Ingestion Failures](06-troubleshooting.md#url-ingestion-failures).

If a URL that several items of the request use cannot be fetched, `errors` has one entry for all of them.

A request that fails the schema validation gets status `400`, and the API stores none of its documents. An error outside the processing of a single document, for example a lost database connection, fails the request with status `500`. Documents that the API stored before that error stay stored.

---

### POST /query

Semantic search over chunks with multi-strategy routing.

**Request:**
```json
{
  "collection": "docs",
  "query": "authentication flow",
  "topK": 8,
  "minScore": 0.5,
  "filter": {
    "repoId": "my-repo",
    "lang": "ts",
    "path": "src/"
  },
  "strategy": "graph"
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `collection` | string | `docs` | Collection to search |
| `query` | string | _(none)_ | Natural-language query text (required for semantic, graph, hybrid) |
| `topK` | number | `8` | Number of results (`1..100`) |
| `minScore` | number | _(auto)_ | Minimum cosine similarity (`0..1`); auto-derived from query term count when omitted |
| `filter` | object | _(none)_ | Allowed keys mapped to chunk columns (`chunkIndex`, `docType`, `repoId`, `repoUrl`, `path`, `lang`, `itemUrl`, `enrichmentStatus`) |
| `graphExpand` | boolean | `false` | Deprecated. Use `strategy: "graph"` instead |
| `strategy` | enum | _(auto)_ | Force a strategy: `semantic`, `metadata`, `graph`, `hybrid` |

**Response (example):**
```json
{
  "ok": true,
  "results": [
    {
      "id": "my-repo:src/auth.ts:0",
      "score": 0.82,
      "source": "https://github.com/org/repo/blob/main/src/auth.ts",
      "text": "...",
      "payload": {
        "chunkIndex": 0,
        "baseId": "my-repo:src/auth.ts",
        "docType": "code",
        "repoId": "my-repo",
        "path": "src/auth.ts",
        "lang": "ts",
        "tier1Meta": {},
        "tier2Meta": null,
        "tier3Meta": null,
        "docSummary": null,
        "docSummaryShort": null,
        "docSummaryMedium": null,
        "docSummaryLong": null,
        "payloadChecksum": "..."
      }
    }
  ],
  "graph": {
    "entities": [
      { "name": "AuthService", "type": "class", "depth": 0, "isSeed": true }
    ],
    "relationships": [
      { "source": "AuthService", "target": "JWT", "type": "uses" }
    ],
    "paths": [],
    "documents": [
      { "documentId": "abc123", "source": "src/auth.ts", "entityName": "AuthService", "mentionCount": 3 }
    ],
    "meta": {
      "entityCount": 1,
      "capped": false,
      "timedOut": false,
      "warnings": [],
      "seedEntities": ["abc123"],
      "seedSource": "results",
      "maxDepthUsed": 2,
      "entityCap": 50,
      "timeLimitMs": 3000
    }
  },
  "routing": {
    "strategy": "graph",
    "method": "explicit",
    "confidence": 1.0,
    "durationMs": 12
  }
}
```

#### Response fields

**Top-level envelope:**

| Field | Type | Presence | Description |
|-------|------|----------|-------------|
| `ok` | `true` | always | Success indicator |
| `results` | `QueryResultItem[]` | always | Ranked result items |
| `graph` | `GraphResult` | when strategy is `graph` or `hybrid`, or when `graphExpand` / `graph` params are provided | Entity graph data |
| `routing` | `RoutingDecision` | always | How the strategy was selected |

**`results[].` per-item fields:**

| Field | Type | Description |
|-------|------|-------------|
| `id` | string/number | `"baseId:chunkIndex"` or arbitrary string |
| `score` | number (0–1) | Cosine similarity; `1.0` for metadata-only results |
| `source` | string? | Source URL or path |
| `text` | string? | Chunk text; absent for metadata-only results |
| `payload` | object? | Enrichment metadata (unchanged shape) |

**`routing.` fields:**

| Field | Type | Description |
|-------|------|-------------|
| `strategy` | enum | `metadata \| graph \| semantic \| hybrid` |
| `method` | enum | `explicit \| rule \| llm \| rule_fallback \| default` |
| `confidence` | 0–1 | Classification confidence |
| `rule` | string? | Matched rule name |
| `durationMs` | number | Router wall-clock time (ms) |

**`graph.meta.` fields:**

| Field | Type | Description |
|-------|------|-------------|
| `entityCount` | number | Total entities in the traversal result |
| `capped` | boolean | Whether the entity cap was reached |
| `timedOut` | boolean | Whether traversal hit the time limit |
| `warnings` | string[] | Any non-fatal warnings from graph traversal |
| `seedEntities` | string[] | IDs of the seed entities used to start traversal |
| `seedSource` | string | How seeds were chosen (`results` or `explicit`) |
| `maxDepthUsed` | number | Maximum graph depth actually traversed |
| `entityCap` | number | Maximum number of entities allowed in this traversal |
| `timeLimitMs` | number | Wall-clock time limit (ms) configured for this traversal |

> **Note:** Additional implementation-specific `graph.meta` fields may be returned; clients should ignore unknown keys for forward compatibility.

> **Note:** When the router selects `metadata` strategy, `score` is always `1.0`. Result items may include a `text` field (for example, containing chunk text), but clients should not rely on its absence and should not use `score` for relevance ranking in this strategy.

---

### POST /query/download-first

Runs `/query`, resolves the first result document, and returns a downloadable file.

- Uses `documents.raw_data` when present
- Falls back to blob-store by `documents.raw_key` when present
- Returns `404` when query has no result, result has no `baseId`, document not found, or no raw payload exists
- Returns `502` when blob-store retrieval fails

**Request body:** same as `/query` except `graphExpand` is not accepted.

---

### POST /query/fulltext-first

Runs `/query`, resolves the first result document, fetches all chunks for that document, and returns concatenated plain text.

- Content-Type: `text/plain; charset=utf-8`
- Returns `404` for no query results or no chunks for the selected document

**Request body:** same as `/query/download-first`.

---

### GET /collections

Returns collection-level overview.

**Response:**
```json
{
  "ok": true,
  "collections": [
    {
      "collection": "docs",
      "documentCount": 5,
      "chunkCount": 20,
      "enrichedChunkCount": 15,
      "lastSeenAt": "2026-02-20T00:00:00.000Z"
    }
  ]
}
```

---

### GET /enrichment/status/:baseId

Returns enrichment status for all chunks of one document.

**Request example:**
```
GET /enrichment/status/my-repo:src/auth.ts?collection=docs
```

**Response fields:**
- `status`: `enriched | processing | pending | failed | none | mixed`
- `chunks`: per-status counts
- `extractedAt`: latest `enriched_at` timestamp when available
- `metadata.tier2`, `metadata.tier3`: latest enriched metadata snapshot
- `metadata.error`: extracted from `tier3_meta._error` for failed status, including `chunkIndex` when present

---

### GET /enrichment/stats

Returns queue and chunk totals, optionally filtered.

**Query params:**
- `collection` (default `docs`)
- `filter` (text filter)

**Response:**
```json
{
  "queue": {
    "pending": 10,
    "processing": 2,
    "deadLetter": 1
  },
  "totals": {
    "enriched": 150,
    "failed": 2,
    "pending": 10,
    "processing": 2,
    "none": 36
  }
}
```

Filter behavior uses full-text + ILIKE fallback. Invalid `websearch_to_tsquery` input automatically retries with ILIKE-only logic.

---

### POST /enrichment/enqueue

Enqueues enrichment tasks for chunks in a collection.

**Request:**
```json
{
  "collection": "docs",
  "force": false,
  "filter": "authentication OR auth"
}
```

- `force=false` skips already enriched chunks
- Optional `filter` scopes candidate chunks using full-text + ILIKE fallback

**Response:**
```json
{
  "ok": true,
  "enqueued": 25
}
```

---

### POST /enrichment/clear

Deletes queued enrichment tasks from `task_queue`.

**Request:**
```json
{
  "collection": "docs",
  "filter": "my-repo"
}
```

- Deletes only statuses: `pending`, `processing`, `dead`
- Does not delete completed/other statuses
- Optional `filter` supports full-text + ILIKE fallback

**Response:**
```json
{
  "ok": true,
  "cleared": 10
}
```

---

### GET /graph/entity/:name

Returns one entity with related connections and documents.

**Request example:**
```
GET /graph/entity/AuthService?limit=100
```

---

## Internal worker endpoints

Used by the enrichment worker:

- `POST /internal/tasks/claim`
- `POST /internal/tasks/:id/result`
- `POST /internal/tasks/:id/fail`
- `POST /internal/tasks/recover-stale`

These endpoints are authenticated like all non-`/healthz` routes.

