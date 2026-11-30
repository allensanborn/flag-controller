// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

/**
 * Known-bug repro against a real Postgres, using Better Auth's real GitHub OAuth flow with only the
 * GitHub HTTP calls stubbed.
 *
 * Bug: every new user is added to the team named `default` (`addUserToDefaultTeam` in auth.ts), so
 * every user is a member of it, and team membership is what authorizes a delete. `deleteTeam` had no
 * guard for the default team, and `teamsRepository.getByName` did not skip soft-deleted teams, so
 * once any member deleted `default`, later sign-ups were silently added to the deleted team and
 * ended up on no visible team.
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable Postgres database (its public schema is dropped).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { resolve } from 'node:path';
import { TeamDeleteErrorCode } from 'shared-types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import createRepositories from 'utils/createRepositories.js';
import createServices from 'utils/createServices.js';
import { createWithTransaction } from 'utils/withTransaction.js';
import { NotFoundError } from '../errors/AppError.js';
import { organizations, teamMembers, teams } from '../db/schema/auth.js';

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

describe.skipIf(!process.env.TEST_DATABASE_URL)('deleting the default team', () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle(pool);
  const { teamsService } = createServices(createRepositories(db), createWithTransaction(db));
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

  /** Runs the browser's side of a GitHub sign-in and returns the signed-in user's id and cookie. */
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
    const sessionCookie =
      callback.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .find((c) => c.startsWith('better-auth.session_token=')) ?? '';
    const session = await auth.api.getSession({ headers: new Headers({ cookie: sessionCookie }) });

    return { userId: session?.user.id ?? '', headers: new Headers({ cookie: sessionCookie }) };
  }

  it('is refused, and a later sign-up still lands on a live team', async () => {
    // The first user creates the default organization and team; the second joins them as a member.
    await signInWithGitHub('1');
    const member = await signInWithGitHub('2');
    expect(member.userId).not.toBe('');

    const [organization] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    const [defaultTeam] = await db.select().from(teams).where(eq(teams.name, 'default'));

    // A plain member creates a second team, so the "last team" rule no longer protects `default`.
    await auth.api.createTeam({ body: { name: 'second', organizationId: organization.id }, headers: member.headers });

    // The member deletes `default` through the same service the DELETE /teams/:teamId route uses.
    // Soft assertion so the test goes on to show what happens to the next sign-up.
    await expect
      .soft(teamsService.deleteTeam(defaultTeam.id, member.userId))
      .rejects.toMatchObject({ context: { rule: TeamDeleteErrorCode.DefaultTeam } });

    const newcomer = await signInWithGitHub('3');
    expect(newcomer.userId).not.toBe('');

    const liveTeams = await db
      .select({ name: teams.name })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(and(eq(teamMembers.userId, newcomer.userId), isNull(teams.deletedAt)));

    expect(liveTeams, 'a new user should be on at least one live team').toEqual([{ name: 'default' }]);
  });

  it('getTeamByName does not return a soft-deleted team', async () => {
    // Own organization, so this test doesn't depend on the sign-in test having run first.
    await db
      .insert(organizations)
      .values({ id: 'gone-org', name: 'gone-org', slug: 'gone-org', createdAt: new Date() });
    await db.insert(teams).values({
      id: 'gone-team',
      name: 'gone',
      organizationId: 'gone-org',
      createdAt: new Date(),
      deletedAt: new Date(),
    });

    await expect(teamsService.getTeamByName('gone')).rejects.toThrow(NotFoundError);
  });
});
