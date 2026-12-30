import { KeyedAsyncQueue } from "openclaw/plugin-sdk/core";
import type { MessageCopy, MessageDelivery, Messaging } from "../messaging/messaging.ts";
import type { InteractionRecords } from "../interactions/records.ts";
import type { InteractionResolver } from "./resolver.ts";
import type { AutoresolveLifecycle } from "./lifecycle.ts";
import { heardAs } from "../messaging/conversations.ts";

interface PendingInteraction {
  readonly chatId: string;
  readonly participants: readonly string[];
  readonly candidate: Awaited<ReturnType<InteractionRecords["begin"]>>;
  readonly deliveries: MessageDelivery[];
  timer?: NodeJS.Timeout;
}

export interface AutoresolveCoordinator {
  observe(delivery: MessageDelivery): Promise<void>;
  defer(delivery: MessageDelivery, copy: MessageCopy): Promise<boolean>;
  invalidate(chatId: string): Promise<void>;
  invalidateAll(): Promise<void>;
  membershipChanged(chatId: string, previous?: readonly string[], members?: readonly string[]): Promise<void>;
}

const QUIET_MS = 20_000;

/** Buffers shared dialogue, then either commits a summary or replays every line. */
export function createAutoresolveCoordinator(deps: {
  readonly records: InteractionRecords;
  readonly messaging: Messaging;
  readonly lifecycle: AutoresolveLifecycle;
  readonly resolver: InteractionResolver;
  readonly now: () => number;
  readonly nameOf: (id: string) => Promise<string>;
  /** Publicly observable situation only; never private memory or desire state. */
  readonly circumstancesOf?: (id: string) => Promise<string | undefined>;
  readonly log: (message: string) => void;
  readonly warn: (message: string) => void;
}): AutoresolveCoordinator {
  const queue = new KeyedAsyncQueue();
  const pending = new Map<string, PendingInteraction>();
  const settledHuddleMessages = new Set<string>();

  const replay = async (chatId: string, reason = "eligibility-lost"): Promise<void> => {
    const state = pending.get(chatId);
    if (!state) return;
    pending.delete(chatId);
    if (state.chatId.startsWith("huddle:")) for (const delivery of state.deliveries) settledHuddleMessages.add(delivery.id);
    if (state.timer) clearTimeout(state.timer);
    await deps.records.invalidate(chatId);
    await deps.messaging.replayDeferred(state.deliveries);
    deps.log("autoresolve fallback chat=" + chatId + " reason=" + reason);
  };

  const finish = async (chatId: string, closedHuddle = false): Promise<void> => {
    await queue.enqueue("autoresolve:" + chatId, async () => {
      const state = pending.get(chatId);
      if (!state) return;
      const eligible = closedHuddle ? await deps.lifecycle.eligibleParticipants(chatId, state.participants) : await deps.lifecycle.eligible(chatId);
      if (!eligible) { await replay(chatId, "eligibility-lost"); return; }
      deps.log("autoresolve resolving chat=" + chatId + " lines=" + state.deliveries.length);
      try {
        const participants = await Promise.all(state.participants.map(async (id) => {
          const circumstances = await deps.circumstancesOf?.(id).catch(() => undefined);
          return {
            id,
            name: await deps.nameOf(id),
            ...(circumstances ? { circumstances } : {}),
          };
        }));
        const messages = state.deliveries.map((delivery) => ({
          speakerId: delivery.sender, speakerName: delivery.senderName,
          text: heardAs(delivery.params), at: delivery.timestamp,
        }));
        const previous = state.candidate.continuedFrom
          ? await deps.records.lookup(state.candidate.continuedFrom) : undefined;
        const previousContext = previous ? {
          id: previous.id, summary: previous.summary, intentions: previous.intentions,
          participants: previous.participants, closedAt: previous.closedAt,
        } : undefined;
        const record = await deps.resolver.resolve(
          state.candidate,
          { participants, messages, ...(previousContext ? { previous: previousContext } : {}) },
          Math.max(deps.now(), messages[messages.length - 1]!.at),
        );
        if (!record) { await replay(chatId); return; }
        const eligibleAfter = closedHuddle ? await deps.lifecycle.eligibleParticipants(chatId, state.participants) : await deps.lifecycle.eligible(chatId);
        if (!eligibleAfter) {
          await replay(chatId, "eligibility-lost-after-resolution");
          return;
        }
        if (closedHuddle) for (const delivery of state.deliveries) settledHuddleMessages.add(delivery.id);
        else await deps.messaging.postInteractionSummary(record);
        pending.delete(chatId);
        deps.log("autoresolve resolved chat=" + chatId + " record=" + record.id + " lines=" + messages.length);
      } catch (error) {
        deps.warn("Autoresolve failed for " + chatId + ": " + String(error));
        await replay(chatId, "resolver-failed");
      }
    });
  };

  const schedule = (state: PendingInteraction): void => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      void finish(state.chatId).catch((error: unknown) =>
        deps.warn("Autoresolve completion failed for " + state.chatId + ": " + String(error)),
      );
    }, QUIET_MS);
    state.timer.unref();
  };

  return {
    observe: (delivery) => queue.enqueue("autoresolve:" + delivery.chatId, async () => {
      if (!delivery.chatId.startsWith("huddle:") || delivery.byPlayer || !(await deps.lifecycle.eligible(delivery.chatId))) return;
      const participants = [...(await deps.messaging.membersOf(delivery.chatId))].sort();
      if (participants.length < 2) return;
      let state = pending.get(delivery.chatId);
      if (state && (state.participants.length !== participants.length || state.participants.some((id, index) => id !== participants[index]))) {
        await replay(delivery.chatId, "huddle-membership-changed");
        state = undefined;
      }
      if (!state) {
        const prior = await deps.records.forParticipant(participants[0]!, 50);
        const previous = prior.find((record) => record.participants.some((id) => participants.includes(id)));
        const candidate = await deps.records.begin({ chatId: delivery.chatId, participants, at: delivery.timestamp, ...(previous ? { continuedFrom: previous.id } : {}) });
        state = { chatId: delivery.chatId, participants, candidate, deliveries: [] };
        pending.set(delivery.chatId, state);
      }
      if (!state.deliveries.some((item) => item.id === delivery.id)) state.deliveries.push(delivery);
    }),
    defer: (delivery, copy) => queue.enqueue("autoresolve:" + delivery.chatId, async () => {
      if (delivery.chatId.startsWith("huddle:") && settledHuddleMessages.has(delivery.id)) return true;
      if (delivery.byPlayer || !(await deps.lifecycle.eligible(delivery.chatId))) {
        await replay(delivery.chatId, delivery.byPlayer ? "human-authored" : "ineligible");
        deps.log("autoresolve skipped chat=" + delivery.chatId + " reason=" + (delivery.byPlayer ? "human-authored" : "ineligible"));
        return false;
      }
      const participants = [...(await deps.messaging.membersOf(delivery.chatId))].sort();
      let state = pending.get(delivery.chatId);
      if (state && (state.participants.length !== participants.length ||
          state.participants.some((id, index) => id !== participants[index]))) {
        await replay(delivery.chatId);
        state = undefined;
      }
      if (!state) {
        const prior = await deps.records.forParticipant(participants[0]!, 50);
        const previous = prior.find((record) => record.participants.some((id) => participants.includes(id)));
        const candidate = await deps.records.begin({
          chatId: delivery.chatId, participants, at: delivery.timestamp,
          ...(previous ? { continuedFrom: previous.id } : {}),
        });
        state = { chatId: delivery.chatId, participants, candidate, deliveries: [] };
        pending.set(delivery.chatId, state);
        deps.log("autoresolve waiting chat=" + delivery.chatId + " participants=" + participants.length);
      }
      if (!state.deliveries.some((item) => item.id === delivery.id)) state.deliveries.push(delivery);
      if (!delivery.chatId.startsWith("huddle:")) schedule(state);
      return true;
    }),
    invalidate: (chatId) => queue.enqueue("autoresolve:" + chatId, async () => {
      deps.log("autoresolve invalidated chat=" + chatId + " reason=membership-change");
      await replay(chatId, "membership-change");
    }),
    invalidateAll: async () => {
      for (const chatId of [...pending.keys()]) await replay(chatId);
    },
    membershipChanged: async (chatId, _previous = [], members = []) => {
      let closeEncounter = false;
      await queue.enqueue("autoresolve:" + chatId, async () => {
        const state = pending.get(chatId);
        const sorted = [...members].sort();
        const changed = state && (state.participants.length !== sorted.length || state.participants.some((id, index) => id !== sorted[index]));
        const addedParticipant = state && members.some((id) => !state.participants.includes(id));
        if (state && chatId.startsWith("huddle:") && changed && !addedParticipant) {
          if (await deps.lifecycle.eligibleParticipants(chatId, state.participants)) {
            if (state.timer) clearTimeout(state.timer);
            closeEncounter = true;
          } else await replay(chatId, "huddle-membership-transition");
        } else await replay(chatId, "membership-change");
      });
      if (closeEncounter) await finish(chatId, true);
      const currentMembers = await deps.messaging.membersOf(chatId);
      if (currentMembers.length < 2) return;
      const histories = await Promise.all(currentMembers.map((id) => deps.records.forParticipant(id, 100)));
      const previousRecord = histories.flat().filter((record) => record.chatId === chatId).sort((a, b) => b.closedAt - a.closedAt)[0];
      if (!previousRecord) return;
      const newcomers = currentMembers.filter((id) => !previousRecord.participants.includes(id));
      if (!newcomers.length) return;
      await deps.messaging.postInteractionSummary(previousRecord, newcomers);
      deps.log("autoresolve handoff chat=" + chatId + " newcomers=" + newcomers.length);
    }
  };
}
