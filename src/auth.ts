import { betterAuth } from "better-auth";
import type { ApplicationDatabase } from "./db/shared-database.js";
import { createAuthOptions } from "./auth-options.js";
import { documentAuthAdapter } from "./auth-document-adapter.js";
import type { AppConfig } from "./config.js";
import { pruneExpiredAuthRecords } from "./db/auth-schema.js";

export function createAuth(db: ApplicationDatabase, config: AppConfig) {
  const auth = betterAuth({ ...createAuthOptions(config), database: documentAuthAdapter(db) });
  return {
    ...auth,
    async handler(request: Request) {
      const response = await auth.handler(request);
      if (response.ok && request.method === "POST" && /\/siwe\/(nonce|get-nonce)$/.test(new URL(request.url).pathname)) {
        await db.documents(async (tx) => {
          const now = Date.now();
          for (const model of ["hvSessions", "hvAuthVerifications"]) {
            await pruneExpiredAuthRecords(tx, model, now, 100);
          }
        });
      }
      return response;
    },
  };
}
