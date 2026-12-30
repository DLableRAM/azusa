# Autoresolve interaction record boundary

This note defines the first implementation boundary for NPC autoresolution. It is intentionally separate from the resolver prompt/model integration and from character activity execution.

## Purpose

Autoresolution condenses an NPC-to-NPC interaction into a durable account of what happened and what the participants intend to do next. It closes the current interaction instead of generating a sequence of simulated chat messages.

The interaction record is shared history. It is not a transcript, a character's private memory, or an activity/task.

## Responsibilities

The interaction layer owns:

- A stable identity for an interaction, independent of the current huddle or chat ID.
- The participant set and the interaction's lifecycle state.
- A compact account of committed social/informational developments.
- Intention changes agreed or established during the interaction.
- Continuation lineage when a later interaction builds on a previously closed one.
- A way to determine whether a result is still valid before it is committed.

The interaction layer does **not** own:

- Character movement, travel, scheduling, or activity execution.
- Desire/task/activity scheduling or fulfillment.
- Individual character long-term memory or private beliefs.
- Discord or other externally linked conversations.
- Full message transcript storage or delivery.

## Intention boundary

An autoresolution may establish or update intentions, for example that two characters have agreed to visit a place or that one intends to speak to someone later.

Those intentions are outcomes of the interaction, not commands to execute immediately. The resolver must not move characters, start activities, or directly manipulate task state. Existing character behavior and activity systems remain responsible for deciding when and how an intention is acted upon.

This keeps the social resolution bounded and allows future group-activity behavior to consume intentions without requiring a second activity engine.

## Lifecycle

1. An eligible, simulated huddle is identified as an autoresolve candidate.
2. The current participant set and relevant interaction version are captured.
3. A resolver may later produce one compact interaction outcome, including intention changes.
4. Before commit, eligibility and participant/version state are checked again. A stale result is discarded and normal Perception takes over.
5. A successful result is committed as a closed interaction record. The interaction is not left running as a simulated chat.
6. A later participant or follow-up can either:
   - start normal roleplay with the shared record supplied as context, or
   - start a new autoresolution that references the prior record and includes the expanded participant set, if every participant is eligible.

A continuation should be a new record linked to the previous record rather than mutating a closed record. This preserves the history of what was resolved at each point.

## Initial eligibility boundary

The first runtime integration should only consider active huddles with at least two participants. Every participant must be a current cast character, onstage and simulated, have autoresolve enabled, and not be human-controlled. Any huddle linked to an external bridge (including Discord) is excluded.

World-level autoresolve must also be enabled. If any condition fails, use the ordinary roleplay/Perception path.

## Handoff and failure behavior

- A human joining, a participant becoming human-controlled, a participant leaving, or an autoresolve preference changing invalidates an in-flight result.
- Revalidate immediately before committing so a stale resolver cannot overwrite a newer interaction state.
- On timeout, model failure, or loss of eligibility, fall back to normal Perception; do not silently drop the interaction.
- Persist committed records so a Gateway restart does not erase resolved history.
- Keep interaction records independent from individual memory. The context engine may expose relevant shared records to participants, while later memory integration decides what each character personally remembers or believes.

## Deliberate non-goals for the first slice

- Generating summaries or intentions with a model.
- Applying intentions to desires, tasks, movement, or activities.
- Writing interaction summaries directly into each participant's long-term memory.
- Replacing huddles, Messaging, Perception, or the upstream activity system.
- Introducing a separate autoresolve model setting.

These boundaries allow the persistent record and lifecycle foundation to be reviewed independently before resolver generation and context integration are added.
