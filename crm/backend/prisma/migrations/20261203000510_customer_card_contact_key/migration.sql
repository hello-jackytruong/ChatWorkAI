-- Build the tenant-scoped foreign key's target without blocking Contact writes.
CREATE UNIQUE INDEX CONCURRENTLY "contacts_org_id_id_key" ON "contacts" ("org_id", "id");
