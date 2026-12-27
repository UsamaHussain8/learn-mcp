-- Step 16: the counters behind the sign-in limits (src/auth/options.ts): one row
-- per internet address and route. Written by the Better Auth CLI, as 0001 was.
-- The library deletes rows whose time is over.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
