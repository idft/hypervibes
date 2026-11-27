import { readAuthRecords } from "./db/auth-schema.js";
import type { AppRuntime } from "./runtime.js";

export interface AuthenticatedUser {
  id: string;
  walletAddress: string;
}

/** Public identity and expiry only; never expose Better Auth's session token. */
export async function currentUserSession(runtime: Pick<AppRuntime, "auth" | "db">, headers: Headers) {
  const session = await runtime.auth.api.getSession({ headers });
  if (!session) return null;
  const address = await runtime.db.documents(async (tx) => {
    const records = await readAuthRecords(tx, "hvWalletAddresses", { field: "userId", value: session.user.id });
    return records.find((wallet) => wallet.userId === session.user.id && wallet.chainId === 1)?.address;
  });
  return typeof address === "string" ? { user: { id: session.user.id, walletAddress: address }, expiresAt: session.session.expiresAt } : null;
}

/** Returns only public identity, never Better Auth's bearer session token. */
export async function currentUser(runtime: Pick<AppRuntime, "auth" | "db">, headers: Headers): Promise<AuthenticatedUser | null> {
  return (await currentUserSession(runtime, headers))?.user ?? null;
}
