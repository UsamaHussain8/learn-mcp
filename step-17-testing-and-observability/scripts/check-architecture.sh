#!/usr/bin/env bash
# Checks that the code keeps the rules in ARCHITECTURE.md. Run it from anywhere:
#
#   bash scripts/check-architecture.sh
#
# It prints the rule, the file and the line for each break, and exits with 1.
# It also fails when it can't do its job: a folder or file it names is missing,
# a search has an error, or a search finds nothing where the code is known to be.
#
# WHAT IT CANNOT CATCH. It searches the text of the source, line by line. It
# doesn't run the code or understand it, so it misses:
#   - a name built from pieces ("set_" + "config") or spread over several lines
#   - a value handed on: an allowed file may read a secret and return it, or
#     export a function that gives any caller too much
#   - a wrong use of an allowed door, such as opening the right store with
#     another company's tenant. The cross-tenant tests are for that.
#   - an ID field with an unusual name, or one put together from other files.
#     test/tenancy/tenant-context.test.ts asks the server for its real tool list.
#   - what a package in node_modules does, and scripts/ and test/, which run
#     on a developer's computer and are not part of the server
#   - a change to this file. Adding a file to a list below switches the rule off
#     for it, so a person must approve every change here.
# Lines that are only a comment are skipped. A comment after code is searched.

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

breaks=0
broken() { echo "CHECK BROKEN: $1" >&2; exit 2; }

for dir in src src/tools src/db src/tenant widgets; do
  [ -d "$dir" ] || broken "the folder $dir is missing"
done

# search PATTERN PLACE...  puts the matching lines, as file:line:code, in $found.
search() {
  local pattern=$1 code; shift
  found=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude-dir=node_modules -e "$pattern" -- "$@")
  code=$?
  [ "$code" -le 1 ] || broken "the search for $pattern had an error"
  # Skip lines that are only a comment: // ..., or the * ... lines of a block.
  found=$(sed -E '/^[^:]+:[0-9]+:[[:space:]]*(\/\/|\*[[:space:]\/]|\/\*[^/]*$|\/\*.*\*\/[[:space:]]*$)/d' <<<"$found") || broken "sed had an error"
}

report() { # RULE  file:line:code
  local place=${2%%:*} rest=${2#*:}
  echo "FAIL $1"
  echo "     $place:${rest%%:*}: $(sed -E 's/^[[:space:]]+//; s/\r$//' <<<"${rest#*:}")"
  breaks=$((breaks + 1))
}

# only RULE PATTERN "ALLOWED FILES" PLACE...  Each allowed file must exist and
# must still match, so a mistyped pattern or an out-of-date list is noticed.
only() {
  local rule=$1 pattern=$2 allowed=$3 file line; shift 3
  search "$pattern" "$@"
  for file in $allowed; do
    [ -f "$file" ] || broken "$file is missing, but the rule \"$rule\" names it"
    grep -qF "$file:" <<<"$found" || broken "\"$rule\" expects a match in $file and found none. Fix the search or the list"
  done
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case " $allowed " in *" ${line%%:*} "*) ;; *) report "$rule" "$line" ;; esac
  done <<<"$found"
}

# never RULE PATTERN "ALLOWED LINES" PLACE...  An allowed line is given as
# file:code and must match exactly, one per line; it must still exist.
never() {
  local rule=$1 pattern=$2 allowed=$3 line key seen=""; shift 3
  search "$pattern" "$@"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    key="${line%%:*}:$(sed -E 's/^[^:]+:[0-9]+:[[:space:]]*//; s/[[:space:]]*$//' <<<"$line")"
    if [ -n "$allowed" ] && grep -qxF -- "$key" <<<"$allowed"; then seen+="$key"$'\n'; else report "$rule" "$line"; fi
  done <<<"$found"
  while IFS= read -r line; do
    [ -z "$line" ] || grep -qxF -- "$line" <<<"$seen" || broken "\"$rule\" allows a line that no longer exists: $line"
  done <<<"$allowed"
}

Q="[\"'\`]" # any quote mark

# --- Rule 1: only the tenant module opens a transaction or sets the company ---
only  "1a. Only src/db/tenant.ts calls set_config or names app.tenant_id" \
      "[sS][eE][tT]_[cC][oO][nN][fF][iI][gG]|app\.tenant_id" "src/db/tenant.ts" src widgets
only  "1b. Only src/db/tenant.ts opens or ends a transaction (migrations.ts does for table changes)" \
      "${Q}[[:space:]]*(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK)[[:space:]]*;?[[:space:]]*(${Q}|TRANSACTION|WORK|ISOLATION|READ)|(query|exec)[^(]*\([[:space:]]*${Q}[[:space:]]*([bB][eE][gG][iI][nN]|[sS][tT][aA][rR][tT] |[cC][oO][mM][mM][iI][tT])" \
      "src/db/tenant.ts src/db/migrations.ts" src widgets
never "1c. No file changes a database setting with SET" \
      "${Q}[[:space:]]*([sS][eE][tT]|[rR][eE][sS][eE][tT])[[:space:]]+([lL][oO][cC][aA][lL]|[sS][eE][sS][sS][iI][oO][nN]|[rR][oO][lL][eE]|[a-zA-Z_.]+[[:space:]]*(=|[tT][oO][[:space:]]))" "" src widgets
only  "1d. Only these files may call the functions that take a company to act for" \
      "\b(inTenant|withTenant|tracedTransaction)\b" \
      "src/db/tenant.ts src/db/traced.ts src/db/for-tenant.ts src/db/seed.ts src/tenant/tier.ts src/audit/audit.ts" src widgets

# --- Rule 2: tenant names, and the stores they open ---
only  "2a. Only src/tenant/names.ts builds a KV key or Durable Object name" \
      "${Q}org:" "src/tenant/names.ts" src widgets
only  "2b. Only src/state/user-state-stub.ts opens a Durable Object" \
      "\.(getByName|idFromName|idFromString|newUniqueId)\(" "src/state/user-state-stub.ts" src widgets
only  "2c. Only src/state/user-state-stub.ts reaches the Worker's own exports, where the Durable Object is" \
      "\bexports\b.*cloudflare:workers" "src/state/user-state-stub.ts" src widgets
# 2d, which files may open the KV cache, is the TENANT_CACHE line of rule 3.

# --- Rule 3: secrets and env ---
# Every name in env, and the only files that may read it. The first three are secrets.
ENV_LIST="
BETTER_AUTH_SECRET: src/auth/auth.ts
CONFIRMATION_KEY: src/confirm/confirm.ts
HYPERDRIVE:
AI: src/retrieval/worker-embedder.ts
BETTER_AUTH_URL: src/auth/auth.ts src/auth/members.ts src/events/webhook-send.ts src/index.ts
DB: src/auth/auth.ts src/auth/members.ts src/auth/pages.ts src/events/publish.ts src/imports/consumer.ts src/index.ts src/reports/steps.ts src/tools/approve-report.ts src/tools/list-company-members.ts src/tools/list-my-companies.ts
EVENTS: src/events/messages.ts
EVENTS_DLQ: src/index.ts
EVENTS_QUEUE: src/events/messages.ts src/events/publish.ts src/index.ts
ORDER_IMPORTS: src/tools/bulk-import-orders.ts
ORDER_IMPORTS_DLQ: src/imports/consumer.ts src/index.ts
ORDER_IMPORTS_QUEUE: src/imports/consumer.ts src/index.ts src/tools/bulk-import-orders.ts
REQUESTS_PER_MINUTE: src/state/rate-limit.ts
SALES_REPORTS: src/reports/start.ts src/reports/status.ts src/reports/task-store.ts src/tools/approve-report.ts
SEARCH_CALLS_PER_MINUTE: src/state/rate-limit.ts
TENANT_CACHE: src/playbook/store.ts src/settings/settings.ts
WRITE_CALLS_PER_MINUTE: src/state/rate-limit.ts
"
names=""
while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  name=${entry%%:*}; names+="|$name"
  only "3a. env.$name may be read only by the files listed for it" "\benv\??\.$name\b" "${entry#*:}" src widgets
done <<<"$ENV_LIST"
search "\benv\??\.[A-Za-z_]" src widgets
while IFS= read -r line; do
  [ -n "$line" ] || continue
  # Take away every known name; anything left in env is not on the list.
  left=$(sed -E "s/\benv\??\.(${names#|})\b//g" <<<"${line#*:*:}")
  grep -qE "\benv\??\.[A-Za-z_]" <<<"$left" && report "3b. A name in env that is not on the list" "$line"
done <<<"$found"
# Any other use of the word env: passing it on, renaming it, unpacking it, env[...].
never "3c. env is never passed on whole, renamed, unpacked or searched by a built name" \
      "(^|[^A-Za-z0-9_\$])env([^A-Za-z0-9_\$.?]|\$|\?[^.])" \
'src/db/router.ts:const binding = (env as unknown as Record<string, Hyperdrive | undefined>)[route.database];
src/retrieval/worker-embedder.ts:return embedderFor({ AI: env.AI, EMBEDDINGS: (env as TestSetting).EMBEDDINGS });
src/index.ts:async fetch(request, env, ctx) {
src/index.ts:return handler(request, env, ctx);
src/state/user-state.ts:constructor(ctx: DurableObjectState, env: Env) {
src/state/user-state.ts:super(ctx, env);
src/auth/auth.ts:import { env } from "cloudflare:workers";
src/auth/members.ts:import { env } from "cloudflare:workers";
src/auth/pages.ts:import { env } from "cloudflare:workers";
src/confirm/confirm.ts:import { env } from "cloudflare:workers";
src/db/router.ts:import { env } from "cloudflare:workers";
src/events/messages.ts:import { env } from "cloudflare:workers";
src/events/publish.ts:import { env } from "cloudflare:workers";
src/events/webhook-send.ts:import { env } from "cloudflare:workers";
src/imports/consumer.ts:import { env } from "cloudflare:workers";
src/index.ts:import { env } from "cloudflare:workers";
src/playbook/store.ts:import { env } from "cloudflare:workers";
src/reports/start.ts:import { env } from "cloudflare:workers";
src/reports/status.ts:import { env } from "cloudflare:workers";
src/reports/steps.ts:import { env } from "cloudflare:workers";
src/reports/task-store.ts:import { env } from "cloudflare:workers";
src/retrieval/worker-embedder.ts:import { env } from "cloudflare:workers";
src/settings/settings.ts:import { env } from "cloudflare:workers";
src/state/rate-limit.ts:import { env } from "cloudflare:workers";
src/tools/approve-report.ts:import { env } from "cloudflare:workers";
src/tools/bulk-import-orders.ts:import { env } from "cloudflare:workers";
src/tools/list-company-members.ts:import { env } from "cloudflare:workers";
src/tools/list-my-companies.ts:import { env } from "cloudflare:workers";' src widgets
never "3d. No process.env, import.meta.env or whole-module import of cloudflare:workers" \
      "process\??\.env|import\.meta\.env|\*[[:space:]]+as[^;]*cloudflare:workers" "" src widgets
only  "3e. Only src/db/router.ts reads a database address" \
      "\.connectionString\b" "src/db/router.ts" src widgets

# --- Rule 4: which folders may import which ---
from() { echo "(from|import|require\(|import\()[[:space:]]*${Q}$1"; }
only  "4a. Only src/db/client.ts imports the database driver" \
      "$(from "(pg|pg-[a-z-]+|postgres|@neondatabase/[a-z-]+)(/[^\"'\`]*)?${Q}")" "src/db/client.ts" src widgets
search "$(from "[^\"'\`]*/src/")" widgets
[ -n "$found" ] || broken "rule 4b found no import from src in widgets. Fix the search"
while IFS= read -r line; do
  grep -qE "/src/([a-z-]+/shapes|text)${Q}" <<<"$line" || report "4b. A widget imports only shapes.ts files and text.ts from the server" "$line"
done <<<"$found"
never "4c. No server file imports the migration or seed code" "$(from "[^\"'\`]*/(migrations|seed)(\.ts)?${Q}")" "" src widgets
never "4d. Nothing imports index.ts or server.ts (only index.ts starts server.ts)" "$(from "\.[./]*/(index|server)(\.ts)?${Q}")" \
      'src/index.ts:import { createServer } from "./server";' src
only  "4e. Only src/server.ts imports a tool" "$(from "(\.\./|\./)+tools/")" "src/server.ts" src widgets

# --- Rule 5: no tool input takes a company or a user ---
never "5. No tool input has a company or user ID field" \
      "\b(org|organization|organisation|company|tenant|user|member|owner)(_?[iI][dD])\b[\"']?\??:[[:space:]]*(z\.|[A-Z][A-Za-z]*(Id|ID|Schema|Field)\b)" \
      'src/tools/list-company-members.ts:userId: z.string().describe("The member'"'"'s user id."),' \
      src/tools src/sales src/reports/shapes.ts src/settings src/playbook src/inputs.ts src/confirm

if [ "$breaks" -gt 0 ]; then
  echo
  echo "$breaks break(s) of ARCHITECTURE.md. Fix the code, or ask the owner to change the rule. Never do both in one commit."
  exit 1
fi
echo "Architecture check passed: rules 1 to 5 hold in src/ and widgets/."
