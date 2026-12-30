import { describe, expect, it } from "vitest";
import { z } from "zod";

import { WORLD_UPDATE_PARAMS } from "./register.ts";

describe("WORLD_UPDATE_PARAMS", () => {
  it("accepts only the arguments belonging to each action", () => {
    expect(WORLD_UPDATE_PARAMS.parse({ action: "check" })).toEqual({
      action: "check",
      layout: "keep",
    });
    expect(
      WORLD_UPDATE_PARAMS.parse({
        action: "show",
        path: "shared/wiki/INDEX.md",
      }),
    ).toEqual({
      action: "show",
      path: "shared/wiki/INDEX.md",
      version: "new",
      layout: "keep",
    });
    expect(WORLD_UPDATE_PARAMS.parse({ action: "finish" })).toEqual({
      action: "finish",
      rehome: "stale",
    });
    expect(WORLD_UPDATE_PARAMS.parse({ action: "conflicts" })).toEqual({
      action: "conflicts",
    });
  });

  it("rejects action-inapplicable arguments and missing show paths", () => {
    expect(
      WORLD_UPDATE_PARAMS.safeParse({
        action: "check",
        path: "shared/wiki/INDEX.md",
      }).success,
    ).toBe(false);
    expect(
      WORLD_UPDATE_PARAMS.safeParse({
        action: "finish",
        layout: "reset",
      }).success,
    ).toBe(false);
    expect(WORLD_UPDATE_PARAMS.safeParse({ action: "show" }).success).toBe(
      false,
    );
    expect(
      WORLD_UPDATE_PARAMS.safeParse({
        action: "conflicts",
        version: "old",
      }).success,
    ).toBe(false);
  });

  it("publishes a separate schema for each action", () => {
    const schema = z.toJSONSchema(WORLD_UPDATE_PARAMS) as {
      oneOf?: unknown[];
      anyOf?: unknown[];
    };
    expect(schema.oneOf ?? schema.anyOf).toHaveLength(5);
  });
});
