// Lets node import modules that import migrations (wrangler bundles .sql as text):
// each .sql file loads as its text. Used with node --import ./test/sql-stub.mjs.
// It also stands in for "cloudflare:workers" (DurableObject), so tests can load src/index.js.
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
      import { readFileSync } from "node:fs";
      // The Workers runtime's own module, for tests that load src/index.js (SyncRunner): a stand-in
      // DurableObject base class that keeps ctx and env, as the runtime's does.
      const CF = "data:text/javascript," + encodeURIComponent("export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }");
      export async function resolve(specifier, context, next) {
        if (specifier === "cloudflare:workers") return { url: CF, shortCircuit: true };
        return next(specifier, context);
      }
      export async function load(url, context, next) {
        if (url.endsWith(".sql")) {
          return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(readFileSync(new URL(url), "utf8")) + ";" };
        }
        return next(url, context);
      }`)
);
