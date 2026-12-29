import { describe, expect, it, vi } from "vitest";
import { listOllamaEmbeddingModels } from "./ollama.ts";

describe("Ollama embedding model discovery", () => {
  it("lists only installed models whose capabilities include embeddings", async () => {
    const request = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/tags"))
          return new Response(JSON.stringify({
            models: [
              { name: "embeddinggemma:latest" },
              { name: "gemma4:latest" },
            ],
          }));
        const model = JSON.parse(String(init?.body ?? "{}")).model as string;
        return new Response(JSON.stringify({
          capabilities: model === "embeddinggemma:latest"
            ? ["embedding"]
            : ["completion", "tools"],
        }));
      },
    );
    const models = await listOllamaEmbeddingModels(
      "http://ollama-discovery-test.local:11434/v1",
      request as typeof fetch,
    );
    expect(models).toEqual([{
      provider: "ollama",
      model: "embeddinggemma:latest",
      name: "embeddinggemma:latest",
      baseUrl: "http://ollama-discovery-test.local:11434/v1",
      vectors: "ollama/embeddinggemma:latest@http://ollama-discovery-test.local:11434",
    }]);
    expect(request).toHaveBeenCalledTimes(3);
  });
});
