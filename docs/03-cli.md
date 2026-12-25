# CLI (raged)

Command-line tool for indexing Git repositories, ingesting arbitrary files, and querying the RAG API.

## Build

```bash
cd cli
npm install
npm run build
```

## Commands

### index

Clone a Git repository, scan for text files, and ingest them into the RAG API.

```bash
node dist/index.js index --repo <git-url> [options]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--repo` | _(required)_ | Git URL to clone. Credentials in an `http` or `https` URL are used only for the clone |
| `--api` | `http://localhost:8080` | RAG API URL |
| `--collection` | `docs` | Collection name |
| `--branch` | _(default branch)_ | Git branch to clone |
| `--repoId` | _(repo URL without credentials)_ | Stable identifier for this repo |
| `--token` | _(env `RAGED_API_TOKEN`)_ | Bearer token for auth |
| `--include` | _(all)_ | Only index files matching this path prefix |
| `--exclude` | _(none)_ | Skip files matching this path prefix |
| `--maxFiles` | `4000` | Maximum files to process |
| `--maxBytes` | `500000` | Maximum file size in bytes |
| `--keep` | `false` | Keep the cloned temp directory |
| `--enrich` | `true` | Enable async enrichment |
| `--no-enrich` | - | Disable async enrichment |
| `--doc-type` | _(auto-detect)_ | Override document type detection |

The command ends with the counts and the exit code that [Result and exit code](#result-and-exit-code) describes. It leaves out empty and unreadable files without a message. If the API refuses a batch, the command stops with a non-zero exit code.

**Credentials in the repository URL:**
- `--keep` keeps the credentials in `.git/config` of the temporary folder.
- Earlier versions of the CLI stored the credentials with each document. A new run does not clean these documents. Revoke a token that was stored.

### query

Search the RAG API for relevant chunks.

```bash
node dist/index.js query --q "<search text>" [options]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--q` / `--query` | _(required)_ | Search query text |
| `--api` | `http://localhost:8080` | RAG API URL |
| `--collection` | `docs` | Collection name |
| `--topK` | `8` | Number of results to return |
| `--repoId` | _(none)_ | Filter by repository ID |
| `--pathPrefix` | _(none)_ | Filter by file path prefix |
| `--lang` | _(none)_ | Filter by language |
| `--since` | _(none)_ | Temporal lower bound for ingestedAt (today, yesterday, `<N>d`, `<N>y`, or ISO 8601) |
| `--until` | _(none)_ | Temporal upper bound for ingestedAt (today, yesterday, `<N>d`, `<N>y`, or ISO 8601) |
| `--filterField` | _(none)_ | Structured filter condition (repeatable). Format: `field:op:value` or `field:op` |
| `--filterCombine` | `and` | How to join `--filterField` conditions (`and` or `or`) |
| `--strategy` | _(auto)_ | Force query strategy: `semantic`, `metadata`, `graph`, `hybrid` |
| `--verbose` | `false` | Always print routing decision and timing for all results |
| `--token` | _(env `RAGED_API_TOKEN`)_ | Bearer token for auth |

### Strategy-aware output

By default, raged routes each query automatically. You can force a specific strategy with `--strategy` or inspect routing with `--verbose`.

**Routing line** (shown when strategy ≠ `semantic`, or always with `--verbose`):
```
routing: <strategy>  (<method>, <durationMs>ms)
```

**Output per strategy:**

| Strategy | Score | Text shown | Extras |
|----------|-------|------------|--------|
| `semantic` | cosine similarity | snippet (280 chars) | routing line only with `--verbose` |
| `metadata` | `1.00` | `filter match: field=val …` | routing line always shown |
| `graph` | cosine similarity | snippet | routing line + graph documents section |
| `hybrid` | blended score | snippet | routing line + graph documents section |

**Semantic result (default):**
```
#1  score=0.82
collection: docs
source: src/auth.ts
Handles authentication via JWT tokens...
```

**Semantic result with `--verbose`:**
```
#1  score=0.82
collection: docs
source: src/auth.ts
routing: semantic  (rule, 8ms)
Handles authentication via JWT tokens...
```

**Metadata result:**
```
#1  score=1.00
collection: docs
source: src/auth.ts
routing: metadata  (rule, 3ms)
filter match: lang=ts, docType=code
```

**Graph result:**
```
#1  score=0.78
collection: docs
source: src/auth.ts
routing: graph  (rule, 11ms)
Handles authentication via JWT tokens...

--- graph documents (2) ---
[G1]  src/auth.ts
[G2]  src/auth.test.ts
```

### ingest

Ingest arbitrary files (PDFs, images, text, Slack exports) or URLs into the RAG API.

```bash
node dist/index.js ingest --file <path> [options]
node dist/index.js ingest --dir <path> [options]
node dist/index.js ingest --url <url> [options]
node dist/index.js ingest --urls-file <path> [options]
```

Use exactly one of `--file`, `--dir`, `--url` and `--urls-file`.

| Flag | Default | Description |
|------|---------|-------------|
| `--file` | - | Single file to ingest |
| `--dir` | - | Directory to ingest |
| `--url` | - | URL that the API fetches and ingests |
| `--urls-file` | - | File with one URL per line. Empty lines and lines that start with `#` are ignored |
| `--url-check` | `false` | Check each URL for meaningful content before the ingest. Requires `OPENAI_API_KEY` |
| `--url-check-model` | `gpt-4o-mini` | OpenAI model for `--url-check` |
| `--batchSize` | `10` | Number of files or URLs in one request. A request never contains more than 50 URLs, also with a larger value |
| `--api` | `http://localhost:8080` | RAG API URL |
| `--collection` | `docs` | Collection name |
| `--token` | _(env `RAGED_API_TOKEN`)_ | Bearer token for auth |
| `--maxFiles` | `4000` | Maximum files to process from directory |
| `--enrich` | `true` | Enable async enrichment |
| `--no-enrich` | - | Disable async enrichment |
| `--doc-type` | _(auto-detect)_ | Override document type (`code`, `text`, `pdf`, `image`, `slack`) |

**Supported file types:**
- **Text/Code**: `.md`, `.txt`, `.ts`, `.js`, `.py`, `.go`, etc. — read as UTF-8
- **PDFs**: `.pdf` — extracted text via pdf-parse with metadata (title, author, pageCount)
- **Images**: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` — base64-encoded with EXIF metadata
- **Slack exports**: JSON files in Slack export format

**File identity:**
- With `--file` and with `--dir`, `source` is the absolute path of the file. It identifies the document in its collection. See [Document identity](09-api-reference.md#post-ingest).
- A moved folder or another checkout creates new documents. The old documents stay.
- `query --pathPrefix` uses the path relative to the `--dir` folder. Files ingested with `--file` have no such path.
- `enrich --filter` also searches `source`, so it matches the names of parent folders. With `--clear`, such a match removes queued tasks.

#### Result and exit code

`ingest` and `index` print each failed document with its reason and end with this line:

```
[rag-index] Done. created=<n> updated=<n> unchanged=<n> failed=<n>
```

The first three counts are the sums of the [response fields](09-api-reference.md#post-ingest) over all requests. If `failed` is above 0, the exit code is 1, also when other documents were stored. Otherwise the exit code is 0.

If a document failed with the reason `ingest_failed` or `no_extractable_text`, both commands print a hint with the next step directly above the final line. Each hint appears once for each run. See [Troubleshooting](06-troubleshooting.md#documents-missing-after-an-ingest).

For both commands, `failed` includes each entry of `errors` in a response. For `ingest`, it also includes:

- Each file that the CLI cannot read
- Each file without text, for example a scanned PDF. The CLI reports it as `no_extractable_text` and does not send it
- Each file or URL that the API refuses when the CLI sends it alone. If the API refuses a batch, the CLI sends its items again in smaller requests

URLs that `--url-check` filters out, including URLs that it cannot reach, do not count as failed. The CLI prints them as skipped.

### enrich

Trigger and monitor async enrichment tasks.

```bash
node dist/index.js enrich [options]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--api` | `http://localhost:8080` | RAG API URL |
| `--collection` | `docs` | Collection name |
| `--token` | _(env `RAGED_API_TOKEN`)_ | Bearer token for auth |
| `--force` | `false` | Re-enqueue all items (including already-enriched) |
| `--stats-only` | `false` | Show enrichment stats without enqueueing |

**Behavior:**
- Always shows enrichment statistics first
- By default, enqueues pending items after showing stats
- Use `--stats-only` to view stats without enqueueing
- Use `--force` to re-enqueue all items (including already-enriched)

**Examples:**

```bash
# Show enrichment stats only (no enqueueing)
node dist/index.js enrich --stats-only

# Show stats and enqueue pending items (default)
node dist/index.js enrich

# Show stats and force re-enrichment of all items
node dist/index.js enrich --force
```

### graph

Query the knowledge graph for entity information.

```bash
node dist/index.js graph --entity <name> [options]
```

| Flag | Default | Description |
|------|---------|-------------|
| `--entity` | _(required)_ | Entity name to look up |
| `--api` | `http://localhost:8080` | RAG API URL |
| `--token` | _(env `RAGED_API_TOKEN`)_ | Bearer token for auth |

**Example:**

```bash
node dist/index.js graph --entity "AuthService"
```

**Output:**
```
=== Entity: AuthService ===
Type: class
Description: Handles user authentication

=== Connections (2) ===
  → JWT (uses)
  ← UserService (relates_to)

=== Related Documents (3) ===
  - my-repo:src/auth.ts:0
  - my-repo:src/auth.ts:1
  - my-repo:docs/auth.md:0
```

## Index Lifecycle

```mermaid
flowchart LR
    A[git clone<br/>--depth 1] --> B[Scan files]
    B --> C{Text file?}
    C -->|No| D[Skip]
    C -->|Yes| E{Size OK?}
    E -->|No| D
    E -->|Yes| F{Prefix filter?}
    F -->|Excluded| D
    F -->|Included| G[Read file]
    G --> H[Add to batch]
    H --> I{Batch full?}
    I -->|Yes| J[POST /ingest]
    I -->|No| B
    J --> B

    style D fill:#ffcdd2
    style J fill:#c8e6c9
```

## Authentication

Two ways to provide the auth token:

1. **Flag:** `--token my-token`
2. **Environment variable:** `export RAGED_API_TOKEN=my-token`

The flag takes precedence over the environment variable.

## Examples

Index a public repo:
```bash
node dist/index.js index \
  --repo https://github.com/fastify/fastify.git \
  --api http://localhost:8080 \
  --collection fastify-docs \
  --include docs/
```

Query with filters:
```bash
node dist/index.js query \
  --api http://localhost:8080 \
  --q "request validation" \
  --topK 5 \
  --collection fastify-docs \
  --lang md
```
