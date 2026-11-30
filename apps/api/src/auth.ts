// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { ActionType, SignInErrorCode, SubjectType, TeamCreateErrorCode } from 'shared-types';
import { Client } from 'pg';
import { APIError } from 'better-auth/api';
import { sso } from '@better-auth/sso';
import { getCurrentDBAdapterAsyncLocalStorage } from '@better-auth/core/context';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import { betterAuth } from 'better-auth/minimal';
import { defaultAc, adminAc, ownerAc } from 'better-auth/plugins/organization/access';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, type OrganizationOptions } from 'better-auth/plugins';
import { organizationPluginOptions } from 'shared-constants';

import * as schema from './db/schema/auth.js';
import createRepositories from 'utils/createRepositories.js';
import { getAuthConfig, type SsoConfig } from './utils/getAuthConfig.js';
import { isUniqueViolation } from './utils/pgErrors.js';
import getCorsOrigins from './utils/getCorsOrigins.js';
import normalizeTeamName from 'utils/normalizeTeamName.js';
import { DEFAULT_ORGANIZATION } from './constants/organizations.js';
import { SYSTEM } from './constants/common.js';
import { createProvisionSsoUser, createResolveSsoUser } from 'utils/ssoUser.js';
import { InternalError } from './errors/AppError.js';
import { connectionSettings, pool } from './plugins/drizzle.js';

type HookParameters<T extends keyof NonNullable<OrganizationOptions['organizationHooks']>> = Parameters<
  NonNullable<NonNullable<OrganizationOptions['organizationHooks']>[T]>
>[0];

// Initialized by main() before this module loads.
const authConfig = getAuthConfig();
const ssoConfig = 'sso' in authConfig ? authConfig.sso : undefined;

const db = drizzle(pool);

function createSsoPlugin(config: SsoConfig) {
  return sso({
    defaultSSO: [
      {
        providerId: config.providerId,
        domain: new URL(config.issuerOrigin).hostname,
        oidcConfig: config.oidcConfig,
      },
    ],
    // The provider comes from the environment only; registering one through the API is disabled.
    providersLimit: 0,
    resolveUser: createResolveSsoUser(config),
    provisionUser: createProvisionSsoUser(config, (userId, externalId) =>
      db.update(schema.users).set({ externalId }).where(eq(schema.users.id, userId)),
    ),
    provisionUserOnEveryLogin: true,
  });
}

/**
 * Team membership is what grants write access (see `authorizationService.assertCanWrite`), so
 * `member` gets no `member`/`team` mutation statements. better-auth's own membership endpoints
 * therefore deny by role; team membership is managed through `/teams/:teamId/members`, which is
 * authorized per-team by the service.
 */
export const organizationRoles = {
  admin: adminAc,
  member: defaultAc.newRole({ team: ['create'] }),
  owner: ownerAc,
};

// Exported for direct unit testing since better-auth does not expose plugin hook options on `auth.options`.
export async function beforeCreateTeam({ team }: HookParameters<'beforeCreateTeam'>) {
  const name = normalizeTeamName(team.name);
  const repositories = createRepositories(db);
  const existingTeam = await repositories.teamsRepository.findByName(team.organizationId, name);

  if (existingTeam) {
    throw APIError.from('CONFLICT', { code: TeamCreateErrorCode.AlreadyExists, message: 'Team already exists' });
  }

  return {
    data: {
      ...team,
      name,
    },
  };
}

/** The creator becomes the team's first member, which is what makes the team theirs to administer. */
export async function afterCreateTeam({ team, user }: HookParameters<'afterCreateTeam'>) {
  const repositories = createRepositories(db);

  await repositories.logsRepository.create({
    action: ActionType.Create,
    actorId: user?.id || SYSTEM,
    applicationId: null,
    newData: {
      name: team.name,
    },
    oldData: null,
    subjectId: team.id,
    subjectKey: team.name,
    subjectType: SubjectType.Team,
  });

  if (!user) {
    return;
  }

  // Bypasses teamsService.addMembers deliberately: the team has no members yet, so there is no one
  // assertCanWrite could authorize against; the creator is the actor.
  // Not in the same transaction as the team insert, so a failure here leaves a team with no members
  // rather than rolling it back.
  await repositories.teamsRepository.addMember(team.id, user.id);
}

type Repositories = ReturnType<typeof createRepositories>;
type DefaultOrganizationAndTeam = { organization: { id: string }; team: { id: string } };

async function lookUpDefaultOrganizationAndTeam(repositories: Repositories) {
  const organization = await repositories.organizationsRepository.getBySlug(DEFAULT_ORGANIZATION.slug);
  // findByName also returns a soft-deleted team; its row keeps the name, so it can't be re-created.
  const team = organization
    ? await repositories.teamsRepository.findByName(organization.id, DEFAULT_ORGANIZATION.slug)
    : null;

  return { organization, team };
}

/** The default organization and its live default team, or null until both exist. */
async function findDefaultOrganizationAndTeam(repositories: Repositories): Promise<DefaultOrganizationAndTeam | null> {
  const { organization, team } = await lookUpDefaultOrganizationAndTeam(repositories);

  return organization && team && !team.deletedAt ? { organization, team } : null;
}

/**
 * Creates or repairs whatever is missing of the default organization and team: both for the very first
 * user (who becomes owner), just the team when an earlier createOrganization failed after the organization
 * insert, or restores the team when it was soft-deleted (keeping its id and members).
 */
async function bootstrapDefaultOrganization(
  userId: string,
  repositories: Repositories,
): Promise<DefaultOrganizationAndTeam> {
  // Serializes bootstrap across concurrent sign-ins and API instances. createOrganization is not one
  // transaction, so anyone who saw the organization or team missing waits here until both exist.
  // A dedicated connection, not a pool one, so waiters can't exhaust the pool the bootstrapper needs.
  const client = new Client(connectionSettings);
  await client.connect();

  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [`organization:${DEFAULT_ORGANIZATION.slug}`]);
    const { organization, team } = await lookUpDefaultOrganizationAndTeam(repositories);
    if (organization && team && !team.deletedAt) {
      return { organization, team };
    }

    if (organization && team) {
      await repositories.teamsRepository.restoreById(team.id);
    } else if (organization) {
      await auth.api.createTeam({ body: { name: DEFAULT_ORGANIZATION.slug, organizationId: organization.id } });
    } else {
      // Also creates the default team of the same name, with the user in it.
      await auth.api.createOrganization({
        body: {
          name: DEFAULT_ORGANIZATION.name,
          slug: DEFAULT_ORGANIZATION.slug,
          userId,
        },
      });
    }

    const created = await findDefaultOrganizationAndTeam(repositories);
    if (!created) {
      throw new InternalError({ message: 'Default organization bootstrap did not create the organization and team' });
    }

    return created;
  } finally {
    // Closing the session releases the advisory lock.
    await client.end();
  }
}

/**
 * Puts the user in the default organization and its default team, creating whatever is missing of
 * either. Runs on every sign-in and each step is a no-op once done, so a failure on one sign-in is
 * repaired by the next one instead of leaving the user signed in without memberships.
 */
async function ensureDefaultMembership(userId: string): Promise<{ id: string }> {
  const repositories = createRepositories(db);
  // Lock-free unless the organization or the team is missing.
  const { organization, team } =
    (await findDefaultOrganizationAndTeam(repositories)) ?? (await bootstrapDefaultOrganization(userId, repositories));

  if (!(await repositories.organizationsRepository.hasMember(organization.id, userId))) {
    try {
      await auth.api.addMember({
        body: {
          organizationId: organization.id,
          role: 'member',
          userId,
        },
      });
    } catch (error) {
      // A concurrent sign-in by the same user won the check-then-insert race: the membership is what we wanted.
      const alreadyMember =
        error instanceof APIError && error.body?.code === 'USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION';
      const lostRace = alreadyMember || isUniqueViolation(error);

      if (!lostRace || !(await repositories.organizationsRepository.hasMember(organization.id, userId))) {
        throw error;
      }
    }
  }
  // Idempotent: returns the existing row. Direct, like afterCreateTeam: there is no caller to authorize.
  await repositories.teamsRepository.addMember(team.id, userId);

  return organization;
}

async function isInsideAuthTransaction() {
  return (await getCurrentDBAdapterAsyncLocalStorage()).getStore()?.isTransactionActive === true;
}

export const auth = betterAuth({
  // The SSO plugin's resolveUser requires native transactions; after-hooks still run post-commit.
  database: drizzleAdapter(db, { provider: 'pg', usePlural: true, schema, transaction: true }),
  user: {
    additionalFields: {
      externalId: { type: 'string', required: false, input: false },
    },
  },
  databaseHooks: {
    session: {
      create: {
        // Membership is provisioned here rather than in user.create.after: Better Auth runs that hook
        // once, after the user row commits, so a single failure there was never retried.
        before: async (session, ctx) => {
          // The SSO callback creates the user and their session in one transaction. The user row is
          // not visible to our own connections yet, so provisioning waits for the after hook.
          if (await isInsideAuthTransaction()) {
            return { data: session };
          }
          try {
            const organization = await ensureDefaultMembership(session.userId);

            return {
              data: {
                ...session,
                activeOrganizationId: organization.id,
              },
            };
          } catch (error) {
            // An APIError with a code is what makes the OAuth and SSO callbacks redirect to errorCallbackURL
            // (the login page) instead of answering 500. The driver's text stays in the log.
            ctx?.context.logger.error('Default membership provisioning failed during sign-in', error);
            throw APIError.from('INTERNAL_SERVER_ERROR', {
              code: SignInErrorCode.ProvisioningFailed,
              message: 'Sign-in could not be completed. Try again.',
            });
          }
        },
        // Runs after the transaction commits. A failure here would leave the user signed in without
        // memberships, and Better Auth only logs it, so the session is removed and the user signs in again.
        after: async (session, ctx) => {
          if (session.activeOrganizationId || !ctx) {
            return;
          }
          try {
            const organization = await ensureDefaultMembership(session.userId);
            await ctx.context.internalAdapter.updateSession(session.token, { activeOrganizationId: organization.id });
          } catch (error) {
            await ctx.context.internalAdapter.deleteSession(session.token);
            throw error;
          }
        },
      },
    },
  },
  plugins: [
    organization({
      ...organizationPluginOptions,
      roles: organizationRoles,
      membershipLimit: 1000000,
      organizationHooks: {
        beforeCreateTeam,
        afterCreateTeam,
      },
    }),
    ...(ssoConfig ? [createSsoPlugin(ssoConfig)] : []),
  ],
  // Only a private-network IdP (local Keycloak, VPN) is trusted: trusted origins skip better-auth's SSRF checks.
  trustedOrigins: [
    ...getCorsOrigins(),
    ...(ssoConfig && !isPublicRoutableHost(new URL(ssoConfig.issuerOrigin).hostname) ? [ssoConfig.issuerOrigin] : []),
  ],
  ...(process.env.AUTH_COOKIE_DOMAIN
    ? {
        advanced: {
          crossSubDomainCookies: {
            enabled: true,
            domain: process.env.AUTH_COOKIE_DOMAIN,
          },
        },
      }
    : {}),
  socialProviders: 'socialProviders' in authConfig ? authConfig.socialProviders : {},
});
