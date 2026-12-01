/**
 * PATH RULE (hard requirement): every filesystem path SocketProof resolves is
 * anchored to this module's URL via import.meta.url — NEVER process.cwd() — so
 * the CLI and the server behave identically no matter where they are invoked
 * from. Relative user arguments resolve against the package root.
 */
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

export const HERE = fileURLToPath(new URL(".", import.meta.url)); // .../socketproof/src/engine/
export const PACKAGE_ROOT = resolve(HERE, "..", ".."); // .../socketproof/

export const DATA_DIR = join(PACKAGE_ROOT, "data");
export const TRACES_DIR = join(DATA_DIR, "traces");
export const GOLDEN_PATH = join(DATA_DIR, "golden.json"); // v0.2.0: the one new persisted artifact (golden baseline)
export const SCENARIOS_DIR = join(PACKAGE_ROOT, "fixtures", "chat-server", "scenarios");
export const UI_DIR = join(PACKAGE_ROOT, "src", "ui");
export const DOCS_MD = join(PACKAGE_ROOT, "docs", "DOCS.md");

/** Resolve a user-supplied path against the package root (absolute passes through). */
export function resolveUserPath(input: string): string {
  return resolve(PACKAGE_ROOT, input);
}
