// Ambient declarations for Vite's `?raw` asset imports used by the scripting
// auto-landing (scripting.ts inlines the vendored @libs sources from
// ./scripting-libs/ into the bundle, so no runtime resource paths are needed).
declare module '*?raw' {
  const src: string
  export default src
}
