// Vite's "?raw" import: the file's contents as a string (test/retrieval/policy-files.ts).
declare module "*.md?raw" {
  const text: string;
  export default text;
}
