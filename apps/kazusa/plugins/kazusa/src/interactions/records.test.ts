import { describe, expect, it } from "vitest";
import type { InteractionRecord } from "./records.ts";
import { createInteractionRecords } from "./records.ts";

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
      return [...values].map(([key, value]) => ({
        key,
        value,
        createdAt: 0,
      }));
    },
  };
}

describe("interaction records", () => {
  it("persists a closed shared outcome and its intentions", async () => {
    const store = createStore();
    const interactions = createInteractionRecords(store);
    const candidate = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });

    const record = await interactions.commit(
      candidate,
      {
        summary: "Aru and Mio agreed to meet again tomorrow.",
        intentions: [
          { characterId: "aru", description: "Meet Mio tomorrow." },
        ],
      },
      200,
    );

    expect(record).toMatchObject({
      participants: ["aru", "mio"],
      startedAt: 100,
      closedAt: 200,
      summary: "Aru and Mio agreed to meet again tomorrow.",
      intentions: [
        { characterId: "aru", description: "Meet Mio tomorrow." },
      ],
    });
    expect(await interactions.lookup(record!.id)).toEqual(record);
    expect(await interactions.forParticipant("mio")).toEqual([record]);
  });

  it("does not commit a candidate invalidated by a membership change", async () => {
    const interactions = createInteractionRecords(createStore());
    const candidate = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });

    await interactions.invalidate("huddle:one");

    await expect(
      interactions.commit(
        candidate,
        { summary: "Stale result.", intentions: [] },
        200,
      ),
    ).resolves.toBeUndefined();
  });

  it("replaces an earlier candidate when a new participant set begins", async () => {
    const interactions = createInteractionRecords(createStore());
    const first = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const second = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio", "yuki"],
      at: 150,
    });

    await expect(
      interactions.commit(first, { summary: "Old set.", intentions: [] }, 200),
    ).resolves.toBeUndefined();
    const record = await interactions.commit(
      second,
      { summary: "The expanded group agreed.", intentions: [] },
      250,
    );
    expect(record?.participants).toEqual(["aru", "mio", "yuki"]);
  });

  it("links a continuation to an existing closed interaction", async () => {
    const interactions = createInteractionRecords(createStore());
    const first = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const closed = await interactions.commit(
      first,
      { summary: "Aru and Mio made a plan.", intentions: [] },
      200,
    );
    const next = await interactions.begin({
      chatId: "huddle:two",
      participants: ["aru", "mio", "yuki"],
      at: 300,
      continuedFrom: closed!.id,
    });
    const continued = await interactions.commit(
      next,
      { summary: "Yuki joined the plan.", intentions: [] },
      400,
    );

    expect(continued?.continuedFrom).toBe(closed!.id);
    expect(await interactions.forParticipant("aru")).toEqual([
      continued,
      closed,
    ]);
  });

  it("rejects intentions assigned to someone outside the participant set", async () => {
    const interactions = createInteractionRecords(createStore());
    const candidate = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });

    await expect(
      interactions.commit(
        candidate,
        {
          summary: "A plan.",
          intentions: [
            { characterId: "yuki", description: "Do something later." },
          ],
        },
        200,
      ),
    ).rejects.toThrow("An intention must belong to an interaction participant.");
  });

  it("invalidates every active candidate after a world policy change", async () => {
    const interactions = createInteractionRecords(createStore());
    const first = await interactions.begin({
      chatId: "huddle:one",
      participants: ["aru", "mio"],
      at: 100,
    });
    const second = await interactions.begin({
      chatId: "huddle:two",
      participants: ["yuki", "ren"],
      at: 100,
    });

    await interactions.invalidateAll();

    await expect(
      interactions.commit(first, { summary: "Stale.", intentions: [] }, 200),
    ).resolves.toBeUndefined();
    await expect(
      interactions.commit(second, { summary: "Stale.", intentions: [] }, 200),
    ).resolves.toBeUndefined();
  });

  it("requires distinct participants and at least two characters", async () => {
    const interactions = createInteractionRecords(createStore());
    await expect(
      interactions.begin({
        chatId: "huddle:one",
        participants: ["aru", "aru"],
        at: 100,
      }),
    ).rejects.toThrow("Interaction participants must be distinct.");
    await expect(
      interactions.begin({
        chatId: "huddle:one",
        participants: ["aru"],
        at: 100,
      }),
    ).rejects.toThrow("An interaction needs at least two participants.");
  });
});
