// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration test against a real Postgres. It runs Better Auth's real GitHub OAuth flow
 * (sign-in/social -> callback/github) with only the GitHub HTTP calls stubbed.
 *
 * Bug: `databaseHooks.user.create.after` in auth.ts adds a new user to the default organization
 * and team. Better Auth runs that hook after the user and account inserts commit, so if it throws
 * once, the user and account rows stay. On the next sign-in Better Auth finds the account, never
 * reruns the hook, and creates a session for a user who belongs to no organization or team.
 * Two concurrent very-first sign-ins hit the same path: both try to create the default
 * organization, and the loser's hook throws.
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable Postgres database (its public schema is dropped).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { accounts, members, organizations, teamMembers, teams, users } from '../db/schema/auth.js';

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

describe.skipIf(!process.env.TEST_DATABASE_URL)('GitHub sign-in adds users to the default org and team', () => {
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
    // Each case starts before the very first sign-in: no users, no default organization or team.
    await db.execute(sql`truncate ${users}, ${organizations} cascade`);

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

  /** Reads back the session's user and their default organization and team memberships. */
  async function getMemberships(sessionCookie: string | undefined) {
    const session = await auth.api.getSession({ headers: new Headers({ cookie: sessionCookie ?? '' }) });
    const userId = session?.user.id ?? '';
    const [organization] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    const [defaultTeam] = await db.select().from(teams).where(eq(teams.name, 'default'));
    const orgMembership = await db
      .select()
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, organization?.id ?? '')));
    const teamMembership = await db
      .select()
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, defaultTeam?.id ?? '')));

    return { session, userId, organization, orgMembership, teamMembership };
  }

  it('leaves the user signed in and in the default organization and team after a retry', async () => {
    // The first user creates the default organization and team.
    const owner = await signInWithGitHub('1');
    expect(owner.sessionCookie).toBeDefined();

    // A transient failure while adding the second user to the default organization.
    const addMember = vi
      .spyOn(auth.api, 'addMember')
      .mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
    const firstAttempt = await signInWithGitHub('2');
    expect(addMember).toHaveBeenCalledOnce();
    expect(firstAttempt.sessionCookie, 'the failed attempt should not sign the user in').toBeUndefined();

    const retry = await signInWithGitHub('2');
    expect(retry.sessionCookie, 'retry should sign the user in').toBeDefined();
    const { session, userId, organization, orgMembership, teamMembership } = await getMemberships(retry.sessionCookie);
    expect(userId).not.toBe('');

    const [account] = await db.select().from(accounts).where(eq(accounts.userId, userId));
    expect(account?.accountId).toBe('2');

    // Soft assertions so a failure reports every missing membership, not just the first.
    expect.soft(session?.session.activeOrganizationId).toBe(organization?.id);
    expect.soft(orgMembership, 'user should be a member of the default organization').toHaveLength(1);
    expect.soft(orgMembership[0]?.role).toBe('member');
    expect.soft(teamMembership, 'user should be a member of the default team').toHaveLength(1);
  });

  it('adds both users when two very first sign-ins race to create the default organization', async () => {
    // Hold each createOrganization call until both sign-ins reach it (or 1s passes), so both have
    // already seen that no default organization exists. Without this they rarely overlap in-process.
    const createOrganization = auth.api.createOrganization;
    let arrived = 0;
    let releaseBoth = () => {};
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    vi.spyOn(auth.api, 'createOrganization').mockImplementation(async (...args) => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await Promise.race([bothArrived, new Promise((resolve) => setTimeout(resolve, 1000))]);
      return createOrganization(...args);
    });

    const results = await Promise.all([signInWithGitHub('10'), signInWithGitHub('11')]);

    const roles = [];
    for (const [index, result] of results.entries()) {
      expect.soft(result.sessionCookie, `user ${index} should be signed in`).toBeDefined();
      const { session, organization, orgMembership, teamMembership } = await getMemberships(result.sessionCookie);
      expect.soft(session?.session.activeOrganizationId).toBe(organization?.id);
      expect.soft(orgMembership, `user ${index} should be a member of the default organization`).toHaveLength(1);
      expect.soft(teamMembership, `user ${index} should be a member of the default team`).toHaveLength(1);
      roles.push(orgMembership[0]?.role);
    }

    // Exactly one of them created the organization and owns it.
    expect(roles.sort()).toEqual(['member', 'owner']);
    expect(await db.select().from(organizations)).toHaveLength(1);
    expect(await db.select().from(teams)).toHaveLength(1);
  });
});
