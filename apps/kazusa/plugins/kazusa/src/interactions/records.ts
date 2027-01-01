import { randomUUID } from "node:crypto";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/core";
import { z } from "zod";
import type { StateStore } from "../state.ts";
import type { LogWindow } from "../messaging/message-database.ts";

/** An intention established by a resolved social interaction, not an action. */
export interface InteractionIntention {
  readonly characterId: string;
  readonly description: string;
}

/** The compact social outcome produced by a future autoresolve model call. */
export interface InteractionOutcome {
  readonly summary: string;
  readonly intentions: readonly InteractionIntention[];
}

/**
 * A closed, shared account of one interaction. It is deliberately not a chat
 * transcript, activity, task, or character memory.
 */
export interface InteractionRecord {
  readonly id: string;
  /** Canonical conversation that produced this shared record. */
  readonly chatId?: string;
  readonly participants: readonly string[];
  readonly startedAt: number;
  readonly closedAt: number;
  readonly summary: string;
  readonly intentions: readonly InteractionIntention[];
  /** A prior closed interaction this one continues, if any. */
  readonly continuedFrom?: string;
}

export type InteractionStore = StateStore<InteractionRecord>;

const PARTICIPANT_ID = z.string().min(1).max(128);
export const InteractionOutcomeSchema = z.strictObject({
  summary: z.string().trim().min(1).max(8_000),
  intentions: z.array(
    z.strictObject({
      characterId: PARTICIPANT_ID,
      description: z.string().trim().min(1).max(1_000),
    }),
  ).max(64),
});

export interface InteractionCandidate {
  /** Current chat/huddle identity, used only to guard this in-flight attempt. */
  readonly chatId: string;
  /** Changes whenever the candidate is replaced or invalidated. */
  readonly generation: number;
  /** World-wide policy generation captured when this candidate began. */
  readonly policyGeneration: number;
  readonly participants: readonly string[];
  readonly startedAt: number;
  readonly continuedFrom?: string;
}

export interface InteractionRecords {
  /** Starts a guarded resolution attempt for this exact participant set. */
  begin(input: {
    readonly chatId: string;
    readonly participants: readonly string[];
    readonly at: number;
    readonly continuedFrom?: string;
  }): Promise<InteractionCandidate>;
  /** Invalidates any in-flight attempt for this chat. */
  invalidate(chatId: string): Promise<void>;
  /** Invalidates every in-flight candidate, e.g. after a world-wide policy change. */
  invalidateAll(): Promise<void>;
  /**
   * Commits a closed interaction only if its candidate is still current.
   * Returns undefined when membership or lifecycle changed in the meantime.
   */
  commit(
    candidate: InteractionCandidate,
    outcome: InteractionOutcome,
    closedAt: number,
  ): Promise<InteractionRecord | undefined>;
  lookup(id: string): Promise<InteractionRecord | undefined>;
  /** Shared interaction records involving this character, newest first. */
  forParticipant(
    characterId: string,
    limit?: number,
  ): Promise<readonly InteractionRecord[]>;
  /** Closed interactions in a timeline window, newest first. */
  log(window: LogWindow): Promise<readonly InteractionRecord[]>;
}

function sameMembers(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

/**
 * Persistent interaction history plus an in-process generation guard. A
 * candidate is intentionally ephemeral: a Gateway restart drops unfinished
 * work, while every committed interaction survives in the retained store.
 */
export function createInteractionRecords(
  store: InteractionStore,
): InteractionRecords {
  const queue = new KeyedAsyncQueue();
  const generations = new Map<string, number>();
  let policyGeneration = 0;
  const active = new Map<string, InteractionCandidate>();

  const serial = <T>(chatId: string, work: () => Promise<T>): Promise<T> =>
    queue.enqueue(`interaction:${chatId}`, work);

  return {
    begin: (input) =>
      serial(input.chatId, async () => {
        const participants = [...new Set(input.participants)].sort();
        if (participants.length < 2)
          throw new Error("An interaction needs at least two participants.");
        if (participants.length !== input.participants.length)
          throw new Error("Interaction participants must be distinct.");
        participants.forEach((id) => PARTICIPANT_ID.parse(id));
        if (!Number.isFinite(input.at))
          throw new Error("Interaction start time must be finite.");
        if (input.continuedFrom) {
          const parent = await store.lookup(input.continuedFrom);
          if (!parent)
            throw new Error("The interaction being continued does not exist.");
        }
        const generation = (generations.get(input.chatId) ?? 0) + 1;
        generations.set(input.chatId, generation);
        const candidate: InteractionCandidate = {
          chatId: input.chatId,
          generation,
          policyGeneration,
          participants,
          startedAt: input.at,
          ...(input.continuedFrom
            ? { continuedFrom: input.continuedFrom }
            : {}),
        };
        active.set(input.chatId, candidate);
        return candidate;
      }),

    invalidate: (chatId) =>
      serial(chatId, async () => {
        generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
        active.delete(chatId);
      }),

    invalidateAll: async () => {
      policyGeneration += 1;
      await Promise.all([...active.keys()].map((chatId) =>
        serial(chatId, async () => {
          generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
          active.delete(chatId);
        }),
      ));
    },

    commit: (candidate, input, closedAt) =>
      serial(candidate.chatId, async () => {
        const current = active.get(candidate.chatId);
        if (
          !current ||
          current.generation !== candidate.generation ||
          candidate.policyGeneration !== policyGeneration ||
          !sameMembers(current.participants, candidate.participants) ||
          !sameMembers(candidate.participants, [...candidate.participants].sort()) ||
          !Number.isFinite(closedAt) ||
          closedAt < candidate.startedAt
        )
          return undefined;

        const outcome = InteractionOutcomeSchema.parse(input);
        if (
          outcome.intentions.some(
            ({ characterId }) => !candidate.participants.includes(characterId),
          )
        )
          throw new Error("An intention must belong to an interaction participant.");

        const record: InteractionRecord = {
          id: randomUUID(),
          chatId: candidate.chatId,
          participants: [...candidate.participants],
          startedAt: candidate.startedAt,
          closedAt,
          summary: outcome.summary,
          intentions: outcome.intentions,
          ...(candidate.continuedFrom
            ? { continuedFrom: candidate.continuedFrom }
            : {}),
        };
        await store.register(record.id, record);
        // The queue prevents invalidate/begin from racing this commit.
        active.delete(candidate.chatId);
        return record;
      }),

    lookup: (id) => store.lookup(id),

    log: async (window) => (await store.entries())
      .map(({ value }) => value)
      .filter((record) =>
        (window.before === undefined || record.closedAt < window.before) &&
        (window.after === undefined || record.closedAt > window.after) &&
        (!window.actors || record.participants.some((id) => window.actors!.includes(id))) &&
        !(window.without && record.participants.some((id) => window.without!.includes(id))),
      )
      .sort((a, b) => b.closedAt - a.closedAt)
      .slice(0, window.limit),

    forParticipant: async (characterId, limit = 20) => {
      PARTICIPANT_ID.parse(characterId);
      if (!Number.isInteger(limit) || limit < 0)
        throw new Error("Interaction history limit must be a non-negative integer.");
      const records = (await store.entries())
        .map(({ value }) => value)
        .filter((record) => record.participants.includes(characterId))
        .sort((left, right) => right.closedAt - left.closedAt);
      return records.slice(0, limit);
    },
  };
}


const SHARED_INTERACTION_RECORDS = Symbol.for("kazusa.interactions.records");

/** One lifecycle guard shared by every plugin registration in this process. */
export function sharedInteractionRecords(
  store: InteractionStore,
): InteractionRecords {
  const scope = globalThis as typeof globalThis & {
    [SHARED_INTERACTION_RECORDS]?: InteractionRecords;
  };
  return (scope[SHARED_INTERACTION_RECORDS] ??= createInteractionRecords(store));
}
