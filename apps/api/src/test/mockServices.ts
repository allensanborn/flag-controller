// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { vi } from 'vitest';

import createServices from 'utils/createServices.js';
import type { MockedMethods } from '../types/tests.js';
import { createMockWithTransaction, createRepositoryMocks } from './mockRepositories.js';

function mockService<R extends object>(repository: R): MockedMethods<R> {
  const out = {} as MockedMethods<R>;

  for (const key of Object.keys(repository) as Array<keyof MockedMethods<R>>) {
    out[key] = vi.fn() as MockedMethods<R>[typeof key];
  }

  return out;
}

const repositoryMocks = createRepositoryMocks();
const noopWithTransaction = createMockWithTransaction(repositoryMocks);

export const createServiceMocks = () => {
  const services = createServices(repositoryMocks, noopWithTransaction);

  return {
    applications: mockService(services.applicationsService),
    authorization: mockService(services.authorizationService),
    environments: mockService(services.environmentsService),
    featureFlags: mockService(services.featureFlagService),
    flagEnvironments: mockService(services.flagEnvironmentsService),
    flagd: mockService(services.flagdService),
    logs: mockService(services.logsService),
    organizations: mockService(services.organizationsService),
    rules: mockService(services.rulesService),
    segments: mockService(services.segmentsService),
    teams: mockService(services.teamsService),
    users: mockService(services.usersService),
    variations: mockService(services.variationsService),
  };
};

type ServiceMocks = ReturnType<typeof createServiceMocks>;

let singleton: ServiceMocks | null = null;

export function getMockServices(): ServiceMocks {
  if (!singleton) singleton = createServiceMocks();
  return singleton;
}
