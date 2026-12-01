/**
 * SocketProof engine — public surface (pure modules, no side effects here).
 */
export * from "./types";
export * from "./prng";
export * from "./paths";
export * from "./ws";
export * from "./trace";
export * from "./schema";
export * from "./contract";
export * from "./catalog";
export * from "./golden";
export * from "./goldenbase";
export * from "./replay";
export * from "./recorder";
export * from "./check";
export * from "./chaos";
export * from "./scenarios";
export * from "./diff";
export * from "./reporter";
export { ensureFixture, closeFixture } from "./fixture-manager";
