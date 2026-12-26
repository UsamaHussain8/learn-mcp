import { exports } from "cloudflare:workers";
import { tenantObjectName } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import type { UserState } from "./user-state";

// The ONE way to reach a user's UserState object. Tools call this with the
// request's tenant context, never with anything from their own arguments.
//
// The name is org:<orgId>:user:<userId>, built by tenantObjectName from the
// company and user that src/index.ts verified for this request: the company
// from the signed access token's org_id claim, the user from its subject,
// and membership re-checked in D1 before any tool runs. A name built from tool
// input could be any string a model (or a prompt injection) chose, and the
// same name always reaches the same object, so it would open another person's
// draft, or another company's. Putting the company first also means the same
// person in two companies gets two separate objects.
//
// `exports` is this Worker's own exports. A Worker calls its own Durable
// Object class through them, so the cf config declares the class under
// `exports` and needs no env binding for it (cloudflare.config.ts).
//
// The cast: the generated types only know this Worker's exports when
// cloudflare.config.ts imports src/index.ts itself, and that import makes the
// Env type depend on the code that uses Env, which TypeScript can't resolve.
// So the config names the entry by path, and we state the one type we use.
type OwnExports = { UserState: DurableObjectNamespace<UserState> };

export function userStateFor(tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  // Build the name first: it throws on a malformed ID, before any object is touched.
  const name = tenantObjectName(tenant, "user");
  return (exports as unknown as OwnExports).UserState.getByName(name);
}
