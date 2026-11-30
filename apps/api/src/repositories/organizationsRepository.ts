// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { and, eq } from 'drizzle-orm';

import type { DbOrTx } from '../types/db.js';
import { members, organizations } from 'db/schema/auth.js';

export type OrganizationSelect = typeof organizations.$inferSelect;
export type OrganizationsRepository = ReturnType<typeof createOrganizationsRepository>;

function createOrganizationsRepository(db: DbOrTx) {
  return {
    getBySlug: async (slug: string) => {
      const [organization = null] = await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(eq(organizations.slug, slug))
        .limit(1);

      return organization;
    },
    hasMember: async (organizationId: string, userId: string) => {
      const [member] = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, organizationId), eq(members.userId, userId)))
        .limit(1);

      return Boolean(member);
    },
  };
}

export default createOrganizationsRepository;
