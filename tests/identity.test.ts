import { afterEach, describe, expect, it, vi } from "vitest";
import { DevIdentityProvider, GoogleIdentityProvider } from "@/lib/auth/identity";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (claims: object) => `${b64({ alg: "RS256" })}.${b64(claims)}.sig`;
const good = {
  aud: "client-1", iss: "https://accounts.google.com", exp: Math.floor(Date.now() / 1000) + 600,
  sub: "1234", email: "Guest@Example.com", email_verified: true, name: "Guest Person",
};
const opts = { code: "c", codeVerifier: "v", redirectUri: "https://thedrop.example/auth/callback" };

function stubToken(claims: object | null, status = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(claims ? { id_token: token(claims) } : {}), { status })));
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("GoogleIdentityProvider", () => {
  const g = new GoogleIdentityProvider("client-1", "secret");

  it("asks Google for name and email with PKCE, back to our callback", () => {
    const u = new URL(g.authorizeUrl({ provider: "google", state: "s", codeChallenge: "cc", redirectUri: opts.redirectUri }));
    expect(u.host).toBe("accounts.google.com");
    expect(u.searchParams.get("scope")).toBe("openid email profile");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe(opts.redirectUri);
  });

  it("returns the verified email and name", async () => {
    stubToken(good);
    await expect(g.exchange(opts)).resolves.toEqual({ email: "guest@example.com", fullName: "Guest Person", providerAccountId: "google:1234" });
  });

  it.each([
    ["another app's token", { ...good, aud: "other" }],
    ["a foreign issuer", { ...good, iss: "https://evil.example" }],
    ["an expired token", { ...good, exp: 1 }],
    ["an unverified email", { ...good, email_verified: false }],
  ])("refuses %s", async (_label, claims) => {
    stubToken(claims);
    await expect(g.exchange(opts)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("refuses when Google rejects the code", async () => {
    stubToken(null, 400);
    await expect(g.exchange(opts)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});

describe("DevIdentityProvider", () => {
  it("carries email and name through the test code", async () => {
    await expect(new DevIdentityProvider().exchange({ code: "dev-code:A@b.com|Ann Lee" })).resolves.toEqual({
      email: "a@b.com", fullName: "Ann Lee", providerAccountId: "dev:a@b.com",
    });
  });
});
