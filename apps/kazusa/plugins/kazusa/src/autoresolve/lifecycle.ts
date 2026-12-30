import type { InteractionRecords } from "../interactions/records.ts";
import type { Messaging } from "../messaging/messaging.ts";
import type { Stage } from "../stage/stage.ts";

/** The live policy and state needed to decide whether a chat may resolve. */
export interface AutoresolveLifecycleDeps {
  readonly records: InteractionRecords;
  readonly messaging: Pick<Messaging, "membersOf">;
  readonly stage: Pick<Stage, "isSimulated" | "allowsAutoresolve">;
  readonly cast: () => ReadonlySet<string>;
  readonly enabled: () => boolean;
  readonly externallyLinked: (chatId: string) => boolean;
}

/**
 * Eligibility is deliberately read at the point of use, rather than cached:
 * world settings, cast, stage and bridge links can all change while a caller
 * is preparing an interaction. Only canonical first-party chat ids qualify.
 */
export interface AutoresolveLifecycle {
  eligible(chatId: string): Promise<boolean>;
  eligibleParticipants(chatId: string, participants: readonly string[]): Promise<boolean>;
  invalidate(chatId: string): Promise<void>;
  invalidateAll(): Promise<void>;
}

const FIRST_PARTY_CHAT = /^(?:direct|group|huddle):[^:]+$/;

export function createAutoresolveLifecycle(
  deps: AutoresolveLifecycleDeps,
): AutoresolveLifecycle {
  const eligibleParticipants = async (chatId: string, participants: readonly string[]): Promise<boolean> => {
    if (!deps.enabled() || deps.externallyLinked(chatId)) return false;
    if (!FIRST_PARTY_CHAT.test(chatId) || participants.length < 2) return false;
    const current = await deps.messaging.membersOf(chatId);
    if (!chatId.startsWith("huddle:") &&
      (current.length !== participants.length || current.some((id) => !participants.includes(id)))) return false;
    // A huddle may have gained or lost participants while its previous
    // encounter is being closed. Validate both the captured cast and everyone
    // currently present: eligible NPC arrivals can begin the next encounter,
    // while a human or opted-out arrival forces normal Perception.
    const toValidate = [...new Set([...participants, ...current])];
    const cast = deps.cast();
    if (toValidate.some((id) => !cast.has(id))) return false;
    const simulated = await Promise.all(
      toValidate.map(async (id) =>
        (await deps.stage.isSimulated(id)) &&
        (await deps.stage.allowsAutoresolve(id)),
      ),
    );
    return simulated.every(Boolean);
  };
  const eligible = async (chatId: string): Promise<boolean> =>
    eligibleParticipants(chatId, await deps.messaging.membersOf(chatId));

  return {
    eligible,
    eligibleParticipants,
    invalidate: (chatId) => deps.records.invalidate(chatId),
    invalidateAll: () => deps.records.invalidateAll(),
  };
}
