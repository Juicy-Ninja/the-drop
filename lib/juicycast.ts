import { getEnv } from "@/lib/env";
import { getServiceClient } from "@/lib/supabase/server";

/**
 * JuicyCast: drops a merchant chose to cast are shown on venue screens run by Juicy Ninja Data
 * (JNDC) as a large QR code with the drop's title, 8-10 seconds each turn of the rotation, for
 * as long as the drop is live. Gone shows on the screens for 5 minutes, then the drop leaves.
 *
 * This module only sends snapshots. It never reads anything back into The Drop, never touches
 * Redis, and never changes a counter: JNDC holds its own copy and only lets counts fall
 * (invariant #2). Sending is best-effort: a failed send is logged and retried on the next
 * scheduler tick (~15 s); it never blocks or fails the request that triggered it.
 *
 * Unconfigured (no JUICYCAST_SYNC_* env) → the choice is stored on the drop and nothing is sent.
 */

export interface CastSnapshot {
  id: string;
  org_id: string;
  org_name: string;
  city: string | null;
  state: string | null;
  title: string;
  description: string;
  terms: string | null;
  quantity_total: number;
  quantity_remaining: number;
  live_at: string | null;
  live_until: string | null;
  redeem_until: string | null;
  status: string;
  juicycast: boolean;
  url: string;
}

interface Row {
  id: string; org_id: string; title: string; description: string; terms: string | null;
  quantity_total: number; quantity_remaining: number; live_at: string | null; live_until: string | null;
  redeem_until: string | null; status: string; juicycast: boolean;
  organizations: { name: string } | null;
  locations: { city: string; region: string } | null;
}

const SELECT =
  "id, org_id, title, description, terms, quantity_total, quantity_remaining, live_at, live_until, redeem_until, status, juicycast, organizations(name), locations(city, region)";

/** Pure: a drops row (with its org and location) → the snapshot JNDC expects. */
export function toSnapshot(row: Row, appUrl: string): CastSnapshot {
  return {
    id: row.id,
    org_id: row.org_id,
    org_name: row.organizations?.name ?? "",
    city: row.locations?.city ?? null,
    state: row.locations?.region ?? null,
    title: row.title,
    description: row.description,
    terms: row.terms,
    quantity_total: row.quantity_total,
    quantity_remaining: row.quantity_remaining,
    live_at: row.live_at,
    live_until: row.live_until,
    redeem_until: row.redeem_until,
    status: row.status,
    juicycast: row.juicycast,
    url: `${appUrl.replace(/\/$/, "")}/drops/${row.id}`,
  };
}

function config() {
  const env = getEnv();
  if (!env.JUICYCAST_SYNC_URL || !env.JUICYCAST_SYNC_KEY || !env.JUICYCAST_SYNC_SECRET) return null;
  return { url: env.JUICYCAST_SYNC_URL.replace(/\/$/, ""), key: env.JUICYCAST_SYNC_KEY, secret: env.JUICYCAST_SYNC_SECRET, app: env.APP_URL };
}

async function send(snapshots: CastSnapshot[]): Promise<number> {
  const cfg = config();
  if (!cfg || snapshots.length === 0) return 0;
  let sent = 0;
  for (let i = 0; i < snapshots.length; i += 200) {
    const batch = snapshots.slice(i, i + 200);
    const res = await fetch(`${cfg.url}/rest/v1/rpc/drop_app_sync`, {
      method: "POST",
      headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_secret: cfg.secret, p_drops: batch }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`juicycast sync ${res.status}: ${(await res.text()).slice(0, 200)}`);
    sent += batch.length;
  }
  return sent;
}

/** Send the current state of specific drops (after create, edit, schedule or cancel). Never throws. */
export async function castDrops(ids: string[]): Promise<void> {
  const cfg = config();
  if (!cfg || ids.length === 0) return;
  try {
    const { data, error } = await getServiceClient().from("drops").select(SELECT).in("id", ids).neq("status", "draft");
    if (error) throw new Error(error.message);
    // Drafts are never sent; a drop cancelled back to draft is sent once as draft so screens drop it.
    const rows = (data ?? []) as unknown as Row[];
    await send(rows.map((r) => toSnapshot(r, cfg.app)));
  } catch (e) {
    console.error("juicycast castDrops", e instanceof Error ? e.message : e);
  }
}

/** Tell JNDC a drop went back to draft (screens stop showing it). Never throws. */
export async function uncastDraft(id: string): Promise<void> {
  const cfg = config();
  if (!cfg) return;
  try {
    const { data, error } = await getServiceClient().from("drops").select(SELECT).eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (data) await send([toSnapshot(data as unknown as Row, cfg.app)]);
  } catch (e) {
    console.error("juicycast uncastDraft", e instanceof Error ? e.message : e);
  }
}

/**
 * Scheduler tick: send every cast drop that is scheduled or live, plus any that ended in the
 * last 10 minutes (so Gone and expired reach the screens). Counts come from the reconciled
 * quantity_remaining, which only ever falls. Never throws.
 */
export async function castTick(): Promise<number> {
  const cfg = config();
  if (!cfg) return 0;
  try {
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data, error } = await getServiceClient()
      .from("drops")
      .select(SELECT)
      .eq("juicycast", true)
      .or(`status.in.(scheduled,live),and(status.in.(gone,expired),updated_at.gte.${since}),and(status.eq.gone,gone_at.gte.${since})`);
    if (error) throw new Error(error.message);
    return await send(((data ?? []) as unknown as Row[]).map((r) => toSnapshot(r, cfg.app)));
  } catch (e) {
    console.error("juicycast castTick", e instanceof Error ? e.message : e);
    return 0;
  }
}
