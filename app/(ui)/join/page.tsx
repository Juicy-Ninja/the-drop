"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, getSession, publicApi } from "@/app/(ui)/_lib/api";
import { handleHint, useHandleAvailability } from "@/app/(ui)/_lib/useHandleAvailability";

/**
 * One-time account setup, reached from "Sign in to catch" (a JuicyCast scan, a share link, the
 * board). Steps, in order, skipping any already done:
 *   1. sign in        POST /v1/auth/oauth/start → provider → /auth/callback
 *   2. account        POST /v1/auth/register/complete (name, handle, phone, address; texts the code)
 *   3. text code      POST /v1/auth/phone/verify/confirm  (PRD §3.4: hard gate on catching)
 *   4. location       POST /v1/users/me/location-permission (invariant #9: denied blocks, no other path)
 * then back to return_to, signed in on this phone from then on.
 */

type Step = "loading" | "signin" | "account" | "verify" | "location";
interface Me { phone: string; phone_verified: boolean; location_permission_granted: boolean }

/** Internal paths only, mirroring the server's safeReturnTo. */
function safeReturn(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("://") || raw.includes("\\")) return "/";
  return raw;
}
function toE164(raw: string): string {
  const d = raw.replace(/[^\d+]/g, "");
  if (d.startsWith("+")) return d;
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return d;
}
const masked = (e164: string) => e164.replace(/^\+1(\d{3})\d{3}(\d{4})$/, "($1) •••-$2");

export default function JoinPage() {
  const router = useRouter();
  const [returnTo, setReturnTo] = useState("/");
  const [step, setStep] = useState<Step>("loading");
  const [me, setMe] = useState<Me | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // account fields
  const [fullName, setFullName] = useState("");
  const [handle, setHandle] = useState("");
  const [phone, setPhone] = useState("");
  const [line1, setLine1] = useState("");
  const [line2, setLine2] = useState("");
  const [city, setCity] = useState("");
  const [region, setRegion] = useState("");
  const [postal, setPostal] = useState("");
  const handleStatus = useHandleAvailability(handle);
  const hint = handleHint(handleStatus);
  // code
  const [code, setCode] = useState("");
  const [resent, setResent] = useState(false);
  // location
  const [locState, setLocState] = useState<"ask" | "asking" | "denied">("ask");

  const decide = useCallback(async (to: string) => {
    if (!getSession()) { setStep("signin"); return; }
    const r = await api<Me>("/v1/users/me");
    if (!r.ok || !r.data) {
      if (r.status === 401 && !getSession()) { setStep("signin"); return; }
      setStep("account");
      return;
    }
    setMe(r.data);
    if (!r.data.phone_verified) { setStep("verify"); return; }
    if (!r.data.location_permission_granted) { setStep("location"); return; }
    router.replace(to);
  }, [router]);

  useEffect(() => {
    const to = safeReturn(new URLSearchParams(window.location.search).get("return_to"));
    let prefill: string | null = null;
    try {
      const p = JSON.parse(sessionStorage.getItem("thedrop.join.profile") ?? "null") as { full_name: string | null } | null;
      prefill = p?.full_name ?? null;
    } catch { /* prefill only */ }
    void (async () => {
      await decide(to);
      setReturnTo(to);
      if (prefill) setFullName((cur) => cur || prefill);
    })();
  }, [decide]);

  async function signIn() {
    setBusy(true); setErr(null);
    const r = await publicApi<{ authorize_url: string }>("/v1/auth/oauth/start", { method: "POST", body: { provider: "google", return_to: returnTo } });
    if (!r.ok || !r.data) { setBusy(false); setErr(r.error?.message ?? "Sign-in is not available right now."); return; }
    window.location.assign(r.data.authorize_url);
  }

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null);
    const r = await api("/v1/auth/register/complete", {
      method: "POST",
      body: {
        full_name: fullName.trim(),
        handle: handle.trim().toLowerCase(),
        phone: toE164(phone),
        address: { label: "Home", line1: line1.trim(), line2: line2.trim() || undefined, city: city.trim(), region: region.trim().toUpperCase(), postal_code: postal.trim(), country: "US" },
      },
    });
    setBusy(false);
    if (!r.ok) {
      setErr(r.error?.code === "HANDLE_TAKEN" ? "That username is taken." : (r.error?.message ?? "Could not create the account."));
      return;
    }
    try { sessionStorage.removeItem("thedrop.join.profile"); } catch { /* ignore */ }
    setMe({ phone: toE164(phone), phone_verified: false, location_permission_granted: false });
    setStep("verify");
  }

  async function confirmCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null);
    const r = await api("/v1/auth/phone/verify/confirm", { method: "POST", body: { code: code.trim() } });
    setBusy(false);
    if (!r.ok) { setErr(r.error?.message ?? "That code didn't match."); return; }
    await decide(returnTo);
  }

  async function resend() {
    setBusy(true); setErr(null);
    const r = await api("/v1/auth/phone/verify/send", { method: "POST" });
    setBusy(false);
    if (r.ok) { setResent(true); return; }
    setErr(r.error?.code === "RATE_LIMITED" ? "Too many codes requested. Try again later." : (r.error?.message ?? "Could not send a code."));
  }

  // Permission is what matters (invariant #9). Granted with no fix yet (indoors) still counts:
  // the 7-second no-fix rule applies at redemption, not here.
  function allowLocation() {
    if (!("geolocation" in navigator)) { setLocState("denied"); return; }
    setLocState("asking"); setErr(null);
    const grant = async () => {
      const r = await api("/v1/users/me/location-permission", { method: "POST", body: { granted: true } });
      if (!r.ok) { setLocState("ask"); setErr(r.error?.message ?? "Could not save that."); return; }
      router.replace(returnTo);
    };
    navigator.geolocation.getCurrentPosition(
      () => { void grant(); },
      (e) => {
        if (e.code === e.PERMISSION_DENIED) { setLocState("denied"); return; }
        void grant(); // permission granted, no fix yet
      },
      { timeout: 7000, maximumAge: 60_000 },
    );
  }

  const ready =
    fullName.trim() && handle.trim().length >= 3 && handleStatus !== "taken" && toE164(phone).length >= 12 &&
    line1.trim() && city.trim() && /^[A-Za-z]{2}$/.test(region.trim()) && postal.trim();

  return (
    <div className="page join">
      <div className="auth-card stack">
        <p className="join-steps muted" aria-label="Steps">
          {(["signin", "account", "verify", "location"] as const).map((s, i) => (
            <span key={s} data-on={step === s}>{i + 1}</span>
          ))}
        </p>

        {step === "loading" && <p className="muted">Loading.</p>}

        {step === "signin" && (
          <div className="stack">
            <h1 className="auth-title">Account</h1>
            <p className="muted">One account to catch. Set up once on this phone.</p>
            <button className="btn-catch join-provider" onClick={signIn} disabled={busy}>Continue with Google</button>
          </div>
        )}

        {step === "account" && (
          <form className="stack" onSubmit={createAccount}>
            <h1 className="auth-title">Your account</h1>
            <div><label htmlFor="j-name">Name</label><input id="j-name" value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="name" required maxLength={200} /></div>
            <div>
              <label htmlFor="j-handle">Username</label>
              <input id="j-handle" value={handle} onChange={(e) => setHandle(e.target.value)} autoComplete="username" autoCapitalize="none" required minLength={3} maxLength={20} aria-invalid={handleStatus === "taken"} />
              {hint && <p className={`handle-hint handle-hint-${hint.tone}`}>{hint.text}</p>}
            </div>
            <div><label htmlFor="j-phone">Mobile number</label><input id="j-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" placeholder="(801) 555-0100" required /></div>
            <fieldset className="join-address">
              <legend>Home address</legend>
              <div><label htmlFor="j-l1">Street</label><input id="j-l1" value={line1} onChange={(e) => setLine1(e.target.value)} autoComplete="address-line1" required maxLength={200} /></div>
              <div><label htmlFor="j-l2">Apt, suite (optional)</label><input id="j-l2" value={line2} onChange={(e) => setLine2(e.target.value)} autoComplete="address-line2" maxLength={200} /></div>
              <div className="join-row">
                <div><label htmlFor="j-city">City</label><input id="j-city" value={city} onChange={(e) => setCity(e.target.value)} autoComplete="address-level2" required maxLength={120} /></div>
                <div><label htmlFor="j-st">State</label><input id="j-st" value={region} onChange={(e) => setRegion(e.target.value)} autoComplete="address-level1" required maxLength={2} placeholder="UT" /></div>
                <div><label htmlFor="j-zip">ZIP</label><input id="j-zip" value={postal} onChange={(e) => setPostal(e.target.value)} autoComplete="postal-code" inputMode="numeric" required maxLength={10} /></div>
              </div>
              <p className="muted join-note">Sets which drops you see.</p>
            </fieldset>
            {err && <p className="field-error">{err}</p>}
            <button className="btn-catch" type="submit" disabled={busy || !ready}>Continue</button>
          </form>
        )}

        {step === "verify" && (
          <form className="stack" onSubmit={confirmCode}>
            <h1 className="auth-title">Text code</h1>
            <p className="muted">Sent to {me ? masked(me.phone) : "your phone"}.</p>
            <div><label htmlFor="j-code">Code</label><input id="j-code" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={6} required /></div>
            {err && <p className="field-error">{err}</p>}
            {resent && !err && <p className="muted">Sent again.</p>}
            <div className="row">
              <button className="btn-catch" type="submit" disabled={busy || code.trim().length < 4}>Verify</button>
              <button className="btn-secondary" type="button" disabled={busy} onClick={resend}>Send again</button>
            </div>
          </form>
        )}

        {step === "location" && (
          <div className="stack">
            <h1 className="auth-title">Location</h1>
            {locState === "denied" ? (
              <>
                <p className="field-error">Location is off for this site.</p>
                <p className="muted">Catching and redeeming need it. Turn it on in your browser&apos;s site settings, then try again.</p>
                <button className="btn-catch" onClick={allowLocation}>Try again</button>
              </>
            ) : (
              <>
                <p className="muted">Needed to catch and to redeem at the counter.</p>
                {err && <p className="field-error">{err}</p>}
                <button className="btn-catch" onClick={allowLocation} disabled={locState === "asking"}>{locState === "asking" ? "Waiting for your phone" : "Allow location"}</button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
