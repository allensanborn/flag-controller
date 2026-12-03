// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';

import { serviceCreators } from '../createServices.js';
import { mockRepositories, mockWithTransaction } from 'test/testUtils.js';
import createServices from '../createServices.js';

vi.mock('services/applicationsService.js', { spy: true });
vi.mock('services/environmentsService.js', { spy: true });
vi.mock('services/featureFlagService.js', { spy: true });
vi.mock('services/flagEnvironmentsService.js', { spy: true });
vi.mock('services/flagdService.js', { spy: true });
vi.mock('services/logsService.js', { spy: true });
vi.mock('services/organizationsService.js', { spy: true });
vi.mock('services/rulesService.js', { spy: true });
vi.mock('services/segmentsService.js', { spy: true });
vi.mock('services/teamsService.js', { spy: true });
vi.mock('services/usersService.js', { spy: true });
vi.mock('services/variationsService.js', { spy: true });

describe('createServices', () => {
  it('passes every other service to each service', () => {
    vi.clearAllMocks();
    const services = createServices(mockRepositories, mockWithTransaction);

    expect(Object.keys(serviceCreators).sort()).toEqual(
      Object.keys(services)
        .filter((name) => name !== 'authorizationService')
        .sort(),
    );
    expect(services.authorizationService).toBeDefined();

    for (const [name, creator] of Object.entries(serviceCreators)) {
      const otherServices = Object.fromEntries(Object.entries(services).filter(([key]) => key !== name));

      expect(creator).toHaveBeenCalledExactlyOnceWith({
        repositories: mockRepositories,
        withTransaction: mockWithTransaction,
        services: otherServices,
      });
      expect(Object.keys(vi.mocked(creator).mock.calls[0][0].services).sort()).toEqual(
        Object.keys(otherServices).sort(),
      );
    }
  });
});
