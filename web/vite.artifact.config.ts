import { copyFileSync } from "fs"
import path from "path"
import { defineConfig, type Plugin } from "vite"

// Our own bundle for artifacts (log serves it at /artifact-runtime/, artifacts.mjs): the libraries an artifact may
// import, as ES modules that one import map in each artifact's frame points bare imports at. Built from web/'s own
// node_modules, so it works offline and needs no CDN. One build with every entry, so React is a single shared chunk.
// Into dist-runtime, not dist: log reloads every open view when dist changes, and this bundle changes nothing there.
const ENTRIES = {
  react: "react.ts",
  "react-jsx-runtime": "jsx-runtime.ts",
  "react-dom": "react-dom.ts",
  "react-dom-client": "react-dom-client.ts",
  "lucide-react": "lucide-react.ts",
  xyflow: "xyflow.ts",
  elkjs: "elkjs.ts",
  ui: "ui.ts",
}

// React Flow's stylesheet, beside the bundle (into the resolved outDir, so a trial build with --outDir stays there).
const xyflowCss = (): Plugin => {
  let outDir = ""
  return {
    name: "xyflow-css",
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir)
    },
    closeBundle() {
      copyFileSync(path.resolve(__dirname, "node_modules/@xyflow/react/dist/style.css"), path.join(outDir, "xyflow.css"))
    },
  }
}

export default defineConfig({
  plugins: [xyflowCss()],
  publicDir: false,
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist-runtime",
    emptyOutDir: true,
    minify: "esbuild",
    target: "es2022",
    lib: {
      entry: Object.fromEntries(Object.entries(ENTRIES).map(([k, f]) => [k, path.resolve(__dirname, "artifact-runtime", f)])),
      formats: ["es"],
    },
    rollupOptions: {
      output: { entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js" },
    },
  },
})
