import type { CacheHint, Resource } from "@modelcontextprotocol/server";
import { type Skill, type SkillSource, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { getCompanyPlaybook } from "../playbook/store";
import { getCompanySettings } from "../settings/settings";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields } from "../answers/errors";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./playbook-skill";
// Each skill's files, bundled into the Worker as text at build time (Vite's
// ?raw import). A Worker has no file system to read them from at run time.
import monthlySalesReviewMd from "./monthly-sales-review/SKILL.md?raw";

// Every skill this server serves lives under this prefix, so the monthly
// review's SKILL.md is skill://stockroom/monthly-sales-review/SKILL.md.
export const SKILLS_BASE_URI = "skill://stockroom/";

// The cache hint sent with skills/list, skills/get and every skill file read.
// "private": only this caller's client may keep the answer, never a cache
// shared between users. The list mixes the shared skills with the caller's
// own company's playbook, so even the shared skill's answers are
// marked private: a list or a read can't be half public. One minute keeps a
// client from asking on every turn, and a changed playbook shows up within it.
export const SKILLS_CACHE_HINT: CacheHint = { ttlMs: 60_000, cacheScope: "private" };

/** A skill bundled with the server: its folder under src/skills/ and its files (path in the folder -> text). */
type BundledSkill = { folder: string; files: Record<string, string> };

// The skills every company gets. Each holds no company's data: it only says how
// to use tools that are already scoped to the caller's company.
const SHARED_SKILLS: BundledSkill[] = [{ folder: "monthly-sales-review", files: { "SKILL.md": monthlySalesReviewMd } }];

const SKILL_FILE_MIME_TYPE = "text/markdown";

// Each file's URI -> its text, for resources/read.
const SHARED_FILES = new Map<string, string>(
  SHARED_SKILLS.flatMap((s) => Object.entries(s.files).map(([path, text]) => [`${SKILLS_BASE_URI}${s.folder}/${path}`, text] as [string, string])),
);

// The shared skills' entries (frontmatter, and every file's sha256 digest and
// size), built by the SDK's skillEntry. They depend only on the bundled bytes,
// never on the request, so one copy per Worker isolate is safe to keep.
let sharedEntries: Promise<Skill[]> | undefined;
function sharedSkillEntries(): Promise<Skill[]> {
  sharedEntries ??= Promise.all(SHARED_SKILLS.map((s) => skillEntry(s.folder, s.files, { baseUri: SKILLS_BASE_URI }))).catch(
    (err: unknown) => {
      sharedEntries = undefined; // don't keep a failure: try again on the next request
      throw err;
    },
  );
  return sharedEntries;
}

// The company-playbook skill's one file. The URI is the same for every
// company and holds no company ID: what it serves depends only on the caller.
export const PLAYBOOK_SKILL_URI = `${SKILLS_BASE_URI}${PLAYBOOK_SKILL_NAME}/SKILL.md`;

/** One company's own skill, built for this request: its entry and its files' text by URI. */
type CompanySkill = { entry: Skill; files: Map<string, string> };

// The caller's company's own skills: for now its playbook, rendered from its
// playbook and settings in Neon (through the KV cache), using only `tenant`
// (the company from the verified token), never anything from input.
async function companySkills(tenant: Tenant): Promise<CompanySkill[]> {
  const [playbook, settings] = await Promise.all([getCompanyPlaybook(tenant), getCompanySettings(tenant)]);
  const text = renderPlaybookSkill(playbook, settings);
  const entry = await skillEntry(PLAYBOOK_SKILL_NAME, { "SKILL.md": text }, { baseUri: SKILLS_BASE_URI });
  return [{ entry, files: new Map([[PLAYBOOK_SKILL_URI, text]]) }];
}

/**
 * The skills this request's caller may see: the shared ones plus their own
 * company's. createServer builds one per request, so nothing here outlives the
 * request except the shared entries above, which hold no request data.
 */
export function createSkillSource(tenant: Tenant): SkillSource {
  // Built at most once per request, and only when a method needs it: the
  // shared skills alone need no database.
  let own: Promise<CompanySkill[]> | undefined;
  const ownSkills = () => (own ??= companySkills(tenant));

  // For listings: if the company's skills can't be built right now (say Neon
  // is waking up), list the shared skills alone rather than fail the whole
  // list. skills/get and resources/read of a company skill still report the error.
  const listable = async (): Promise<Skill[]> => {
    const shared = await sharedSkillEntries();
    try {
      return [...shared, ...(await ownSkills()).map((s) => s.entry)];
    } catch (err) {
      console.error(JSON.stringify({ skills: "company skills unavailable", requestId: tenant.requestId, ...safeLogFields(err) }));
      own = undefined;
      return shared;
    }
  };
  const isOwnSkillUri = (uri: string) => uri === PLAYBOOK_SKILL_URI;

  return {
    // One page holds them all: a handful of skills, so no cursor.
    async list() {
      return { skills: await listable() };
    },

    // undefined: the SDK answers -32602 "No skill is served at <uri>".
    async get(uri) {
      if (isOwnSkillUri(uri)) return (await ownSkills()).find((s) => s.entry.uri === uri)?.entry;
      return (await sharedSkillEntries()).find((s) => s.uri === uri);
    },

    // Only a file of a skill this caller can see. undefined: resource not found.
    async read(uri) {
      const text = isOwnSkillUri(uri) ? (await ownSkills()).find((s) => s.files.has(uri))?.files.get(uri) : SHARED_FILES.get(uri);
      return text === undefined ? undefined : { text, mimeType: SKILL_FILE_MIME_TYPE };
    },

    // Each SKILL.md also appears in resources/list, so a client without the
    // skills extension (or the MCP Inspector) can still find and read it.
    async listResources(): Promise<Resource[]> {
      return (await listable()).map((s) => {
        const manifest = s.resources === "dynamic" ? undefined : s.resources.find((r) => r.uri === s.uri);
        return {
          uri: s.uri,
          name: s.frontmatter.name,
          title: `Skill: ${s.frontmatter.name}`,
          description: s.frontmatter.description,
          mimeType: SKILL_FILE_MIME_TYPE,
          ...(manifest ? { size: manifest.size } : {}),
        };
      });
    },
  };
}
