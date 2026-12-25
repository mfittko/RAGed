# Troubleshooting

Common issues and how to fix them.

## Decision Tree

```mermaid
flowchart TD
    S[Something is wrong] --> Q1{API responding?}
    Q1 -->|No| A1[Check docker compose ps<br/>or kubectl get pods]
    Q1 -->|Yes| Q2{Getting 401?}
    Q2 -->|Yes| A2[Check token config]
    Q2 -->|No| Q3{Empty results?}
    Q3 -->|Yes| A3[Check if data is indexed]
    Q3 -->|No| Q4{Slow responses?}
    Q4 -->|Yes| A4[Check Ollama model loaded]
    Q4 -->|No| Q5{Enrichment stuck?}
    Q5 -->|Yes| A5[Check Worker/Postgres tasks]
    Q5 -->|No| A6[Check API logs]

    style A1 fill:#fff3e0
    style A2 fill:#fff3e0
    style A3 fill:#fff3e0
    style A4 fill:#fff3e0
    style A5 fill:#fff3e0
    style A6 fill:#fff3e0
```

## 401 Unauthorized

**Cause:** Token mismatch between client and server.

**Fix:**
1. Check that `RAGED_API_TOKEN` is set in the API environment (Docker Compose or Helm)
2. Pass `--token <value>` to CLI commands, or set `RAGED_API_TOKEN` in your shell
3. For Helm: verify `api.auth.enabled=true` and `api.auth.token` is set

```bash
# Test auth directly
curl -s http://localhost:8080/healthz
# → {"ok":true}  (healthz bypasses auth)

curl -s -H "Authorization: Bearer YOUR_TOKEN" http://localhost:8080/query \
  -H "Content-Type: application/json" \
  -d '{"query":"test","topK":1}'
```

## Empty Query Results

**Cause:** No data indexed, or wrong collection name.

**Fix:**
1. Verify data was indexed: check CLI output for `upserted` counts
2. Ensure `--collection` matches between index and query commands
3. Check Postgres directly:

```bash
# Connect to Postgres
psql -h localhost -U raged -d raged

# Check collections
SELECT DISTINCT collection FROM chunks;

# Check chunk count
SELECT COUNT(*) FROM chunks WHERE collection = 'docs';
```

## Ollama Connection Failed

**Cause:** Ollama not running or model not pulled.

**Fix:**
```bash
# Check Ollama is running
curl -s http://localhost:11434/api/tags | jq '.models[].name'

# Pull the model if missing
curl http://localhost:11434/api/pull -d '{"name":"nomic-embed-text"}'
```

## API Not Starting

**Cause:** Postgres or Ollama not reachable.

**Fix:**
```bash
# Check all services are running
docker compose ps

# Check API logs
docker compose logs api --tail 50

# Restart
docker compose restart api
```

## Ingestion Too Slow

**Cause:** Large repo with many files, or Ollama embedding is slow on CPU.

**Fix:**
- Use `--include` to limit which files are indexed
- Use `--maxFiles` to cap the number of files
- Run Ollama with GPU acceleration (mount GPU in Docker Compose)
- Increase batch size in future versions

## Docker CI Builds Not Getting Faster

**Cause:** Docker layer cache in GitHub Actions is empty on the first run for a branch/scope.

**Fix:**
1. Let one successful CI run complete to warm the Buildx GHA cache
2. Re-run CI (or push a small change) and compare Docker step timings
3. If cache misses persist, check that Docker build jobs still set both `cache-from` and `cache-to` in `.github/workflows/ci.yaml`

Expected behavior: first run is slower, subsequent runs reuse layers and are faster when Dockerfile inputs are unchanged.

## Enrichment Not Processing

**Cause:** Worker not running, Postgres not connected, or tasks stuck.

**Fix:**

```bash
# Check enrichment stats
curl -s http://localhost:8080/enrichment/stats | jq .

# Check worker is running
docker compose ps enrichment-worker
# or
kubectl get pods -l app=worker -n rag

# Check worker logs
docker compose logs enrichment-worker --tail 50
# or
kubectl logs -l app=worker -n rag --tail 50

# Check Postgres task queue directly
psql -h localhost -U raged -d raged -c "SELECT status, COUNT(*) FROM task_queue WHERE queue = 'enrichment' GROUP BY status;"

# Restart worker if stuck
docker compose restart enrichment-worker
# or
kubectl rollout restart deployment/worker -n rag
```

## Enrichment Tasks Failing

**Cause:** LLM provider issues, NLP model not loaded, or bad document format.

**Fix:**

```bash
# Check failed tasks in Postgres
psql -h localhost -U raged -d raged -c "SELECT id, status, payload, completed_at FROM task_queue WHERE queue = 'enrichment' AND status = 'dead' ORDER BY completed_at DESC LIMIT 10;"

# Check worker logs for errors
docker compose logs enrichment-worker --tail 100 | grep -i error

# Verify extractor provider is configured
docker compose exec enrichment-worker env | grep -E "EXTRACTOR_PROVIDER|OLLAMA_URL|ANTHROPIC_API_KEY|OPENAI_API_KEY"

# If using Ollama, check LLM model is pulled
curl -s http://localhost:11434/api/tags | jq '.models[] | select(.name | contains("llama"))'

# Pull LLM model if missing
curl http://localhost:11434/api/pull -d '{"name":"llama3"}'

# Retry failed tasks
curl -s -X POST http://localhost:8080/enrichment/enqueue -H "Content-Type: application/json" -d '{"force":true}'
```

## Graph Query Returns 503

**Cause:** Graph functionality not enabled or Postgres not connected.

**Fix:**

```bash
# Check if enrichment is enabled
curl -s http://localhost:8080/enrichment/stats | jq .

# Verify DATABASE_URL is set in API
docker compose exec api env | grep DATABASE_URL

# Enable enrichment profile
docker compose --profile enrichment up -d
```

## Worker High Memory Usage

**Cause:** Processing large documents or high concurrency.

**Fix:**

```bash
# Reduce worker concurrency
# In docker-compose.yml or Helm values:
WORKER_CONCURRENCY: "2"  # Default is 4

# Restart worker with new setting
docker compose restart enrichment-worker

# Monitor worker memory
docker stats enrichment-worker
# or
kubectl top pods -l app=worker -n rag
```

## Documents Missing After an Ingest

**Cause:** Some documents failed. The API returns status `200` and `ok: true` also when documents fail, and lists them in `errors`.

**Fix:**

Check `errors` in the response, or the last line of `raged ingest` and `raged index`. If `failed` is above 0, the CLI exits with code 1 and prints each failed document above this line:

```
[rag-index] Done. created=2 updated=0 unchanged=0 failed=1
```

| Reason | Cause | Fix |
|--------|-------|-----|
| `ingest_failed` | The API could not embed or store the document, for example because another document has the same `id` or the embedding service is down | Find the original error in the API log, for example with `docker compose logs api`. Correct the cause and ingest the document again |
| `no_extractable_text` | The file or the fetched page has no text, for example a scanned PDF | Run OCR on the document and ingest the result |
| `missing_text` | The sent text contains only null bytes, or only null bytes and white space | Send the text of the document |
| `invalid_metadata` | The API cannot process the `metadata` of the item, for example because it is nested deeper than 64 levels | Reduce the nesting of `metadata` and ingest the document again |

For the reasons of a failed fetch, see [URL Ingestion Failures](#url-ingestion-failures).

## URL Ingestion Failures

**Cause:** Network issues, SSRF blocks, unsupported content type, or fetch timeout.

**Fix:**

**Check error details in response:**
```bash
curl -s -X POST http://localhost:8080/ingest \
  -H "Content-Type: application/json" \
  -d '{"items":[{"url":"https://example.com/article"}]}' | jq .

# Response with errors:
# {
#   "ok": true,
#   "upserted": 0,
#   "errors": [{
#     "url": "https://example.com/article",
#     "status": 404,
#     "reason": "fetch_failed"
#   }]
# }
```

**Common error reasons:**

| Reason | Cause | Fix |
|--------|-------|-----|
| `ssrf_blocked` | URL resolves to private IP (10.x.x.x, 192.168.x.x, 127.x.x.x, loopback, link-local) | Use publicly accessible URLs only |
| `timeout` | URL took too long to respond (>30s) | Check network connectivity, try smaller content |
| `fetch_failed` | HTTP error from target server (see `status` field for HTTP code) | Verify URL is accessible, check server logs |
| `too_large` | Response body exceeds 10MB limit | Content is too large for ingestion |
| `redirect_limit` | Too many redirects (>5) | Check URL for redirect loops |
| `unsupported_content_type: <type>` | Content type not supported for extraction | Only HTML, PDF, text, markdown, JSON are supported |

**Test URL accessibility manually:**
```bash
# Check if URL is reachable
curl -I https://example.com/article

# Check DNS resolution
dig +short example.com

# Check for private IPs (will be blocked by SSRF guard)
dig +short internal-hostname.local
# → 10.0.0.5 (blocked)
```

**SSRF protection details:**
- Blocks RFC 1918 private ranges: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
- Blocks loopback: `127.0.0.0/8`, `::1`
- Blocks link-local: `169.254.0.0/16`, `fe80::/10`
- DNS rebinding defense: resolves hostname before the request and rejects DNS results pointing to private, loopback, or link-local IPs
- Only HTTP/HTTPS schemes allowed

## Unsupported Content Type

**Cause:** URL returns content type that cannot be extracted (e.g., images, videos, binary files).

**Fix:**

**Supported content types for URL ingestion:**
- `text/html` — Article extraction via Readability
- `application/pdf` — Text extraction via pdf-parse
- `text/plain`, `text/markdown` — Passthrough
- `application/json` — Pretty-printed JSON

**For unsupported types:** Extract content client-side and send as `text` instead of `url`:
```bash
# Instead of:
curl -X POST http://localhost:8080/ingest -d '{"items":[{"url":"https://example.com/image.png"}]}'

# Do:
# 1. Download and process the file
# 2. Send extracted text
curl -X POST http://localhost:8080/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "items": [{
      "text": "Extracted or generated text here",
      "source": "https://example.com/image.png",
      "docType": "image",
      "metadata": {"originalUrl": "https://example.com/image.png"}
    }]
  }'
```
