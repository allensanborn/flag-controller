// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

/**
 * Known-bug repro against a real Postgres. It runs Better Auth's real GitHub OAuth flow
 * (sign-in/social -> callback/github) with only the GitHub HTTP calls stubbed.
 *
 * Bug: `databaseHooks.user.create.after` in auth.ts adds a new user to the default organization
 * and team. Better Auth runs that hook after the user and account inserts commit, so if it throws
 * once, the user and account rows stay. On the next sign-in Better Auth finds the account, never
 * reruns the hook, and creates a session for a user who belongs to no organization or team.
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable Postgres database (its public schema is dropped).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { accounts, members, organizations, teamMembers, teams } from '../db/schema/auth.js';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  }
  process.env.BETTER_AUTH_SECRET = 'test-secret-test-secret-test-secret-0123';
  process.env.BETTER_AUTH_URL = 'http://localhost:8080';
});

// setup.ts mocks these for unit tests; this test needs the real ones.
vi.unmock('better-auth/minimal');
vi.unmock('better-auth/plugins');

const BASE_URL = 'http://localhost:8080/api/auth';
const ORIGIN = 'http://localhost:3000';

describe.skipIf(!process.env.TEST_DATABASE_URL)('GitHub sign-in when user.create.after fails once', () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle(pool);
  let auth: typeof import('../auth.js')['auth'];

  beforeAll(async () => {
    await db.execute(
      sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`,
    );
    await migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
    ({ auth } = await import('../auth.js'));
  });

  afterAll(async () => {
    await pool.end();
  });

  // In beforeEach, not beforeAll: vitest's mockReset restores spies before every test.
  beforeEach(async () => {
    // Stub only GitHub's HTTP calls; state, callback, user/account/session creation stay real.
    const context = await auth.$context;
    const github = context.socialProviders.find((provider) => provider.id === 'github');
    if (!github) throw new Error('GitHub provider not configured');
    vi.spyOn(github, 'validateAuthorizationCode').mockImplementation(async ({ code }) => ({ accessToken: code }));
    vi.spyOn(github, 'getUserInfo').mockImplementation(async ({ accessToken }) => {
      const profile = { id: Number(accessToken), login: `user${accessToken}`, email: `user${accessToken}@example.com` };
      return {
        user: { id: profile.id, name: profile.login, email: profile.email, emailVerified: true },
        data: profile,
      } as never;
    });
  });

  /** Runs the browser's side of a GitHub sign-in. The GitHub user id doubles as the auth code. */
  async function signInWithGitHub(githubUserId: string) {
    const start = await auth.handler(
      new Request(`${BASE_URL}/sign-in/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ provider: 'github', callbackURL: `${ORIGIN}/` }),
      }),
    );
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get('state') ?? '';
    const cookie = start.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

    const callback = await auth.handler(
      new Request(`${BASE_URL}/callback/github?code=${githubUserId}&state=${encodeURIComponent(state)}`, {
        headers: { cookie },
      }),
    );
    const sessionCookie = callback.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .find((c) => c.startsWith('better-auth.session_token='));

    return { callback, sessionCookie };
  }

  it('leaves the user signed in and in the default organization and team after a retry', async () => {
    // The first user creates the default organization and team.
    const owner = await signInWithGitHub('1');
    expect(owner.sessionCookie).toBeDefined();

    // A transient failure inside the second user's user.create.after hook.
    const addMember = vi
      .spyOn(auth.api, 'addMember')
      .mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
    const firstAttempt = await signInWithGitHub('2');
    expect(addMember).toHaveBeenCalledOnce();
    // Better Auth redirects to its error page (error=unable_to_create_user) without a session.
    expect(firstAttempt.callback.headers.get('location')).toContain('error=unable_to_create_user');
    expect(firstAttempt.sessionCookie).toBeUndefined();

    const retry = await signInWithGitHub('2');
    expect(retry.sessionCookie, 'retry should sign the user in').toBeDefined();
    const session = await auth.api.getSession({ headers: new Headers({ cookie: retry.sessionCookie ?? '' }) });
    const userId = session?.user.id ?? '';
    expect(userId).not.toBe('');

    const [account] = await db.select().from(accounts).where(eq(accounts.userId, userId));
    expect(account?.accountId).toBe('2');

    const [organization] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    const [defaultTeam] = await db.select().from(teams).where(eq(teams.name, 'default'));
    const orgMembership = await db
      .select()
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, organization.id)));
    const teamMembership = await db
      .select()
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, defaultTeam.id)));

    expect(session?.session.activeOrganizationId).toBe(organization.id);
    expect(orgMembership, 'user should be a member of the default organization').toHaveLength(1);
    expect(teamMembership, 'user should be a member of the default team').toHaveLength(1);
  });
});
