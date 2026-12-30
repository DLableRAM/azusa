import { describe, expect, it, vi } from "vitest";
import type { InteractionRecords } from "../interactions/records.ts";
import { createAutoresolveLifecycle } from "./lifecycle.ts";

function setup(overrides: {
  enabled?: boolean;
  chatId?: string;
  participants?: string[];
  cast?: string[];
  simulated?: Record<string, boolean>;
  allowed?: Record<string, boolean>;
  linked?: boolean;
} = {}) {
  const invalidate = vi.fn(async (_chatId: string) => {});
  const invalidateAll = vi.fn(async () => {});
  const records = { invalidate, invalidateAll } as unknown as InteractionRecords;
  const participants = overrides.participants ?? ["aru", "mio"];
  const lifecycle = createAutoresolveLifecycle({
    records,
    messaging: {
      membersOf: async () => participants,
    } as never,
    stage: {
      isSimulated: async (id: string) => overrides.simulated?.[id] ?? true,
      allowsAutoresolve: async (id: string) => overrides.allowed?.[id] ?? true,
    } as never,
    cast: () => new Set(overrides.cast ?? ["aru", "mio"]),
    enabled: () => overrides.enabled ?? true,
    externallyLinked: () => overrides.linked ?? false,
  });
  return { lifecycle, invalidate, invalidateAll, chatId: overrides.chatId ?? "huddle:test" };
}

describe("autoresolve lifecycle", () => {
  it.each(["huddle:test", "direct:pairhash", "group:test"])(
    "allows an eligible first-party chat (%s)",
    async (chatId) => {
      const { lifecycle } = setup({ chatId });
      await expect(lifecycle.eligible(chatId)).resolves.toBe(true);
    },
  );

  it("requires the world setting and a canonical first-party chat", async () => {
    const disabled = setup({ enabled: false });
    await expect(disabled.lifecycle.eligible(disabled.chatId)).resolves.toBe(false);
    for (const chatId of ["guest:discord-123", "discord:channel", "not-a-chat", "group:"]) {
      const other = setup({ chatId });
      await expect(other.lifecycle.eligible(chatId)).resolves.toBe(false);
    }
  });

  it("can validate the captured NPC cast after its huddle has closed", async () => {
    const closed = setup({ participants: [] });
    await expect(closed.lifecycle.eligibleParticipants(closed.chatId, ["aru", "mio"])).resolves.toBe(true);
    await expect(closed.lifecycle.eligibleParticipants(closed.chatId, ["aru", "human:player"])).resolves.toBe(false);
    const joined = setup({ participants: ["aru", "mio", "human:player"] });
    await expect(joined.lifecycle.eligibleParticipants(joined.chatId, ["aru", "mio"])).resolves.toBe(false);
    const eligibleArrival = setup({ participants: ["aru", "mio", "yuki"], cast: ["aru", "mio", "yuki"] });
    await expect(eligibleArrival.lifecycle.eligibleParticipants(eligibleArrival.chatId, ["aru", "mio"])).resolves.toBe(true);
  });

  it("requires at least two current cast participants", async () => {
    const alone = setup({ participants: ["aru"] });
    await expect(alone.lifecycle.eligible(alone.chatId)).resolves.toBe(false);
    const outsider = setup({ participants: ["aru", "guest:discord-123"], cast: ["aru"] });
    await expect(outsider.lifecycle.eligible(outsider.chatId)).resolves.toBe(false);
  });

  it("rejects human-controlled and opted-out participants", async () => {
    const human = setup({ simulated: { mio: false } });
    await expect(human.lifecycle.eligible(human.chatId)).resolves.toBe(false);
    const optedOut = setup({ allowed: { aru: false } });
    await expect(optedOut.lifecycle.eligible(optedOut.chatId)).resolves.toBe(false);
  });

  it("never autoresolves a linked external chat", async () => {
    const linked = setup({ linked: true });
    await expect(linked.lifecycle.eligible(linked.chatId)).resolves.toBe(false);
  });

  it("forwards per-chat and world-wide invalidation", async () => {
    const { lifecycle, invalidate, invalidateAll, chatId } = setup();
    await lifecycle.invalidate(chatId);
    await lifecycle.invalidateAll();
    expect(invalidate).toHaveBeenCalledWith(chatId);
    expect(invalidateAll).toHaveBeenCalledOnce();
  });
});
