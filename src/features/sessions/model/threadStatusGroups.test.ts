import { describe, expect, it } from "vitest";
import { orderThreadsByStatus, threadStatusGroup } from "./threadStatusGroups";

describe("thread status groups", () => {
  const sets = {
    needsInput: new Set(["b"]),
    working: new Set(["d", "b"]),
    finished: new Set(["e"]),
  };
  const statusOf = (id: string) => threadStatusGroup(id, sets);

  it("prefers needs-input over working", () => {
    expect(statusOf("b")).toBe("needs-input");
    expect(statusOf("d")).toBe("working");
    expect(statusOf("e")).toBe("finished");
    expect(statusOf("a")).toBeUndefined();
  });

  it("puts waiting, working and unread threads first and keeps recency", () => {
    const threads = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
    expect(orderThreadsByStatus(threads, statusOf).map((t) => t.id)).toEqual([
      "b",
      "d",
      "e",
      "a",
      "c",
      "f",
    ]);
  });

  it("keeps pinned threads first so paging never drops them", () => {
    const threads = [
      { id: "a" },
      { id: "p1", pinned: true },
      { id: "d" },
      { id: "p2", pinned: true },
      { id: "b" },
    ];
    expect(orderThreadsByStatus(threads, statusOf).map((t) => t.id)).toEqual([
      "p1",
      "p2",
      "b",
      "d",
      "a",
    ]);
  });
});
