import { OLLAMA_EMBED_MODEL, embedWithOllama } from "./embeddings-ollama.js";
import { EMBEDDING_DIMENSIONS, OPENAI_EMBEDDING_MODEL, embedWithOpenAi } from "./embeddings-openai.js";

type EmbedProvider = "ollama" | "openai";

function getEmbedProvider(): EmbedProvider {
  const rawProvider = (process.env.EMBED_PROVIDER || "ollama").trim().toLowerCase();
  if (rawProvider === "openai") {
    return "openai";
  }
  return "ollama";
}

async function embedOne(text: string, provider: EmbedProvider): Promise<number[]> {
  const vector = provider === "openai" ? await embedWithOpenAi(text) : await embedWithOllama(text);
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    const model = provider === "openai" ? OPENAI_EMBEDDING_MODEL : OLLAMA_EMBED_MODEL;
    throw new Error(
      `Embedding model ${model} returned ${vector.length} dimensions, expected ${EMBEDDING_DIMENSIONS}. Configure a model that returns ${EMBEDDING_DIMENSIONS} dimensions and restart the API.`,
    );
  }
  return vector;
}

export async function embed(texts: string[], concurrency = 10): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }

  const provider = getEmbedProvider();

  const results: number[][] = new Array(texts.length);

  for (let i = 0; i < texts.length; i += concurrency) {
    const batch = texts.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map((text) => embedOne(text, provider)));
    for (let j = 0; j < batchResults.length; j++) {
      results[i + j] = batchResults[j];
    }
  }

  return results;
}
