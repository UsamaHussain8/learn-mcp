// Vite's ?raw suffix imports a file's contents as a string. Used for the skill
// files (source.ts) and, in the tests, the policy files (test/retrieval/policy-files.ts).
declare module "*.md?raw" {
  const text: string;
  export default text;
}
