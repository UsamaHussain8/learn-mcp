// Vite's ?raw suffix imports a file's contents as a string. Used for the built
// widgets in dist-widgets/ (see resources.ts).
declare module "*.html?raw" {
  const html: string;
  export default html;
}
