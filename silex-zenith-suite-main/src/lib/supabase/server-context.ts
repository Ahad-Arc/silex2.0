import { initCloudflareWorkersEnv } from "@/lib/server-env";
import { getRequestContext } from "@/lib/request-context";
import { createSupabaseServerClient, type CookieAdapter } from "./server";
export type { CookieAdapter };

import { getDb, formatSafeDatabaseError } from "@/db";
import { users, workspaces, workspaceMembers } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import type { User } from "@supabase/supabase-js";
import type { InferSelectModel } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";

export type ApplicationUser = InferSelectModel<typeof users>;

export interface ServerAuthContext {
  authUser: User;
  userId: string;
  appUser: ApplicationUser;
}

export type AuthErrorCode =
  | "UNAUTHENTICATED"
  | "USER_NOT_PROVISIONED"
  | "DATABASE_ERROR";

export class AuthContextError extends Error {
  constructor(
    public code: AuthErrorCode,
    message: string,
    public originalError?: unknown,
  ) {
    super(message);
    this.name = "AuthContextError";
  }
}

/**
 * Queries or auto-provisions a `public.users` row from Supabase Auth metadata.
 */
export async function ensureAppUserFromAuth(
  user: User,
  database: PostgresJsDatabase<typeof schema>,
): Promise<ApplicationUser> {
  const existingUsers = await database
    .select()
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);

  if (existingUsers.length > 0) {
    return existingUsers[0];
  }

  return insertOrSyncUserFromAuth(user, database);
}

async function insertOrSyncUserFromAuth(
  user: User,
  database: PostgresJsDatabase<typeof schema>,
): Promise<ApplicationUser> {
  const email = user.email ?? "";
  const fullName =
    (user.user_metadata?.full_name as string) ||
    (user.user_metadata?.name as string) ||
    email.split("@")[0] ||
    "User";
  const avatarUrl = (user.user_metadata?.avatar_url as string) || null;
  const emailVerifiedAt = user.email_confirmed_at
    ? new Date(user.email_confirmed_at)
    : null;

  const [insertedUser] = await database
    .insert(users)
    .values({
      id: user.id,
      email,
      fullName,
      avatarUrl,
      emailVerifiedAt,
      isActive: true,
      isSuperAdmin: false,
    })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        email,
        fullName,
        avatarUrl,
        ...(emailVerifiedAt ? { emailVerifiedAt } : {}),
        updatedAt: new Date(),
      },
    })
    .returning();

  if (!insertedUser) {
    throw new AuthContextError(
      "USER_NOT_PROVISIONED",
      "Failed to resolve or auto-provision application user record in public.users.",
    );
  }

  return insertedUser;
}

async function resolveServerAuthContextUncached(
  cookieAdapter?: CookieAdapter,
): Promise<ServerAuthContext> {
  // 1. Ensure Cloudflare Workers runtime env is initialized before reading secrets/DB
  await initCloudflareWorkersEnv();

  // 2. Initialize Supabase Server Client (memoized per-request when using default cookies)
  const supabase = createSupabaseServerClient(cookieAdapter);

  // 3. Validate Session / Auth User from Supabase JWT
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    throw new AuthContextError(
      "UNAUTHENTICATED",
      "Authentication required. No active session or valid authorization token found.",
      authError,
    );
  }

  // 4. Ensure Drizzle runtime database connection is available (lazy per-request on Workers)
  const database = getDb();
  if (!database) {
    throw new AuthContextError(
      "DATABASE_ERROR",
      "Database client is unconfigured or uninitialized on the server. DATABASE_URL is empty or unset in the worker/server environment.",
    );
  }

  try {
    // 5. Combined single SQL query for public.users + active workspace memberships
    const joinedRows = await database
      .select({
        user: users,
        member: workspaceMembers,
        workspace: workspaces,
      })
      .from(users)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.userId, users.id),
          eq(workspaceMembers.status, "active"),
        ),
      )
      .leftJoin(
        workspaces,
        and(
          eq(workspaces.id, workspaceMembers.workspaceId),
          isNull(workspaces.deletedAt),
        ),
      )
      .where(eq(users.id, user.id));

    const reqCtx = !cookieAdapter ? getRequestContext() : undefined;

    if (joinedRows.length > 0) {
      const appUser = joinedRows[0].user;
      if (reqCtx) {
        reqCtx.prefetchedWorkspaces = joinedRows
          .filter((row) => row.workspace && row.member)
          .map((row) => ({
            workspace: row.workspace,
            member: row.member,
          }));
      }
      return {
        authUser: user,
        userId: user.id,
        appUser,
      };
    }

    // Auto-provision only when public.users row does not yet exist
    const appUser = await insertOrSyncUserFromAuth(user, database);
    if (reqCtx) {
      reqCtx.prefetchedWorkspaces = [];
    }
    return {
      authUser: user,
      userId: user.id,
      appUser,
    };
  } catch (err) {
    if (err instanceof AuthContextError) throw err;
    const rawErr = err as { code?: unknown; message?: unknown; cause?: unknown } | undefined;
    const safeErr = formatSafeDatabaseError(err);
    console.error("[SILEX_AUTH_CONTEXT_DB_ERROR]", {
      code: rawErr?.code ?? safeErr.code,
      message: safeErr.message,
      detail: safeErr.detail,
      cause: safeErr.causeMessage,
    });
    throw new AuthContextError(
      "DATABASE_ERROR",
      `Database error while resolving authentication context: ${safeErr.message}`,
      err,
    );
  }
}

/**
 * Server-Side Authentication & Identity Context Helper.
 *
 * Memoizes auth + user resolution per HTTP request via AsyncLocalStorage so
 * multiple loaders/server functions inside one Worker invocation make at most
 * 1 Supabase Auth check and 1 SQL query.
 */
export async function getServerAuthContext(
  cookieAdapter?: CookieAdapter,
): Promise<ServerAuthContext> {
  // Browser execution guard
  if (typeof window !== "undefined") {
    throw new AuthContextError(
      "UNAUTHENTICATED",
      "[SILEX Security Guard] getServerAuthContext was invoked in client browser context. Server auth context must remain server-side.",
    );
  }

  const reqCtx = !cookieAdapter ? getRequestContext() : undefined;
  if (reqCtx) {
    if (!reqCtx.authContextPromise) {
      reqCtx.authContextPromise = resolveServerAuthContextUncached(cookieAdapter).catch((err) => {
        // Clear failed promise so explicit retries aren't stuck with a stale rejection
        reqCtx.authContextPromise = undefined;
        throw err;
      });
    }
    return reqCtx.authContextPromise as Promise<ServerAuthContext>;
  }

  return resolveServerAuthContextUncached(cookieAdapter);
}
