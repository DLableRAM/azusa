import { describe, expect, it, vi } from "vitest";
import type { InteractionRecord } from "../interactions/records.ts";
import { createInteractionRecords } from "../interactions/records.ts";
import {
  createInteractionResolver,
  type InteractionCompletionRequest,
} from "./resolver.ts";

function createStore() {
  const values = new Map<string, InteractionRecord>();
  return {
    values,
    async lookup(key: string) {
      return values.get(key);
    },
    async register(key: string, value: InteractionRecord) {
      values.set(key, value);
    },
    async entries() {
      return [...values].map(([key, value]) => ({ key, value, createdAt: 0 }));
    },
  };
}

const context = {
  participants: [
    {
      id: "aru",
      name: "Aru",
      persona: "Curious and direct.",
      goals: "Wants to learn about the old observatory.",
      circumstances: "Has just finished work.",
    },
    {
      id: "mio",
      name: "Mio",
      persona: "Quiet but thoughtful.",
      goals: "Wants to avoid making promises she cannot keep.",
    },
  ],
  messages: [
    { speakerId: "aru", speakerName: "Aru", text: "Would you like to visit the observatory tomorrow?", at: 110 },
    { speakerId: "mio", speakerName: "Mio", text: "Yes. Let's meet there after lunch.", at: 120 },
  ],
};

describe("interaction resolver", () => {
  it("generates, validates, and commits a compact shared outcome", async () => {
    const store = createStore();
    const records = createInteractionRecords(store);
    const candidate = await records.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const complete = vi.fn(async (request: InteractionCompletionRequest) => {
      expect(request.purpose).toBe("kazusa.autoresolve.interaction");
      expect(request.model).toBe("ollama/qwen3:14b");
      expect(request.systemPrompt).toContain("not roleplay");
      expect(request.messages[0].content).toContain("sharedDialogue");
      return {
        text: JSON.stringify({
          summary: "Aru and Mio agreed to visit the old observatory together tomorrow after lunch.",
          intentions: [
            { characterId: "aru", description: "Meet Mio at the observatory tomorrow after lunch." },
            { characterId: "mio", description: "Meet Aru at the observatory tomorrow after lunch." },
          ],
        }),
        stopReason: "stop",
      };
    });
    const resolver = createInteractionResolver({
      records,
      complete,
      modelFor: async () => "ollama/qwen3:14b",
    });

    const result = await resolver.resolve(candidate, context, 200);

    expect(result).toMatchObject({
      participants: ["aru", "mio"],
      summary: "Aru and Mio agreed to visit the old observatory together tomorrow after lunch.",
      intentions: [
        { characterId: "aru" },
        { characterId: "mio" },
      ],
    });
    expect(await records.lookup(result!.id)).toEqual(result);
    expect(complete).toHaveBeenCalledOnce();
  });

  it("does not commit a result after the candidate is invalidated", async () => {
    const records = createInteractionRecords(createStore());
    const candidate = await records.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    let finish!: (result: { text: string; stopReason: string }) => void;
    const complete = vi.fn(() => new Promise<{ text: string; stopReason: string }>((resolve) => {
      finish = resolve;
    }));
    const resolver = createInteractionResolver({ records, complete });
    const pending = resolver.resolve(candidate, context, 200);

    await Promise.resolve();
    await records.invalidate("huddle:one");
    finish({
      text: JSON.stringify({ summary: "A stale result.", intentions: [] }),
      stopReason: "stop",
    });

    await expect(pending).resolves.toBeUndefined();
  });

  it("rejects context that does not match the candidate participants", async () => {
    const records = createInteractionRecords(createStore());
    const candidate = await records.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const complete = vi.fn(async () => ({ text: "{}", stopReason: "stop" }));
    const resolver = createInteractionResolver({ records, complete });

    await expect(
      resolver.resolve(candidate, {
        ...context,
        participants: [context.participants[0]!, { id: "yuki", name: "Yuki" }],
      }, 200),
    ).rejects.toThrow("Resolution context participants do not match the candidate.");
    expect(complete).not.toHaveBeenCalled();
  });

  it("rejects dialogue from a non-participant", async () => {
    const records = createInteractionRecords(createStore());
    const candidate = await records.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const resolver = createInteractionResolver({
      records,
      complete: async () => ({ text: "{}", stopReason: "stop" }),
    });

    await expect(
      resolver.resolve(candidate, {
        ...context,
        messages: [
          ...context.messages,
          { speakerId: "yuki", speakerName: "Yuki", text: "Hello.", at: 130 },
        ],
      }, 200),
    ).rejects.toThrow("Shared dialogue contains a non-participant speaker.");
  });

  it("rejects malformed model output without writing a record", async () => {
    const store = createStore();
    const records = createInteractionRecords(store);
    const candidate = await records.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const resolver = createInteractionResolver({
      records,
      complete: async () => ({ text: "Here is the result.", stopReason: "stop" }),
    });

    await expect(resolver.resolve(candidate, context, 200)).rejects.toThrow(
      "Interaction resolver returned invalid JSON.",
    );
    expect(store.values.size).toBe(0);
  });
});
