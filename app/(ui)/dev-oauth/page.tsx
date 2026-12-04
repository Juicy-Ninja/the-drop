import { notFound } from "next/navigation";
import { getEnv } from "@/lib/env";
import { DevConsent } from "./DevConsent";

/**
 * Stand-in for the Google consent screen when Google credentials are not set (local and
 * staging only). Never served in production.
 */
export const dynamic = "force-dynamic";

export default function DevOAuthPage() {
  if (getEnv().APP_ENV === "production") notFound();
  return <DevConsent />;
}
