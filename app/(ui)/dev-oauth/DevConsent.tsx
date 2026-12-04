"use client";

import { useState } from "react";

export function DevConsent() {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");

  function go(e: React.FormEvent) {
    e.preventDefault();
    const q = new URLSearchParams(window.location.search);
    const redirect = q.get("redirect_uri");
    const state = q.get("state");
    if (!redirect || !state || !redirect.startsWith(window.location.origin)) return;
    const u = new URL(redirect);
    u.searchParams.set("code", `dev-code:${email.trim()}${name.trim() ? `|${name.trim()}` : ""}`);
    u.searchParams.set("state", state);
    window.location.assign(u.toString());
  }

  return (
    <div className="page">
      <form className="auth-card stack" onSubmit={go}>
        <h1 className="auth-title">Test sign-in</h1>
        <p className="muted">Stands in for Google until its credentials are set. Not available in production.</p>
        <div><label htmlFor="dev-email">Email</label><input id="dev-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>
        <div><label htmlFor="dev-name">Name</label><input id="dev-name" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <button className="btn-catch" type="submit" disabled={!email}>Continue</button>
      </form>
    </div>
  );
}
