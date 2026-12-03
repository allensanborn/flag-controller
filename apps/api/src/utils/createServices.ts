// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import createApplicationsService from 'services/applicationsService.js';
import createAuthorizationService from 'services/authorizationService.js';
import createEnvironmentsService from 'services/environmentsService.js';
import createFeatureFlagService from 'services/featureFlagService.js';
import createFlagEnvironmentsService from 'services/flagEnvironmentsService.js';
import createFlagdService from 'services/flagdService.js';
import createLogsService from 'services/logsService.js';
import createOrganizationsService from 'services/organizationsService.js';
import createRulesService from 'services/rulesService.js';
import createSegmentsService from 'services/segmentsService.js';
import createTeamsService from 'services/teamsService.js';
import createUsersService from 'services/usersService.js';
import createVariationsService from 'services/variationsService.js';
import type { Repositories } from 'utils/createRepositories.js';
import type { ServiceDependencies, Services } from '../types/services.js';
import type { WithTransaction } from 'utils/withTransaction.js';

type ServiceKey = Exclude<keyof Services, 'authorizationService'>;
type ServiceCreators = { [K in ServiceKey]: (dependencies: ServiceDependencies<K>) => Services[K] };

export const serviceCreators: ServiceCreators = {
  applicationsService: createApplicationsService,
  environmentsService: createEnvironmentsService,
  featureFlagService: createFeatureFlagService,
  flagEnvironmentsService: createFlagEnvironmentsService,
  flagdService: createFlagdService,
  logsService: createLogsService,
  organizationsService: createOrganizationsService,
  rulesService: createRulesService,
  segmentsService: createSegmentsService,
  teamsService: createTeamsService,
  usersService: createUsersService,
  variationsService: createVariationsService,
};

function createServices(repositories: Repositories, withTransaction: WithTransaction) {
  const authorizationService = createAuthorizationService({ repositories });
  const services = new Map<ServiceKey, Services[ServiceKey]>();
  const names = Object.keys(serviceCreators) as ServiceKey[];

  function getService<K extends ServiceKey>(name: K): Services[K] {
    const cached = services.get(name);
    if (cached !== undefined) return cached as Services[K];

    const service = serviceCreators[name]({
      repositories,
      withTransaction,
      services: getServicesFor(name),
    });
    services.set(name, service);

    return service;
  }

  function getServicesFor<K extends ServiceKey>(serviceKey: K) {
    const services: Partial<Services> = { authorizationService };

    for (const name of names) {
      if (name !== serviceKey) {
        Object.defineProperty(services, name, {
          configurable: true,
          enumerable: true,
          get: () => getService(name),
        });
      }
    }
    return services as Omit<Services, K>;
  }

  return {
    applicationsService: getService('applicationsService'),
    authorizationService,
    environmentsService: getService('environmentsService'),
    featureFlagService: getService('featureFlagService'),
    flagEnvironmentsService: getService('flagEnvironmentsService'),
    flagdService: getService('flagdService'),
    logsService: getService('logsService'),
    organizationsService: getService('organizationsService'),
    rulesService: getService('rulesService'),
    segmentsService: getService('segmentsService'),
    teamsService: getService('teamsService'),
    usersService: getService('usersService'),
    variationsService: getService('variationsService'),
  };
}

export default createServices;
