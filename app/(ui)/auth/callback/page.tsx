"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { publicApi, storeSession, type Session } from "@/app/(ui)/_lib/api";

interface CallbackResult {
  session: Session;
  registration_complete: boolean;
  missing_fields: string[];
  return_to: string;
  profile: { email: string; full_name: string | null };
}

/**
 * Where Google (or the dev provider) sends the browser back. Posts code + state to
 * POST /v1/auth/oauth/callback, stores the session, then hands off to /join, which
 * finishes whatever the account still needs and returns to the drop.
 */
export default function OAuthCallback() {
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const code = q.get("code");
    const state = q.get("state");
    void (async () => {
      if (!code || !state) { setErr(q.get("error") ? "Sign-in was cancelled." : "Sign-in did not complete."); return; }
      const r = await publicApi<CallbackResult>("/v1/auth/oauth/callback", { method: "POST", body: { code, state } });
      if (!r.ok || !r.data) { setErr(r.error?.message ?? "Sign-in did not complete."); return; }
      storeSession(r.data.session);
      try { sessionStorage.setItem("thedrop.join.profile", JSON.stringify(r.data.profile)); } catch { /* prefill only */ }
      router.replace(`/join?return_to=${encodeURIComponent(r.data.return_to)}`);
    })();
  }, [router]);

  return (
    <div className="page">
      <div className="auth-card stack">
        {err ? (
          <>
            <h1 className="auth-title">Not signed in</h1>
            <p className="field-error">{err}</p>
            <a className="btn-secondary" href="/join">Try again</a>
          </>
        ) : <p className="muted">Signing in.</p>}
      </div>
    </div>
  );
}
