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
  defer(delivery: MessageDelivery, copy: MessageCopy): Promise<boolean>;
  invalidate(chatId: string): Promise<void>;
  invalidateAll(): Promise<void>;
  membershipChanged(chatId: string): Promise<void>;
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
  readonly log: (message: string) => void;
  readonly warn: (message: string) => void;
}): AutoresolveCoordinator {
  const queue = new KeyedAsyncQueue();
  const pending = new Map<string, PendingInteraction>();

  const replay = async (chatId: string, reason = "eligibility-lost"): Promise<void> => {
    const state = pending.get(chatId);
    if (!state) return;
    pending.delete(chatId);
    if (state.timer) clearTimeout(state.timer);
    await deps.records.invalidate(chatId);
    await deps.messaging.replayDeferred(state.deliveries);
    deps.log("autoresolve fallback chat=" + chatId + " reason=" + reason);
  };

  const finish = async (chatId: string): Promise<void> => {
    await queue.enqueue("autoresolve:" + chatId, async () => {
      const state = pending.get(chatId);
      if (!state) return;
      if (!(await deps.lifecycle.eligible(chatId))) { await replay(chatId, "eligibility-lost"); return; }
      deps.log("autoresolve resolving chat=" + chatId + " lines=" + state.deliveries.length);
      try {
        const participants = await Promise.all(state.participants.map(async (id) => ({ id, name: await deps.nameOf(id) })));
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
        if (!(await deps.lifecycle.eligible(chatId))) {
          await replay(chatId, "eligibility-lost-after-resolution");
          return;
        }
        await deps.messaging.postInteractionSummary(record);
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
    defer: (delivery, copy) => queue.enqueue("autoresolve:" + delivery.chatId, async () => {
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
        const previous = prior.find((record) => record.chatId === delivery.chatId &&
          record.participants.some((id) => participants.includes(id)));
        const candidate = await deps.records.begin({
          chatId: delivery.chatId, participants, at: delivery.timestamp,
          ...(previous ? { continuedFrom: previous.id } : {}),
        });
        state = { chatId: delivery.chatId, participants, candidate, deliveries: [] };
        pending.set(delivery.chatId, state);
        deps.log("autoresolve waiting chat=" + delivery.chatId + " participants=" + participants.length);
      }
      if (!state.deliveries.some((item) => item.id === delivery.id)) state.deliveries.push(delivery);
      schedule(state);
      return true;
    }),
    invalidate: (chatId) => queue.enqueue("autoresolve:" + chatId, async () => {
      deps.log("autoresolve invalidated chat=" + chatId + " reason=membership-change");
      await replay(chatId, "membership-change");
    }),
    invalidateAll: async () => {
      for (const chatId of [...pending.keys()]) await replay(chatId);
    },
    membershipChanged: async (chatId) => {
      await queue.enqueue("autoresolve:" + chatId, async () => {
        await replay(chatId, "membership-change");
        const members = await deps.messaging.membersOf(chatId);
        if (members.length < 2) return;
        const histories = await Promise.all(members.map((id) => deps.records.forParticipant(id, 100)));
        const previous = histories.flat().filter((record) => record.chatId === chatId)
          .sort((a, b) => b.closedAt - a.closedAt)[0];
        if (!previous) return;
        const newcomers = members.filter((id) => !previous.participants.includes(id));
        if (!newcomers.length) return;
        await deps.messaging.postInteractionSummary(previous, newcomers);
        deps.log("autoresolve handoff chat=" + chatId + " newcomers=" + newcomers.length);
      });
    },
  };
}
