import { ApiError } from "@/lib/api/errors";
import { sanitizeText } from "@/lib/sanitize";
import { getServiceClient } from "@/lib/supabase/server";
import { seedDropMeta, seedInventory } from "@/lib/redis";
import { mintCode } from "@/lib/codes";
import { consumeDropAllowance, consumeDropAllowanceN, currentCycle, type OrgLimits } from "@/lib/billing/allowance";
import { upgradeOptions } from "@/lib/billing/tiers";
import { getOrg } from "@/lib/orgs";

/**
 * Drop lifecycle (PRD §4). Local goes draft → scheduled → live → gone|expired,
 * skipping the approval states entirely. Allowance is consumed when a drop is
 * scheduled and never restored on cancel (invariant #2). Once live, quantity,
 * price, terms, and window are frozen by a DB trigger; the API surfaces that as
 * DROP_IMMUTABLE. Adding supply is only ever an Encore (new linked drop); no
 * path raises a counter or restocks.
 */

export interface DropRecord {
  id: string;
  lane: string;
  org_id: string;
  location_id: string | null;
  city_id: string | null;
  status: string;
  title: string;
  description: string;
  terms: string | null;
  image_urls: string[] | null;
  quantity_total: number;
  quantity_remaining: number;
  price_cents: number | null;
  live_at: string | null;
  live_until: string | null;
  redeem_from: string | null;
  redeem_until: string | null;
  redeem_days: number[] | null;
  redeem_time_start: string | null;
  redeem_time_end: string | null;
  parent_drop_id: string | null;
  duplicated_from_id: string | null;
  gone_at: string | null;
  juicycast: boolean;
  on_app: boolean;
  created_by: string;
  created_at: string;
}

export const DROP_COLUMNS =
  "id, lane, org_id, location_id, city_id, status, title, description, terms, image_urls, quantity_total, quantity_remaining, price_cents, live_at, live_until, redeem_from, redeem_until, redeem_days, redeem_time_start, redeem_time_end, parent_drop_id, duplicated_from_id, gone_at, juicycast, on_app, created_by, created_at";

export async function getDrop(dropId: string): Promise<DropRecord> {
  const { data, error } = await getServiceClient().from("drops").select(DROP_COLUMNS).eq("id", dropId).maybeSingle();
  if (error) throw new Error(`load drop failed: ${error.message}`);
  if (!data) throw new ApiError("NOT_FOUND", "No such drop.");
  return data as DropRecord;
}

function mapWriteError(error: { code?: string; message: string }): ApiError | null {
  if (error.code === "P0001") {
    if (/immutable/i.test(error.message)) return new ApiError("DROP_IMMUTABLE", "This drop is live and can no longer be edited. Create an Encore instead.");
    if (/Counters never/i.test(error.message)) return new ApiError("DROP_IMMUTABLE", "Counters never go up. Create an Encore.");
    if (/Local drops never enter/i.test(error.message)) return new ApiError("VALIDATION_ERROR", error.message);
    if (/Invalid drop status transition/i.test(error.message)) return new ApiError("VALIDATION_ERROR", error.message);
  }
  if (error.code === "23514" && /drops_runs_somewhere/.test(error.message)) {
    return new ApiError("VALIDATION_ERROR", "A drop runs on The Drop app, JuicyCast, or both.", { body: [{ path: "on_app", message: "pick at least one" }] });
  }
  return null;
}

export interface CreateDropInput {
  location_id: string;
  title: string;
  description: string;
  terms?: string | null;
  quantity_total: number;
  live_at?: string | null;
  live_until?: string | null;
  redeem_from?: string | null;
  redeem_until?: string | null;
  redeem_days?: number[] | null;
  redeem_time_start?: string | null;
  redeem_time_end?: string | null;
  image_urls?: string[];
  juicycast?: boolean;
  on_app?: boolean;
}

/** Resolve the org that owns a location (drops are created from a location). */
async function locationOrg(locationId: string): Promise<{ org_id: string; city_id: string | null }> {
  const { data, error } = await getServiceClient().from("locations").select("org_id, city_id").eq("id", locationId).maybeSingle();
  if (error) throw new Error(`load location failed: ${error.message}`);
  if (!data) throw new ApiError("NOT_FOUND", "No such location.");
  return { org_id: data.org_id as string, city_id: (data.city_id as string | null) ?? null };
}

/** Create a Local drop as a draft. Allowance is NOT consumed until scheduled. */
export async function createDraft(userId: string, input: CreateDropInput): Promise<DropRecord> {
  const { org_id, city_id } = await locationOrg(input.location_id);
  const title = sanitizeText(input.title, 140);
  const description = sanitizeText(input.description, 4000);
  if (!title || !description) {
    throw new ApiError("VALIDATION_ERROR", "Title and description are required.", { body: [{ path: "title", message: "required" }] });
  }
  const { data, error } = await getServiceClient()
    .from("drops")
    .insert({
      lane: "local",
      org_id,
      location_id: input.location_id,
      city_id,
      status: "draft",
      title,
      description,
      terms: input.terms ? sanitizeText(input.terms, 4000) : null,
      image_urls: input.image_urls ?? null,
      quantity_total: input.quantity_total,
      quantity_remaining: input.quantity_total,
      price_cents: null, // local has no price
      live_at: input.live_at ?? null,
      live_until: input.live_until ?? null,
      redeem_from: input.redeem_from ?? null,
      redeem_until: input.redeem_until ?? null,
      redeem_days: input.redeem_days ?? null,
      redeem_time_start: input.redeem_time_start ?? null,
      redeem_time_end: input.redeem_time_end ?? null,
      juicycast: input.juicycast ?? false,
      on_app: input.on_app ?? true,
      created_by: userId,
    })
    .select(DROP_COLUMNS)
    .single();
  if (error) {
    const mapped = mapWriteError(error);
    if (mapped) throw mapped;
    throw new Error(`create drop failed: ${error.message}`);
  }
  return data as DropRecord;
}

export interface PatchDropInput {
  title?: string;
  description?: string;
  terms?: string | null;
  quantity_total?: number;
  live_at?: string | null;
  live_until?: string | null;
  redeem_from?: string | null;
  redeem_until?: string | null;
  redeem_days?: number[] | null;
  redeem_time_start?: string | null;
  redeem_time_end?: string | null;
  image_urls?: string[];
  juicycast?: boolean;
  on_app?: boolean;
}

/** Edit an unscheduled/scheduled drop's fields. Live drops → DROP_IMMUTABLE. */
export async function patchDraft(dropId: string, patch: PatchDropInput): Promise<DropRecord> {
  const update: Record<string, unknown> = {};
  if (patch.title !== undefined) update.title = sanitizeText(patch.title, 140);
  if (patch.description !== undefined) update.description = sanitizeText(patch.description, 4000);
  if (patch.terms !== undefined) update.terms = patch.terms ? sanitizeText(patch.terms, 4000) : null;
  if (patch.quantity_total !== undefined) {
    update.quantity_total = patch.quantity_total;
    update.quantity_remaining = patch.quantity_total; // pre-live, remaining tracks total
  }
  if (patch.live_at !== undefined) update.live_at = patch.live_at;
  if (patch.live_until !== undefined) update.live_until = patch.live_until;
  if (patch.redeem_from !== undefined) update.redeem_from = patch.redeem_from;
  if (patch.redeem_until !== undefined) update.redeem_until = patch.redeem_until;
  if (patch.redeem_days !== undefined) update.redeem_days = patch.redeem_days;
  if (patch.redeem_time_start !== undefined) update.redeem_time_start = patch.redeem_time_start;
  if (patch.redeem_time_end !== undefined) update.redeem_time_end = patch.redeem_time_end;
  if (patch.image_urls !== undefined) update.image_urls = patch.image_urls;
  if (patch.juicycast !== undefined) update.juicycast = patch.juicycast;
  if (patch.on_app !== undefined) update.on_app = patch.on_app;
  if (Object.keys(update).length === 0) return getDrop(dropId);
  update.updated_at = new Date().toISOString();

  const { data, error } = await getServiceClient().from("drops").update(update).eq("id", dropId).select(DROP_COLUMNS).single();
  if (error) {
    const mapped = mapWriteError(error);
    if (mapped) throw mapped;
    throw new Error(`patch drop failed: ${error.message}`);
  }
  return data as DropRecord;
}

/** The 402 upgrade payload for the drop cap, from the org's stored limits. */
function dropCapError(org: OrgLimits & { tier: string }, dropsUsed: number): ApiError {
  const cycle = currentCycle(org.cycle_anchor_at);
  const { options, enterprise_contact } = upgradeOptions(org.tier, "drops", cycle.end);
  return new ApiError("ALLOWANCE_EXHAUSTED", `You've used all ${org.drops_per_cycle} drops this cycle.`, {
    current_tier: org.tier,
    drops_used: dropsUsed,
    drops_per_cycle: org.drops_per_cycle,
    cycle_ends_at: cycle.end,
    upgrade_options: options,
    enterprise_contact,
  });
}

/**
 * Schedule a draft: consume allowance (402 at cap), then transition to
 * scheduled. Consumption is authoritative and happens FIRST, so a capped org
 * never gets a scheduled drop. Requires the go-live and redemption window.
 */
export async function scheduleDrop(dropId: string): Promise<DropRecord> {
  const drop = await getDrop(dropId);
  if (drop.status !== "draft") {
    throw new ApiError("VALIDATION_ERROR", `Only a draft can be scheduled (this drop is ${drop.status}).`);
  }
  if (!drop.live_at || !drop.redeem_from || !drop.redeem_until) {
    throw new ApiError("VALIDATION_ERROR", "Set the go-live time and redemption window before scheduling.", {
      body: [{ path: "live_at", message: "required to schedule" }],
    });
  }
  if (!drop.location_id) throw new ApiError("VALIDATION_ERROR", "A local drop needs a location.");

  const org = await getOrg(drop.org_id);
  const consumed = await consumeDropAllowance(org, drop.location_id);
  if (!consumed.ok) {
    throw dropCapError(org, org.drops_per_cycle);
  }

  const { data, error } = await getServiceClient().from("drops").update({ status: "scheduled", updated_at: new Date().toISOString() }).eq("id", dropId).select(DROP_COLUMNS).single();
  if (error) {
    const mapped = mapWriteError(error);
    if (mapped) throw mapped;
    throw new Error(`schedule drop failed: ${error.message}`);
  }
  return data as DropRecord;
}

/**
 * Cancel a scheduled drop back to draft. Allowance is NOT restored — a
 * cancelled drop still consumed its allowance (prevents create/cancel farming).
 */
export async function cancelDrop(dropId: string): Promise<DropRecord> {
  const { data, error } = await getServiceClient().from("drops").update({ status: "draft", updated_at: new Date().toISOString() }).eq("id", dropId).select(DROP_COLUMNS).single();
  if (error) {
    const mapped = mapWriteError(error);
    if (mapped) throw mapped;
    throw new Error(`cancel drop failed: ${error.message}`);
  }
  return data as DropRecord;
}

/** The schedule fields a clone can be born with (bulk duplicate). Absent → a
 *  blank draft the operator schedules by hand. */
interface CloneSchedule {
  live_at: string;
  live_until: string | null;
  redeem_from: string;
  redeem_until: string;
  redeem_days: number[] | null;
  redeem_time_start: string | null;
  redeem_time_end: string | null;
}

async function cloneToDraft(
  source: DropRecord,
  userId: string,
  extra: { parent_drop_id?: string; duplicated_from_id?: string; schedule?: CloneSchedule },
): Promise<DropRecord> {
  const s = extra.schedule;
  const { data, error } = await getServiceClient()
    .from("drops")
    .insert({
      lane: source.lane,
      org_id: source.org_id,
      location_id: source.location_id,
      city_id: source.city_id,
      status: "draft",
      title: source.title,
      description: source.description,
      terms: source.terms,
      image_urls: source.image_urls,
      quantity_total: source.quantity_total,
      quantity_remaining: source.quantity_total,
      price_cents: source.price_cents,
      juicycast: source.juicycast, // where it runs carries to the copy; editable until go-live
      on_app: source.on_app,
      // A plain clone/encore is scheduled to a NEW date by hand (all null). A bulk
      // duplicate is born with its shifted schedule and is transitioned in one step.
      live_at: s?.live_at ?? null,
      live_until: s?.live_until ?? null,
      redeem_from: s?.redeem_from ?? null,
      redeem_until: s?.redeem_until ?? null,
      redeem_days: s?.redeem_days ?? null,
      redeem_time_start: s?.redeem_time_start ?? null,
      redeem_time_end: s?.redeem_time_end ?? null,
      parent_drop_id: extra.parent_drop_id ?? null,
      duplicated_from_id: extra.duplicated_from_id ?? null,
      created_by: userId,
    })
    .select(DROP_COLUMNS)
    .single();
  if (error) throw new Error(`clone drop failed: ${error.message}`);
  return data as DropRecord;
}

/** Duplicate any drop to a new draft. Consumes allowance only when scheduled. */
export async function duplicateDrop(dropId: string, userId: string): Promise<DropRecord> {
  const source = await getDrop(dropId);
  return cloneToDraft(source, userId, { duplicated_from_id: source.id });
}

/**
 * Bulk duplicate: schedule N copies of a drop to N go-live dates in one action
 * (e.g. the four Tuesdays of the month). Still duplicate, NOT a recurrence rule
 * — N discrete scheduled copies, no stored cadence. Each copy's redemption
 * window is the source's window shifted to the new go-live by the same offsets,
 * so a Tuesday-lunch drop lands at the same time of day on every chosen date.
 *
 * All-or-nothing on the allowance cap (invariant #2 forbids restoring a partial
 * consume): the whole batch consumes atomically or nothing schedules. An
 * operator never ends up with three of four Tuesdays and no signal which failed.
 */
export async function bulkDuplicateSchedule(dropId: string, userId: string, scheduleAt: string[]): Promise<DropRecord[]> {
  const source = await getDrop(dropId);
  const n = scheduleAt.length;
  if (n < 1) throw new ApiError("VALIDATION_ERROR", "Provide at least one go-live date.");
  if (source.lane !== "local") throw new ApiError("VALIDATION_ERROR", "Only Local drops can be scheduled.");
  if (!source.location_id) throw new ApiError("VALIDATION_ERROR", "A local drop needs a location.");
  // The window is shifted from the source, so the source must carry one.
  if (!source.live_at || !source.redeem_from || !source.redeem_until) {
    throw new ApiError("VALIDATION_ERROR", "The source drop has no schedule to shift. Set its go-live and redemption window first, then bulk-duplicate.");
  }
  const t0 = new Date(source.live_at).getTime();
  const rfOff = new Date(source.redeem_from).getTime() - t0;
  const ruOff = new Date(source.redeem_until).getTime() - t0;
  const luOff = source.live_until ? new Date(source.live_until).getTime() - t0 : null;

  // Shift the schedule to each requested date; reject bad or past dates up front.
  const now = Date.now();
  const schedules: CloneSchedule[] = scheduleAt.map((raw) => {
    const t = new Date(raw).getTime();
    if (Number.isNaN(t)) throw new ApiError("VALIDATION_ERROR", `Not a valid go-live date: ${raw}`);
    if (t <= now) throw new ApiError("VALIDATION_ERROR", `Go-live date is in the past: ${raw}`);
    return {
      live_at: new Date(t).toISOString(),
      live_until: luOff === null ? null : new Date(t + luOff).toISOString(),
      redeem_from: new Date(t + rfOff).toISOString(),
      redeem_until: new Date(t + ruOff).toISOString(),
      redeem_days: source.redeem_days,
      redeem_time_start: source.redeem_time_start,
      redeem_time_end: source.redeem_time_end,
    };
  });

  const svc = getServiceClient();

  // 1) Create the draft clones (schedule set, no allowance yet). Drafts are
  //    disposable pre-schedule, so any failure rolls them back cleanly.
  const drafts: DropRecord[] = [];
  try {
    for (const schedule of schedules) {
      drafts.push(await cloneToDraft(source, userId, { duplicated_from_id: source.id, schedule }));
    }
  } catch (e) {
    if (drafts.length) await svc.from("drops").delete().in("id", drafts.map((d) => d.id));
    throw e;
  }
  const draftIds = drafts.map((d) => d.id);

  // 2) Consume the whole batch atomically. At the cap, delete the drafts and
  //    refuse — nothing is scheduled, nothing is consumed.
  const org = await getOrg(source.org_id);
  const consumed = await consumeDropAllowanceN(org, source.location_id, n);
  if (!consumed.ok) {
    await svc.from("drops").delete().in("id", draftIds);
    throw dropCapError(org, org.drops_per_cycle);
  }

  // 3) Transition all N draft → scheduled in one statement — a uniform
  //    transition (per-row schedule is already set), so it matches the N
  //    allowance drops just consumed.
  const { data, error } = await svc
    .from("drops")
    .update({ status: "scheduled", updated_at: new Date().toISOString() })
    .in("id", draftIds)
    .eq("status", "draft")
    .select(DROP_COLUMNS);
  if (error) {
    const mapped = mapWriteError(error);
    if (mapped) throw mapped;
    throw new Error(`bulk schedule failed: ${error.message}`);
  }
  return (data as DropRecord[]) ?? [];
}

/**
 * Encore: the ONLY mechanism for adding supply. Available only from `gone`.
 * Marks the parent `encore_pending` and creates a NEW linked drop with
 * parent_drop_id set. The parent's quantity is never touched.
 */
export async function encoreDrop(dropId: string, userId: string): Promise<DropRecord> {
  const source = await getDrop(dropId);
  if (source.status !== "gone") {
    throw new ApiError("VALIDATION_ERROR", "An Encore is available only for a Gone drop.");
  }
  const { error: tErr } = await getServiceClient().from("drops").update({ status: "encore_pending", updated_at: new Date().toISOString() }).eq("id", source.id);
  if (tErr) {
    const mapped = mapWriteError(tErr);
    if (mapped) throw mapped;
    throw new Error(`encore transition failed: ${tErr.message}`);
  }
  return cloneToDraft(source, userId, { parent_drop_id: source.id });
}

// ---------------------------------------------------------------------------
// Scheduler jobs (PRD/DATA-MODEL §18). Run every 15s by an external ticker in
// production; invoked directly by the admin tick route and the gate here.
// ---------------------------------------------------------------------------

/** Go-live: scheduled drops whose live_at has passed → live, and seed Redis. */
export async function runGoLive(now: Date = new Date()): Promise<{ went_live: string[] }> {
  const svc = getServiceClient();
  const { data, error } = await svc
    .from("drops")
    .select("id, quantity_total, title, live_until, redeem_until")
    .eq("status", "scheduled")
    .lte("live_at", now.toISOString());
  if (error) throw new Error(`go-live query failed: ${error.message}`);

  const wentLive: string[] = [];
  for (const d of data ?? []) {
    const id = d.id as string;
    // Concurrency-safe transition, and the code is generated HERE (go-live),
    // not at create, so a code never sits on a scheduled drop before it opens.
    // The UPDATE is conditional on the row still being 'scheduled' and RETURNS
    // the row: under two simultaneous tickers exactly one wins. The code must
    // be unique across concurrently-live drops at the location (partial unique
    // index drops_live_code_per_location); on the rare collision we regenerate.
    let won: { id: string }[] | null = null;
    let liveCode = "";
    for (let attempt = 0; attempt < 6 && !won; attempt++) {
      liveCode = mintCode();
      const { data: rows, error: uErr } = await svc
        .from("drops")
        .update({ status: "live", code: liveCode, updated_at: now.toISOString() })
        .eq("id", id)
        .eq("status", "scheduled")
        .select("id");
      if (uErr) {
        if (uErr.code === "23505") continue; // code collided with a live drop; retry
        console.error(`[go-live] ${id} failed`, uErr.message);
        break;
      }
      won = (rows as { id: string }[]) ?? null;
    }
    if (!won || won.length === 0) continue; // lost the race or exhausted retries
    // Seed Redis inventory + meta (the catch contract consumes both). SET NX on
    // inventory is a second guard. Meta carries the code so a catch inherits it.
    const qt = d.quantity_total as number;
    const liveUntil = d.live_until as string | null;
    await seedInventory(id, qt);
    await seedDropMeta(id, {
      qt,
      lu: liveUntil ? new Date(liveUntil).getTime() : null,
      ru: (d.redeem_until as string | null) ?? null,
      title: d.title as string,
      code: liveCode,
    });
    wentLive.push(id);
  }

  // Fan-out is QUEUED, not synchronous: enqueue drop-live notification rows (a
  // DB write only — no SMS/push/email call here), so a slow or failing provider
  // can never delay or block the go-live transition above. The dispatcher sends
  // them separately. Enqueue is idempotent (dedup) and best-effort: a failure to
  // enqueue must not undo a drop that is already live.
  const { enqueueDropLive } = await import("@/lib/notifications");
  for (const id of wentLive) {
    try {
      await enqueueDropLive(id);
    } catch (e) {
      console.error(`[go-live] drop-live enqueue failed for ${id} (drop is live regardless)`, e instanceof Error ? e.message : e);
    }
  }
  return { went_live: wentLive };
}

/** Close: live drops past their window → gone (sold out) or expired (remaining). */
export async function runClose(now: Date = new Date()): Promise<{ gone: string[]; expired: string[] }> {
  const svc = getServiceClient();
  const { data, error } = await svc
    .from("drops")
    .select("id, quantity_remaining, live_until")
    .eq("status", "live");
  if (error) throw new Error(`close query failed: ${error.message}`);

  const gone: string[] = [];
  const expired: string[] = [];
  for (const d of data ?? []) {
    const id = d.id as string;
    const remaining = d.quantity_remaining as number;
    const liveUntil = d.live_until as string | null;
    const windowPassed = liveUntil !== null && new Date(liveUntil) <= now;
    // Same concurrency-safe pattern: conditional on status='live', returning
    // the row, so exactly one ticker closes a given drop.
    if (remaining <= 0) {
      const { data: w, error: wErr } = await svc.from("drops").update({ status: "gone", gone_at: now.toISOString(), updated_at: now.toISOString() }).eq("id", id).eq("status", "live").select("id");
      if (wErr) throw new Error(`close-to-gone failed for drop ${id}: ${wErr.message}`);
      if (w && w.length > 0) gone.push(id);
    } else if (windowPassed) {
      const { data: w, error: wErr } = await svc.from("drops").update({ status: "expired", updated_at: now.toISOString() }).eq("id", id).eq("status", "live").select("id");
      if (wErr) throw new Error(`close-to-expired failed for drop ${id}: ${wErr.message}`);
      if (w && w.length > 0) expired.push(id);
    }
  }
  return { gone, expired };
}
