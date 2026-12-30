import { describe, expect, it, vi } from "vitest";
import type { MessageDelivery, Messaging } from "../messaging/messaging.ts";
import type { InteractionRecords, InteractionRecord } from "../interactions/records.ts";
import type { InteractionResolver } from "./resolver.ts";
import type { AutoresolveLifecycle } from "./lifecycle.ts";
import { createAutoresolveCoordinator } from "./coordinator.ts";

function delivery(id: string, sender: string): MessageDelivery {
  return {
    id, sequence: Number(id), sender, senderName: sender,
    chatId: "huddle:club-room", audience: ["aru", "yuzu"],
    params: { requestId: id, sessionKey: "huddle:club-room", text: "Hello." },
    timestamp: Number(id) * 10, copies: [],
  } as unknown as MessageDelivery;
}

function setup() {
  let members = ["aru", "yuzu"];
  const candidate = {
    chatId: "huddle:club-room", generation: 1, policyGeneration: 0,
    participants: ["aru", "yuzu"], startedAt: 10,
  };
  const record: InteractionRecord = {
    id: "record-1", chatId: candidate.chatId, participants: candidate.participants,
    startedAt: 10, closedAt: 30, summary: "Aru and Yuzu spoke in the club room.",
    intentions: [],
  };
  const records = {
    begin: vi.fn(async () => candidate),
    invalidate: vi.fn(async () => {}),
    invalidateAll: vi.fn(async () => {}),
    lookup: vi.fn(async () => undefined),
    forParticipant: vi.fn(async () => []),
  } as unknown as InteractionRecords;
  const messaging = {
    membersOf: vi.fn(async () => members),
    replayDeferred: vi.fn(async () => {}),
    postInteractionSummary: vi.fn(async () => {}),
  } as unknown as Messaging;
  const lifecycle = {
    eligible: vi.fn(async () => true),
    eligibleParticipants: vi.fn(async () => true),
  } as unknown as AutoresolveLifecycle;
  const resolver = {
    resolve: vi.fn(async () => record),
  } as unknown as InteractionResolver;
  const coordinator = createAutoresolveCoordinator({
    records, messaging, lifecycle, resolver, now: () => 30,
    nameOf: async (id) => id, log: () => {}, warn: () => {},
  });
  return { coordinator, records, messaging, lifecycle, resolver, record, setMembers: (next: string[]) => { members = next; } };
}

describe("NPC huddle autoresolve encounters", () => {
  it("resolves once when a participant leaves and the huddle dissolves", async () => {
    const state = setup();
    const opening = delivery("1", "aru");
    const goodbye = delivery("2", "yuzu");
    await state.coordinator.observe(opening);
    await state.coordinator.observe(goodbye);
    state.setMembers([]);
    await state.coordinator.membershipChanged("huddle:club-room", ["aru", "yuzu"], []);

    expect(state.resolver.resolve).toHaveBeenCalledOnce();
    expect(state.records.invalidate).not.toHaveBeenCalled();
    expect(state.messaging.postInteractionSummary).not.toHaveBeenCalled();
    await expect(state.coordinator.defer(goodbye, {} as never)).resolves.toBe(true);
  });

  it("closes the prior encounter cleanly when another eligible NPC joins", async () => {
    const state = setup();
    await state.coordinator.observe(delivery("1", "aru"));
    state.setMembers(["aru", "yuzu", "jun"]);
    await state.coordinator.membershipChanged("huddle:club-room", ["aru", "yuzu"], ["aru", "yuzu", "jun"]);

    expect(state.resolver.resolve).toHaveBeenCalledOnce();
    expect(state.messaging.replayDeferred).not.toHaveBeenCalled();
  });

  it("replays buffered dialogue when a human or ineligible participant joins", async () => {
    const state = setup();
    const line = delivery("1", "aru");
    await state.coordinator.observe(line);
    state.setMembers(["aru", "yuzu", "human:player"]);
    (state.lifecycle.eligibleParticipants as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    await state.coordinator.membershipChanged("huddle:club-room", ["aru", "yuzu"], ["aru", "yuzu", "human:player"]);

    expect(state.resolver.resolve).not.toHaveBeenCalled();
    expect(state.messaging.replayDeferred).toHaveBeenCalledWith([line]);
  });
});
