// hls.js publishes a `.d.ts` for its main entry point only; the "light" build
// is reached by a subpath its `exports` field allows but its own types do
// not cover, and — because that subpath resolves to a real, untyped `.mjs`
// file on disk — TypeScript refuses to let listen-controller.ts itself declare it as an
// ambient module (that counts as "augmenting" an untyped module, which is an
// error). An ambient declaration file, with no imports or exports of its
// own, is the one place that works. Declaring it here (as `any`) is what
// lets listen-controller.ts's dynamic import of this subpath type-check at all; the
// cast right after that import is what recovers a real, checked type from
// that `any`.
declare module "hls.js/dist/hls.light.mjs";
