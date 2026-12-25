import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import sharp from "sharp";
import { logger } from "./logger.js";
import type { IngestResponse } from "./types.js";

export const LARGE_IMAGE_THRESHOLD_BYTES = 1000000; // 1MB
export const DEFAULT_MAX_FILES = 4000;

export const SUPPORTED_INGEST_EXTS = new Set([
  ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".csv",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".java",
  ".cpp", ".c", ".html", ".htm", ".css", ".toml",
  ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp"
]);

export function detectDocType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const extMap: Record<string, string> = {
    ".md": "text", ".markdown": "text", ".txt": "text",
    ".ts": "code", ".tsx": "code", ".js": "code", ".jsx": "code",
    ".py": "code", ".go": "code", ".java": "code", ".cpp": "code", ".c": "code",
    ".json": "code", ".yml": "code", ".yaml": "code", ".toml": "code",
    ".pdf": "pdf",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image",
  };
  
  // Check for Slack export structure (case-insensitive)
  if (filePath.toLowerCase().includes("slack") && ext === ".json") {
    return "slack";
  }
  
  return extMap[ext] ?? "text";
}

export async function readFileContent(
  filePath: string,
  docType: string
): Promise<{ text: string; metadata?: Record<string, unknown>; rawData?: string; rawMimeType?: string }> {
  if (docType === "pdf") {
    const buffer = await fs.readFile(filePath);
    try {
      const pdfModule = await import("pdf-parse") as unknown as {
        PDFParse?: new (opts: { data: Buffer }) => {
          getText: (params: { pageJoiner: string }) => Promise<{ text: string; total?: number }>;
          getInfo: () => Promise<{ total?: number; info?: { Title?: string; Author?: string } }>;
          destroy: () => Promise<void>;
        };
        default?: (buffer: Buffer) => Promise<{
          text: string;
          numpages?: number;
          info?: {
            Title?: string;
            Author?: string;
          };
        }>;
      };

      if (typeof pdfModule.PDFParse === "function") {
        const parser = new pdfModule.PDFParse({ data: buffer });
        try {
          // The default joiner adds a marker such as "-- 1 of 1 --" to every page, also to a page without text
          const textResult = await parser.getText({ pageJoiner: "" });
          const infoResult = await parser.getInfo();
          return {
            text: textResult.text,
            metadata: {
              title: infoResult.info?.Title,
              author: infoResult.info?.Author,
              pageCount: infoResult.total ?? textResult.total,
              sizeBytes: buffer.length,
              contentType: "application/pdf",
            },
            rawData: buffer.toString("base64"),
            rawMimeType: "application/pdf",
          };
        } finally {
          await parser.destroy();
        }
      }

      if (typeof pdfModule.default === "function") {
        const data = await pdfModule.default(buffer);
        return {
          text: data.text,
          metadata: {
            title: data.info?.Title,
            author: data.info?.Author,
            pageCount: data.numpages,
            sizeBytes: buffer.length,
            contentType: "application/pdf",
          },
          rawData: buffer.toString("base64"),
          rawMimeType: "application/pdf",
        };
      }

      throw new Error("Unsupported pdf-parse module shape");
    } catch (error: unknown) {
      if (error && typeof error === "object" && "code" in error) {
        const code = (error as { code: string }).code;
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
          throw new Error(
            "pdf-parse package is required to process PDF files. Install it with: npm install pdf-parse"
          );
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to process PDF file "${filePath}": ${message}`);
    }
  }
  
  if (docType === "image") {
    const buffer = await fs.readFile(filePath);
    const fileSizeBytes = buffer.length;
    const base64 = buffer.toString("base64");
    const extension = path.extname(filePath).slice(1).toLowerCase();
    const mimeByExt: Record<string, string> = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
    };
    const contentType = mimeByExt[extension] || "application/octet-stream";
    const metadata: Record<string, unknown> = { 
      format: extension,
      sizeBytes: fileSizeBytes,
      contentType,
    };
    
    try {
      const image = sharp(buffer);
      const meta = await image.metadata();
      metadata.width = meta.width;
      metadata.height = meta.height;
      if (meta.exif) {
        metadata.exif = meta.exif;
      }
    } catch (error: unknown) {
      // Log debug message for metadata extraction failures
      const message = error instanceof Error ? error.message : String(error);
      if (typeof console !== "undefined" && typeof console.debug === "function") {
        console.debug(`Failed to extract image metadata for "${filePath}": ${message}`);
      }
    }
    
    return { text: base64, metadata, rawData: base64, rawMimeType: contentType };
  }
  
  // For text and code files
  const text = await fs.readFile(filePath, "utf-8");
  return { text };
}

export interface IngestTotals {
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  reasons?: Set<string>;
}

const FAILURE_HINTS = {
  ingest_failed: "Read the API log for the original error, correct the cause and run the command again.",
  no_extractable_text:
    "raged found no text layer and has no text recognition. Run OCR on scanned documents and ingest the results.",
};

export function addIngestFailure(totals: IngestTotals, document: string, reason: string): void {
  logger.error(`✗ Failed to ingest ${document} — ${reason}`);
  totals.failed += 1;
  // The API can add a detail after a colon, such as the content type
  (totals.reasons ??= new Set()).add(reason.split(":", 1)[0]);
}

export function addIngestResult(totals: IngestTotals, result: IngestResponse): void {
  for (const err of result.errors ?? []) {
    addIngestFailure(totals, err.url, err.reason);
  }
  totals.created += result.created;
  totals.updated += result.updated;
  totals.unchanged += result.unchanged;
}

export function finishIngest({ created, updated, unchanged, failed, reasons }: IngestTotals): void {
  for (const [reason, hint] of Object.entries(FAILURE_HINTS)) {
    if (reasons?.has(reason)) {
      logger.error(`${reason}: ${hint}`);
    }
  }
  logger.info(`[rag-index] Done. created=${created} updated=${updated} unchanged=${unchanged} failed=${failed}`);
  if (failed > 0) {
    // process.exit() can cut off output that is still pending on a pipe
    process.exitCode = 1;
  }
}

/** Removes the user name and the password from each http and https URL in a text. */
export function removeUrlCredentials(text: string): string {
  return text.replace(/(https?:\/\/)[^/?#\s]*@/gi, "$1");
}

export function run(cmd: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["inherit", "inherit", "pipe"], cwd });
    // The original error holds the arguments, which can contain credentials
    p.on("error", (err) => reject(new Error(err.message)));
    // "exit" can fire before the last stderr line is read
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
    // On EMFILE and ENFILE, spawn() returns without stderr and emits "error" later
    if (p.stderr) createInterface({ input: p.stderr }).on("line", (line) => logger.error(removeUrlCredentials(line)));
  });
}

export interface ListFilesOptions {
  shouldIgnore?: (relativePath: string) => boolean;
  shouldInclude?: (relativePath: string) => boolean;
}

export async function listFiles(root: string, maxFiles?: number, options?: ListFilesOptions): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  const ignore = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".cache", "vendor"]);
  while (stack.length) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (ignore.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const relative = path.relative(root, full).replace(/\\/g, "/");
      if (options?.shouldIgnore?.(relative)) {
        continue;
      }
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        if (options?.shouldInclude && !options.shouldInclude(relative)) {
          continue;
        }
        out.push(full);
        // Early stop if we've reached the limit
        if (maxFiles !== undefined && out.length >= maxFiles) {
          return out;
        }
      }
    }
  }
  return out;
}

export function extToLang(file: string): string {
  const ext = path.extname(file).toLowerCase();
  const map: Record<string, string> = {
    ".md": "md", ".markdown": "md",
    ".ts": "ts", ".tsx": "tsx",
    ".js": "js", ".jsx": "jsx",
    ".go": "go", ".py": "py",
    ".json": "json", ".yml": "yaml", ".yaml": "yaml",
    ".toml": "toml", ".txt": "text",
  };
  return map[ext] ?? "text";
}

export function isTextLike(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  const deny = new Set([
    ".png",".jpg",".jpeg",".gif",".webp",".pdf",".zip",".gz",".tar",".tgz",".7z",
    ".mp4",".mov",".mp3",".wav",".woff",".woff2",".ttf",".otf"
  ]);
  return !deny.has(ext);
}

export function matchPrefix(rel: string, prefix?: string): boolean {
  if (!prefix) return true;
  const p = prefix.replace(/\\/g, "/");
  return rel.startsWith(p);
}
