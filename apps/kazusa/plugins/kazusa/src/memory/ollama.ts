import type { EmbeddingChoice } from "./embedding-models.ts";

const DISCOVERY_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 30_000;

interface CacheEntry {
  readonly at: number;
  readonly choices: readonly EmbeddingChoice[];
}

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<readonly EmbeddingChoice[]>>();

/** Ollama may be configured with its OpenAI-compatible `/v1` suffix. */
function serverRoot(address: string): string {
  const url = new URL(address);
  url.pathname = url.pathname.replace(/\\/v1\\/?$/i, "").replace(/\\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\\/$/, "");
}

/**
 * Lists installed Ollama models whose advertised capabilities include
 * embeddings. The native provider's chat catalog does not expose these as
 * memory models, so inspect Ollama's own model metadata instead.
 */
export async function listOllamaEmbeddingModels(
  address: string,
  request: typeof fetch = fetch,
): Promise<EmbeddingChoice[]> {
  const root = serverRoot(address);
  const cached = cache.get(root);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS)
    return [...cached.choices];
  const running = pending.get(root);
  if (running) return [...(await running)];

  const discovery = (async (): Promise<readonly EmbeddingChoice[]> => {
    try {
      const response = await request(`${root}/api/tags`, {
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Ollama model listing failed: HTTP ${response.status}`);
      const body = (await response.json()) as {
        readonly models?: readonly { readonly name?: unknown; readonly model?: unknown }[];
      };
      const names = [
        ...new Set(
          (body.models ?? [])
            .map((model) =>
              typeof model.name === "string"
                ? model.name
                : typeof model.model === "string"
                  ? model.model
                  : undefined,
            )
            .filter((name): name is string => Boolean(name)),
        ),
      ];
      const found: EmbeddingChoice[] = [];
      let next = 0;
      const inspect = async (): Promise<void> => {
        while (next < names.length) {
          const model = names[next++];
          try {
            const details = await request(`${root}/api/show`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ model }),
              signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
            });
            if (!details.ok) continue;
            const shown = (await details.json()) as {
              readonly capabilities?: readonly unknown[];
            };
            if (!shown.capabilities?.includes("embedding")) continue;
            found.push({
              provider: "ollama",
              model,
              name: model,
              baseUrl: `${root}/v1`,
              vectors: `ollama/${model}@${root}`,
            });
          } catch {
            // One stale or unavailable model shouldn't hide the others.
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(6, names.length) }, inspect),
      );
      found.sort((a, b) => a.name.localeCompare(b.name));
      cache.set(root, { at: Date.now(), choices: found });
      return found;
    } catch {
      // A stopped local server is common; avoid retrying it on every recall.
      cache.set(root, { at: Date.now(), choices: [] });
      return [];
    }
  })();
  pending.set(root, discovery);
  try {
    return [...(await discovery)];
  } finally {
    if (pending.get(root) === discovery) pending.delete(root);
  }
}
