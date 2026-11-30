// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration test against a real Postgres, driving Better Auth's real OpenID Connect (SSO) and
 * GitHub OAuth callbacks. Only the IdP's HTTP endpoints are stubbed (a local HTTP server signing
 * real ID tokens; GitHub's two calls are spied).
 *
 * It proves two things:
 * - SSO users get the same default organization and team provisioning as GitHub users, including the
 *   very first user, whose session is created inside the SSO callback's database transaction.
 * - What the browser sees when provisioning throws during the callback.
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable Postgres server. Uses its own database on
 * that server, so it can run beside the other real-database tests.
 */
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { members, organizations, teamMembers, teams, users } from '../db/schema/auth.js';

const databaseName = `fc_sso_signin_${process.pid}`;

vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = 'test-secret-test-secret-test-secret-0123';
  process.env.BETTER_AUTH_URL = 'http://localhost:8080';
});

// setup.ts mocks these for unit tests; this test needs the real ones.
vi.unmock('better-auth/minimal');
vi.unmock('better-auth/plugins');

const BASE_URL = 'http://localhost:8080/api/auth';
const ORIGIN = 'http://localhost:3000';
const LOGIN_URL = `${ORIGIN}/login`;
const CLIENT_ID = 'flag-controller';

function base64url(value: Buffer | string) {
  return Buffer.from(value).toString('base64url');
}

/** A minimal OpenID Connect IdP: token, userinfo and JWKS endpoints. The authorization code is the subject. */
function startIdp() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  let origin = '';
  const issuer = () => `${origin}/realms/test`;

  const idToken = (subject: string) => {
    const header = base64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
    const payload = base64url(
      JSON.stringify({
        iss: issuer(),
        aud: CLIENT_ID,
        sub: subject,
        email: `${subject}@example.com`,
        email_verified: true,
        name: `User ${subject}`,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    );
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);

    return `${header}.${payload}.${base64url(signature)}`;
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const send = (body: unknown) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(body));
    };

    if (url.pathname.endsWith('/certs')) {
      return send({ keys: [jwk] });
    }
    if (url.pathname.endsWith('/userinfo')) {
      const subject = (request.headers.authorization ?? '').replace('Bearer at-', '');
      return send({ sub: subject, email: `${subject}@example.com`, email_verified: true, name: `User ${subject}` });
    }

    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const subject = new URLSearchParams(body).get('code') ?? '';
      send({ access_token: `at-${subject}`, token_type: 'Bearer', expires_in: 3600, id_token: idToken(subject) });
    });
  });

  return new Promise<{ server: Server; issuer: string; discovery: Record<string, string> }>((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      origin = `http://127.0.0.1:${port}`;
      const base = `${issuer()}/protocol/openid-connect`;
      resolvePromise({
        server,
        issuer: issuer(),
        discovery: {
          issuer: issuer(),
          discoveryEndpoint: `${issuer()}/.well-known/openid-configuration`,
          authorizationEndpoint: `${base}/auth`,
          tokenEndpoint: `${base}/token`,
          jwksEndpoint: `${base}/certs`,
          userInfoEndpoint: `${base}/userinfo`,
          tokenEndpointAuthentication: 'client_secret_basic',
        },
      });
    });
  });
}

function cookiesOf(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('OAuth and OIDC callbacks provision the default org and team', () => {
  const adminPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let pool: Pool;
  let db: ReturnType<typeof drizzle>;
  let idp: Awaited<ReturnType<typeof startIdp>>;

  beforeAll(async () => {
    await adminPool.query(`drop database if exists ${databaseName} with (force)`);
    await adminPool.query(`create database ${databaseName}`);
    const url = new URL(process.env.TEST_DATABASE_URL ?? '');
    url.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = url.toString();
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    db = drizzle(pool);
    await migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
    idp = await startIdp();
  });

  afterAll(async () => {
    idp?.server.close();
    await pool?.end();
    // The database stays: the auth modules' own pools are still open, and the server is disposable.
    await adminPool.end();
  });

  beforeEach(async () => {
    // Each case starts before the very first sign-in: no users, no default organization or team.
    await db.execute(sql`truncate ${users}, ${organizations} cascade`);
  });

  async function memberships(email: string) {
    const [user] = await db.select().from(users).where(eq(users.email, email));
    const [organization] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    const [defaultTeam] = await db.select().from(teams).where(eq(teams.name, 'default'));
    const orgMembership = await db
      .select()
      .from(members)
      .where(and(eq(members.userId, user?.id ?? ''), eq(members.organizationId, organization?.id ?? '')));
    const teamMembership = await db
      .select()
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, user?.id ?? ''), eq(teamMembers.teamId, defaultTeam?.id ?? '')));

    return { user, organization, orgMembership, teamMembership };
  }

  async function loadAuth(provider: 'sso' | 'github') {
    vi.resetModules();
    vi.stubEnv('AUTH_PROVIDER', provider);
    if (provider === 'sso') {
      const { discoverOIDCConfig } = await import('@better-auth/sso');
      vi.mocked(discoverOIDCConfig).mockResolvedValue(idp.discovery as never);
      vi.stubEnv('SSO_ISSUER', idp.issuer);
      vi.stubEnv('SSO_CLIENT_ID', CLIENT_ID);
      vi.stubEnv('SSO_CLIENT_SECRET', 'secret');
    } else {
      vi.stubEnv('GITHUB_CLIENT_ID', 'github-id');
      vi.stubEnv('GITHUB_CLIENT_SECRET', 'github-secret');
    }
    await (await import('../utils/getAuthConfig.js')).initializeAuthConfig();

    return (await import('../auth.js')).auth;
  }

  describe('with AUTH_PROVIDER=sso', () => {
    let auth: Awaited<ReturnType<typeof loadAuth>>;

    beforeAll(async () => {
      auth = await loadAuth('sso');
    });

    async function signInWithSso(subject: string) {
      const start = await auth.handler(
        new Request(`${BASE_URL}/sign-in/sso`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ providerId: 'sso', callbackURL: `${ORIGIN}/flags`, errorCallbackURL: LOGIN_URL }),
        }),
      );
      const { url } = (await start.json()) as { url: string };
      const state = new URL(url).searchParams.get('state') ?? '';
      const callback = await auth.handler(
        new Request(`${BASE_URL}/sso/callback/sso?code=${subject}&state=${encodeURIComponent(state)}`, {
          headers: { cookie: cookiesOf(start) },
        }),
      );

      return {
        callback,
        location: callback.headers.get('location'),
        sessionCookie: callback.headers
          .getSetCookie()
          .map((cookie) => cookie.split(';')[0])
          .find((cookie) => cookie.startsWith('better-auth.session_token=')),
      };
    }

    it('puts the very first and later users in the default organization and team', async () => {
      const first = await signInWithSso('first');
      expect(first.callback.status, `Location: ${first.location}`).toBe(302);
      expect(first.location).toBe(`${ORIGIN}/flags`);
      expect(first.sessionCookie).toBeDefined();

      const second = await signInWithSso('second');
      expect(second.location).toBe(`${ORIGIN}/flags`);
      expect(second.sessionCookie).toBeDefined();

      for (const [subject, role] of [
        ['first', 'owner'],
        ['second', 'member'],
      ] as const) {
        const { organization, orgMembership, teamMembership } = await memberships(`${subject}@example.com`);
        expect.soft(orgMembership, `${subject} should be a member of the default organization`).toHaveLength(1);
        expect.soft(orgMembership[0]?.role).toBe(role);
        expect.soft(teamMembership, `${subject} should be in the default team`).toHaveLength(1);
        const session = await auth.api.getSession({
          headers: new Headers({ cookie: (subject === 'first' ? first : second).sessionCookie ?? '' }),
        });
        expect.soft(session?.session.activeOrganizationId).toBe(organization?.id);
      }
    });

    it('removes the session when provisioning fails after the callback transaction commits', async () => {
      await signInWithSso('owner');
      vi.spyOn(auth.api, 'addMember').mockRejectedValueOnce(new Error('connection terminated unexpectedly'));

      // Better Auth only logs a failing after-hook, so the browser is still redirected as if signed in...
      const failed = await signInWithSso('newcomer');
      expect(failed.callback.status).toBe(302);
      expect(failed.location).toBe(`${ORIGIN}/flags`);
      // ...but the session is gone, so the user is not left signed in without memberships.
      const session = await auth.api.getSession({ headers: new Headers({ cookie: failed.sessionCookie ?? '' }) });
      expect(session).toBeNull();

      // The next sign-in repairs the membership.
      const retry = await signInWithSso('newcomer');
      const { orgMembership, teamMembership } = await memberships('newcomer@example.com');
      expect(retry.sessionCookie).toBeDefined();
      expect(orgMembership).toHaveLength(1);
      expect(teamMembership).toHaveLength(1);
    });
  });

  describe('with AUTH_PROVIDER=github', () => {
    let auth: Awaited<ReturnType<typeof loadAuth>>;

    beforeAll(async () => {
      auth = await loadAuth('github');
    });

    async function signInWithGitHub(githubUserId: string) {
      const context = await auth.$context;
      const github = context.socialProviders.find((provider) => provider.id === 'github');
      if (!github) throw new Error('GitHub provider not configured');
      vi.spyOn(github, 'validateAuthorizationCode').mockImplementation(async ({ code }) => ({ accessToken: code }));
      vi.spyOn(github, 'getUserInfo').mockImplementation(async ({ accessToken }) => {
        const profile = {
          id: Number(accessToken),
          login: `user${accessToken}`,
          email: `user${accessToken}@example.com`,
        };
        return {
          user: { id: profile.id, name: profile.login, email: profile.email, emailVerified: true },
          data: profile,
        } as never;
      });

      const start = await auth.handler(
        new Request(`${BASE_URL}/sign-in/social`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ provider: 'github', callbackURL: `${ORIGIN}/flags`, errorCallbackURL: LOGIN_URL }),
        }),
      );
      const { url } = (await start.json()) as { url: string };
      const state = new URL(url).searchParams.get('state') ?? '';
      const callback = await auth.handler(
        new Request(`${BASE_URL}/callback/github?code=${githubUserId}&state=${encodeURIComponent(state)}`, {
          headers: { cookie: cookiesOf(start) },
        }),
      );

      return {
        callback,
        location: callback.headers.get('location'),
        sessionCookie: callback.headers
          .getSetCookie()
          .map((cookie) => cookie.split(';')[0])
          .find((cookie) => cookie.startsWith('better-auth.session_token=')),
      };
    }

    it('answers a provisioning failure with a 500, not a redirect to the login page', async () => {
      await signInWithGitHub('1');
      vi.spyOn(auth.api, 'addMember').mockRejectedValueOnce(new Error('connection terminated unexpectedly'));

      const failed = await signInWithGitHub('2');

      // errorCallbackURL (/login) is not used: only an APIError with a code becomes a redirect.
      expect(failed.callback.status).toBe(500);
      expect(failed.location).toBeNull();
      expect(failed.sessionCookie, 'the failed attempt should not sign the user in').toBeUndefined();
    });

    it('redirects to the login page with the code when provisioning fails with a coded APIError', async () => {
      const { APIError } = await import('better-auth/api');
      await signInWithGitHub('1');
      vi.spyOn(auth.api, 'addMember').mockRejectedValueOnce(
        APIError.from('INTERNAL_SERVER_ERROR', { code: 'PROVISIONING_FAILED', message: 'boom' }),
      );

      const failed = await signInWithGitHub('2');

      expect(failed.callback.status).toBe(302);
      expect(failed.location).toBe(`${LOGIN_URL}?error=PROVISIONING_FAILED&error_description=boom`);
      expect(failed.sessionCookie).toBeUndefined();
    });
  });
});
