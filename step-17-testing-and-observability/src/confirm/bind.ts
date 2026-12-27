import type { Tenant } from "../tenant/tenant";

/** form: the person typed into a form their app showed. token: the two-call way, for apps without forms. */
export type Channel = "form" | "token";

export type Binding = {
  tenant: Pick<Tenant, "orgId" | "userId" | "clientId">;
  tool: string;
  args: Record<string, unknown>;
  channel: Channel;
};

// THE BIND FUNCTION: everything a confirmation is tied to. The SDK's codec
// seals what we give it here and nothing else, so anything missing from this
// list would be something a confirmation could be moved between.
//
//   company    another company can't use it, even the same person's other company
//   user       nor can a colleague
//   app        nor the same person's other app (their Claude, then their ChatGPT)
//   tool       a yes to clear_draft is not a yes to remove_member
//   channel    the state behind a form is not a token for skipping the form
//   arguments  a yes to removing Sara is not a yes to removing Bilal
//
// The first four come from the verified token and the code, never from the
// caller. The codec adds the expiry itself. JSON, not strings joined with a
// separator, so ["a", "b:c"] and ["a:b", "c"] can never give the same text.
// The codec keeps only a keyed fingerprint of this, so none of it is readable
// in what the app receives.
export function bindingText({ tenant, tool, args, channel }: Binding): string {
  return JSON.stringify(["stockroom-confirmation", 1, tenant.orgId, tenant.userId, tenant.clientId, tool, channel, sorted(args)]);
}

// The same arguments in another order are the same arguments. An argument left
// out and one sent as undefined are the same too: JSON drops undefined.
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sorted(v)]),
  );
}
