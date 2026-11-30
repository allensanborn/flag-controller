// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration test against a real Postgres: a user can be a member of an organization, and of a team,
 * at most once.
 *
 * `members` and `team_members` had no unique index, and the app adds members check-then-insert, so two
 * concurrent requests for the same (organization, user) or (team, user) could both insert and leave
 * duplicate rows.
 *
 * Skipped unless TEST_DATABASE_URL points at a Postgres where the role may CREATE DATABASE. The test
 * works in its own throwaway database, so it cannot collide with other real-database test files.
 */
import { and, count, eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { members, organizations, teamMembers, teams, users } from '../db/schema/auth.js';
import createTeamsRepository from '../repositories/teamsRepository.js';

const adminUrl = process.env.TEST_DATABASE_URL;
const testDbName = `membership_uniqueness_${process.pid}`;

describe.skipIf(!adminUrl)('membership uniqueness', () => {
  let admin: Pool;
  let pool: Pool;
  let db: NodePgDatabase;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl });
    await admin.query(`drop database if exists ${testDbName}`);
    await admin.query(`create database ${testDbName}`);

    const url = new URL(adminUrl as string);
    url.pathname = `/${testDbName}`;
    pool = new Pool({ connectionString: url.toString() });
    db = drizzle<Record<string, never>>(pool);

    await migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });

    await db.insert(users).values({ id: 'u1', name: 'U1', email: 'u1@example.com' });
    await db.insert(organizations).values({ id: 'o1', name: 'O1', slug: 'o1', createdAt: new Date() });
    await db.insert(teams).values({ id: 't1', name: 'T1', organizationId: 'o1', createdAt: new Date() });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${testDbName}`);
    await admin?.end();
  });

  it('keeps one team_members row when addMember races for the same team and user', async () => {
    const repository = createTeamsRepository(db);

    // check-then-insert only races if both selects run before either insert, so retry on fresh pairs.
    for (let attempt = 0; attempt < 20; attempt++) {
      const teamId = `race-team-${attempt}`;
      await db.insert(teams).values({ id: teamId, name: teamId, organizationId: 'o1', createdAt: new Date() });

      const settled = await Promise.allSettled([
        repository.addMember(teamId, 'u1'),
        repository.addMember(teamId, 'u1'),
      ]);
      expect(settled.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);

      const [result] = await db.select({ rows: count() }).from(teamMembers).where(eq(teamMembers.teamId, teamId));
      expect(result?.rows).toBeLessThanOrEqual(1);
    }
  });

  it('rejects a second members row for the same organization and user', async () => {
    const insert = (id: string) =>
      db.insert(members).values({ id, organizationId: 'o1', userId: 'u1', role: 'member', createdAt: new Date() });

    await Promise.allSettled([insert('m1'), insert('m2')]);

    const [result] = await db
      .select({ rows: count() })
      .from(members)
      .where(and(eq(members.organizationId, 'o1'), eq(members.userId, 'u1')));
    expect(result?.rows).toBeLessThanOrEqual(1);
  });

  it('rejects a second team_members row for the same team and user', async () => {
    const insert = (id: string) => db.insert(teamMembers).values({ id, teamId: 't1', userId: 'u1' });

    await Promise.allSettled([insert('tm1'), insert('tm2')]);

    const [result] = await db
      .select({ rows: count() })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, 't1'), eq(teamMembers.userId, 'u1')));
    expect(result?.rows).toBeLessThanOrEqual(1);
  });
});

describe.skipIf(!adminUrl)('unique membership index migration', () => {
  const dbName = `${testDbName}_dedupe`;
  const migrationsFolder = resolve(__dirname, '../../drizzle');
  let admin: Pool;
  let pool: Pool;
  let db: NodePgDatabase;

  beforeAll(async () => {
    admin = new Pool({ connectionString: adminUrl });
    await admin.query(`drop database if exists ${dbName}`);
    await admin.query(`create database ${dbName}`);
    const url = new URL(adminUrl as string);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    db = drizzle<Record<string, never>>(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop database if exists ${dbName}`);
    await admin?.end();
  });

  it('deletes existing duplicates, keeping the earliest row per pair, then adds the unique indexes', async () => {
    // Apply every migration but the last (the unique indexes) so the tables can hold duplicates, as a pre-fix database may.
    const journalPath = join(migrationsFolder, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    const baseline = mkdtempSync(join(tmpdir(), 'membership-baseline-'));
    cpSync(migrationsFolder, baseline, { recursive: true });
    writeFileSync(
      join(baseline, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }),
    );
    await migrate(db, { migrationsFolder: baseline });

    const t = (iso: string) => new Date(iso);
    await db.insert(users).values([
      { id: 'u1', name: 'U1', email: 'u1@example.com' },
      { id: 'u2', name: 'U2', email: 'u2@example.com' },
    ]);
    await db.insert(organizations).values({ id: 'o1', name: 'O1', slug: 'o1', createdAt: t('2026-01-01') });
    await db.insert(teams).values({ id: 't1', name: 'T1', organizationId: 'o1', createdAt: t('2026-01-01') });
    await db.insert(members).values([
      { id: 'm-late', organizationId: 'o1', userId: 'u1', createdAt: t('2026-03-01') },
      { id: 'm-early-b', organizationId: 'o1', userId: 'u1', createdAt: t('2026-02-01') },
      { id: 'm-early-a', organizationId: 'o1', userId: 'u1', createdAt: t('2026-02-01') },
      { id: 'm-other', organizationId: 'o1', userId: 'u2', createdAt: t('2026-03-01') },
    ]);
    await db.insert(teamMembers).values([
      { id: 'tm-null', teamId: 't1', userId: 'u1', createdAt: null },
      { id: 'tm-late', teamId: 't1', userId: 'u1', createdAt: t('2026-03-01') },
      { id: 'tm-early', teamId: 't1', userId: 'u1', createdAt: t('2026-02-01') },
      { id: 'tm-other', teamId: 't1', userId: 'u2', createdAt: null },
    ]);

    await migrate(db, { migrationsFolder });

    const ids = async (table: typeof members | typeof teamMembers) =>
      (await db.select({ id: table.id }).from(table)).map((row) => row.id).sort();
    expect(await ids(members)).toEqual(['m-early-a', 'm-other']);
    expect(await ids(teamMembers)).toEqual(['tm-early', 'tm-other']);

    const { rows } = await pool.query<{ indexname: string }>(
      `select indexname from pg_indexes where indexname in ('members_organizationId_userId_uidx', 'teamMembers_teamId_userId_uidx') order by indexname`,
    );
    expect(rows.map((row) => row.indexname)).toEqual([
      'members_organizationId_userId_uidx',
      'teamMembers_teamId_userId_uidx',
    ]);
  });
});
