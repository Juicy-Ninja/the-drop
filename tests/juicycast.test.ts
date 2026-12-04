import { describe, expect, it } from "vitest";
import { toSnapshot } from "@/lib/juicycast";

const row = {
  id: "11111111-1111-1111-1111-111111111111",
  org_id: "22222222-2222-2222-2222-222222222222",
  title: "Jazz tickets",
  description: "Lower bowl.",
  terms: null,
  quantity_total: 200,
  quantity_remaining: 73,
  live_at: "2026-12-05T01:30:00Z",
  live_until: "2026-12-05T02:30:00Z",
  redeem_until: "2026-12-05T04:00:00Z",
  status: "live",
  juicycast: true,
  organizations: { name: "Ticket House" },
  locations: { city: "Salt Lake City", region: "UT" },
};

describe("lib/juicycast toSnapshot", () => {
  it("carries the drop as published, with its count and a link back to the drop", () => {
    const s = toSnapshot(row, "https://thedrop.example/");
    expect(s).toMatchObject({
      id: row.id, org_name: "Ticket House", city: "Salt Lake City", state: "UT",
      quantity_total: 200, quantity_remaining: 73, status: "live", juicycast: true,
      url: "https://thedrop.example/drops/11111111-1111-1111-1111-111111111111",
    });
  });

  it("never invents a count: remaining is exactly the reconciled value", () => {
    expect(toSnapshot({ ...row, quantity_remaining: 0, status: "gone" }, "https://x.example").quantity_remaining).toBe(0);
  });

  it("handles a missing org or location", () => {
    const s = toSnapshot({ ...row, organizations: null, locations: null }, "https://x.example");
    expect(s.org_name).toBe("");
    expect(s.city).toBeNull();
  });
});
