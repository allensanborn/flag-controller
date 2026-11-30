// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionType, SubjectType, TeamCreateErrorCode } from 'shared-types';
import { APIError } from 'better-auth/api';

import { SYSTEM } from '../constants/common.js';
import { afterCreateTeam, auth, beforeCreateTeam, organizationRoles } from '../auth.js';
import { mockRepositories } from 'test/testUtils.js';

const mocks = vi.hoisted(() => ({
  betterAuth: vi.fn(),
  drizzle: vi.fn(),
  lockClient: { connect: vi.fn(), query: vi.fn(), end: vi.fn() },
  getStore: vi.fn(),
}));

vi.mock('@better-auth/core/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@better-auth/core/context')>()),
  getCurrentDBAdapterAsyncLocalStorage: async () => ({ getStore: mocks.getStore }),
}));

vi.mock('pg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('pg')>()),
  Client: class {
    connect = mocks.lockClient.connect;
    query = mocks.lockClient.query;
    end = mocks.lockClient.end;
  },
}));

vi.mock('../utils/createRepositories.js', () => ({
  default: vi.fn(() => ({
    organizationsRepository: mockRepositories.organizationsRepository,
    teamsRepository: mockRepositories.teamsRepository,
    logsRepository: mockRepositories.logsRepository,
  })),
}));

describe('auth database hooks', () => {
  const hooks = auth.options.databaseHooks;
  const session = {
    id: 'session-1',
    createdAt: new Date(),
    updatedAt: new Date(),
    userId: 'user-1',
    activeOrganizationId: null,
    expiresAt: new Date(),
    token: '',
  };
  const organization = {
    createdAt: new Date(),
    id: 'org-1',
    name: 'default',
    slug: 'default',
  };
  const team = {
    id: 'team-1',
    organizationId: 'org-1',
    name: 'my-team',
  };
  const user = {
    createdAt: new Date(),
    email: 'user@example.com',
    emailVerified: false,
    id: 'user-1',
    name: 'User',
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('session create before hook', () => {
    const provisioningFailed = { status: 'INTERNAL_SERVER_ERROR', body: { code: 'PROVISIONING_FAILED' } };
    const { getBySlug, hasMember } = mockRepositories.organizationsRepository;
    const { findByName, addMember: addTeamMember } = mockRepositories.teamsRepository;
    const defaultOrganization = { id: 'org-1', name: 'default' };
    const defaultTeam = {
      ...team,
      name: 'default',
      memberCount: 1,
      createdAt: new Date(),
      updatedAt: null,
      deletedAt: null,
    };

    it('adds a new user to the existing default organization and team without taking the lock', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(false);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(findByName).toHaveBeenCalledExactlyOnceWith('org-1', 'default');
      expect(hasMember).toHaveBeenCalledExactlyOnceWith('org-1', session.userId);
      expect(auth.api.addMember).toHaveBeenCalledExactlyOnceWith({
        body: {
          organizationId: 'org-1',
          role: 'member',
          userId: session.userId,
        },
      });
      expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
      expect(mocks.lockClient.connect).not.toHaveBeenCalled();
    });

    it('skips the organization membership but still ensures the team membership for an existing member', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(true);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(auth.api.addMember).not.toHaveBeenCalled();
      expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
    });

    it('logs the original error and fails the sign-in with a coded APIError', async () => {
      const failure = new Error('connection terminated unexpectedly');
      getBySlug.mockRejectedValue(failure);
      const logger = { error: vi.fn() };

      const rejection = await hooks.session.create.before(session, { context: { logger } } as never).catch((e) => e);

      expect(rejection).toMatchObject(provisioningFailed);
      expect(rejection.body.message).not.toContain('connection');
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), failure);
    });

    describe('when a concurrent sign-in adds the same user first', () => {
      const alreadyAMember = APIError.from('BAD_REQUEST', {
        code: 'USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION',
        message: 'User is already a member of this organization',
      });
      const uniqueViolation = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
      });

      it.each([
        ['Better Auth already-a-member error', alreadyAMember],
        ['unique violation', uniqueViolation],
        ['wrapped unique violation', new Error('Failed query', { cause: uniqueViolation })],
      ])('signs in when addMember rejects with a %s and the membership now exists', async (_name, error) => {
        getBySlug.mockResolvedValue(defaultOrganization);
        findByName.mockResolvedValue(defaultTeam);
        hasMember.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        vi.mocked(auth.api.addMember).mockRejectedValueOnce(error);

        const result = await hooks.session.create.before(session, null);

        expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
        expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
      });

      it('rethrows when addMember fails with a unique violation but the membership still does not exist', async () => {
        getBySlug.mockResolvedValue(defaultOrganization);
        findByName.mockResolvedValue(defaultTeam);
        hasMember.mockResolvedValue(false);
        vi.mocked(auth.api.addMember).mockRejectedValueOnce(uniqueViolation);

        await expect(hooks.session.create.before(session, null)).rejects.toMatchObject(provisioningFailed);
        expect(addTeamMember).not.toHaveBeenCalled();
      });

      it('rethrows an unrelated addMember error without re-checking the membership', async () => {
        getBySlug.mockResolvedValue(defaultOrganization);
        findByName.mockResolvedValue(defaultTeam);
        hasMember.mockResolvedValue(false);
        vi.mocked(auth.api.addMember).mockRejectedValueOnce(new Error('connection terminated unexpectedly'));

        await expect(hooks.session.create.before(session, null)).rejects.toMatchObject(provisioningFailed);
        expect(hasMember).toHaveBeenCalledOnce();
      });
    });

    it('creates the default organization with the first user as owner, under an advisory lock', async () => {
      getBySlug.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(true);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(mocks.lockClient.query).toHaveBeenCalledExactlyOnceWith('select pg_advisory_lock(hashtext($1))', [
        'organization:default',
      ]);
      expect(auth.api.createOrganization).toHaveBeenCalledExactlyOnceWith({
        body: {
          name: 'default',
          slug: 'default',
          userId: session.userId,
        },
      });
      expect(auth.api.createTeam).not.toHaveBeenCalled();
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
      expect(auth.api.addMember).not.toHaveBeenCalled();
    });

    it('restores a soft-deleted default team instead of using it or creating another', async () => {
      const deletedTeam = { ...defaultTeam, deletedAt: new Date() };
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValueOnce(deletedTeam).mockResolvedValueOnce(deletedTeam).mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(true);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(mockRepositories.teamsRepository.restoreById).toHaveBeenCalledExactlyOnceWith('team-1');
      expect(auth.api.createTeam).not.toHaveBeenCalled();
      expect(auth.api.createOrganization).not.toHaveBeenCalled();
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
      expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
    });

    it('takes the lock when the default team is soft-deleted', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValue({ ...defaultTeam, deletedAt: new Date() });

      await expect(hooks.session.create.before(session, null)).rejects.toMatchObject(provisioningFailed);
      expect(mocks.lockClient.connect).toHaveBeenCalledOnce();
    });

    it('recreates a missing default team under the existing organization', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(false);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(auth.api.createTeam).toHaveBeenCalledExactlyOnceWith({
        body: { name: 'default', organizationId: 'org-1' },
      });
      expect(auth.api.createOrganization).not.toHaveBeenCalled();
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
      expect(auth.api.addMember).toHaveBeenCalledOnce();
      expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
    });

    it('uses the organization and team another sign-in finished while it waited for the lock', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValueOnce(null).mockResolvedValue(defaultTeam);
      hasMember.mockResolvedValue(false);

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: { ...session, activeOrganizationId: 'org-1' } });
      expect(auth.api.createOrganization).not.toHaveBeenCalled();
      expect(auth.api.createTeam).not.toHaveBeenCalled();
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
      expect(auth.api.addMember).toHaveBeenCalledOnce();
    });

    it('releases the lock when creating the default organization fails', async () => {
      getBySlug.mockResolvedValue(null);
      vi.mocked(auth.api.createOrganization).mockRejectedValue(new Error('boom'));

      await expect(hooks.session.create.before(session, null)).rejects.toMatchObject(provisioningFailed);
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
    });

    it('fails the sign-in when bootstrap still leaves the default team missing', async () => {
      getBySlug.mockResolvedValue(defaultOrganization);
      findByName.mockResolvedValue(null);

      await expect(hooks.session.create.before(session, null)).rejects.toMatchObject(provisioningFailed);
      expect(mocks.lockClient.end).toHaveBeenCalledOnce();
      expect(auth.api.addMember).not.toHaveBeenCalled();
    });

    it('leaves provisioning to the after hook inside the SSO callback transaction, where the user is not committed', async () => {
      mocks.getStore.mockReturnValue({ isTransactionActive: true });

      const result = await hooks.session.create.before(session, null);

      expect(result).toEqual({ data: session });
      expect(getBySlug).not.toHaveBeenCalled();
      expect(auth.api.addMember).not.toHaveBeenCalled();
    });
  });

  describe('session create after hook', () => {
    const { getBySlug, hasMember } = mockRepositories.organizationsRepository;
    const { findByName, addMember: addTeamMember } = mockRepositories.teamsRepository;
    const updateSession = vi.fn();
    const deleteSession = vi.fn();
    const ctx = { context: { internalAdapter: { updateSession, deleteSession } } } as never;

    it('provisions the user and sets the active organization on a session created without one', async () => {
      getBySlug.mockResolvedValue({ id: 'org-1', name: 'default' });
      findByName.mockResolvedValue({ id: 'team-1', name: 'default', deletedAt: null } as never);
      hasMember.mockResolvedValue(false);

      await hooks.session.create.after({ ...session, token: 'token-1' }, ctx);

      expect(auth.api.addMember).toHaveBeenCalledExactlyOnceWith({
        body: { organizationId: 'org-1', role: 'member', userId: session.userId },
      });
      expect(addTeamMember).toHaveBeenCalledExactlyOnceWith('team-1', session.userId);
      expect(updateSession).toHaveBeenCalledExactlyOnceWith('token-1', { activeOrganizationId: 'org-1' });
    });

    it('leaves a session that already has an active organization alone', async () => {
      await hooks.session.create.after({ ...session, activeOrganizationId: 'org-1' }, ctx);

      expect(getBySlug).not.toHaveBeenCalled();
      expect(updateSession).not.toHaveBeenCalled();
    });

    it('removes the session and rethrows when provisioning fails, so the user is not left without memberships', async () => {
      const failure = new Error('connection terminated unexpectedly');
      getBySlug.mockRejectedValue(failure);

      await expect(hooks.session.create.after({ ...session, token: 'token-1' }, ctx)).rejects.toBe(failure);
      expect(deleteSession).toHaveBeenCalledExactlyOnceWith('token-1');
      expect(updateSession).not.toHaveBeenCalled();
    });
  });

  describe('beforeCreateTeam organization hook', () => {
    it('normalizes the team name into lowercase, kebab-case', async () => {
      const result = await beforeCreateTeam({
        team: { name: 'My Team', organizationId: organization.id },
        organization,
      });

      expect(result).toEqual({ data: { name: team.name, organizationId: organization.id } });
    });

    it('leaves an already normalized team name unchanged', async () => {
      const result = await beforeCreateTeam({
        team: { name: team.name, organizationId: organization.id },
        organization,
      });

      expect(result).toEqual({ data: { name: team.name, organizationId: organization.id } });
    });

    it('checks for an existing team using the normalized name', async () => {
      await beforeCreateTeam({
        team: { name: 'My Team', organizationId: organization.id },
        organization,
      });

      expect(mockRepositories.teamsRepository.findByName).toHaveBeenCalledExactlyOnceWith(organization.id, team.name);
    });

    it('rejects a team name that is already in use', async () => {
      mockRepositories.teamsRepository.findByName.mockResolvedValueOnce({
        ...team,
        createdAt: new Date(),
        deletedAt: null,
        memberCount: 0,
        updatedAt: null,
      });

      await expect(
        beforeCreateTeam({ team: { name: team.name, organizationId: organization.id }, organization }),
      ).rejects.toMatchObject({
        status: 'CONFLICT',
        body: { code: TeamCreateErrorCode.AlreadyExists, message: 'Team already exists' },
      });
    });
  });

  describe('afterCreateTeam organization hook', () => {
    it('adds the creator as the first member so the team is theirs to administer', async () => {
      await afterCreateTeam({ team: { ...team, createdAt: new Date() }, user, organization });

      expect(mockRepositories.teamsRepository.addMember).toHaveBeenCalledExactlyOnceWith('team-1', 'user-1');
      expect(mockRepositories.logsRepository.create).toHaveBeenCalledExactlyOnceWith({
        action: ActionType.Create,
        actorId: user.id,
        applicationId: null,
        newData: {
          name: team.name,
        },
        oldData: null,
        subjectId: team.id,
        subjectKey: team.name,
        subjectType: SubjectType.Team,
      });
    });

    it('does nothing when there is no creator to attribute the team to', async () => {
      await afterCreateTeam({ team: { ...team, createdAt: new Date() }, organization });

      expect(mockRepositories.teamsRepository.addMember).not.toHaveBeenCalled();
      expect(mockRepositories.logsRepository.create).toHaveBeenCalledExactlyOnceWith({
        action: ActionType.Create,
        actorId: SYSTEM,
        applicationId: null,
        newData: {
          name: team.name,
        },
        oldData: null,
        subjectId: team.id,
        subjectKey: team.name,
        subjectType: SubjectType.Team,
      });
    });
  });
});

describe('organizationRoles', () => {
  it('denies members every better-auth membership mutation so team membership only changes via /teams', () => {
    const { member } = organizationRoles;

    expect(member.authorize({ team: ['create'] }).success).toBe(true);
    expect(member.authorize({ team: ['update'] }).success).toBe(false);
    expect(member.authorize({ team: ['delete'] }).success).toBe(false);
    expect(member.authorize({ member: ['create'] }).success).toBe(false);
    expect(member.authorize({ member: ['update'] }).success).toBe(false);
    expect(member.authorize({ member: ['delete'] }).success).toBe(false);
  });
});
