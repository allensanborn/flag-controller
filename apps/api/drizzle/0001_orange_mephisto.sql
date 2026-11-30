-- Remove existing duplicates first (keep the earliest row per pair; NULL created_at sorts last) so the unique indexes can be built.
DELETE FROM "members" WHERE "id" IN (
	SELECT "id" FROM (
		SELECT "id", row_number() OVER (PARTITION BY "organization_id", "user_id" ORDER BY "created_at", "id") AS "rn" FROM "members"
	) "ranked" WHERE "rn" > 1
);--> statement-breakpoint
DELETE FROM "team_members" WHERE "id" IN (
	SELECT "id" FROM (
		SELECT "id", row_number() OVER (PARTITION BY "team_id", "user_id" ORDER BY "created_at", "id") AS "rn" FROM "team_members"
	) "ranked" WHERE "rn" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "members_organizationId_userId_uidx" ON "members" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "teamMembers_teamId_userId_uidx" ON "team_members" USING btree ("team_id","user_id");
