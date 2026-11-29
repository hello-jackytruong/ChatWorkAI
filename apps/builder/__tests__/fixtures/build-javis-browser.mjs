// Bundle the production chat components with a loopback transport for the Python browser test.
import { readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const builder = fileURLToPath(new URL("../../", import.meta.url))
const require = createRequire(path.join(builder, "package.json"))
const { build } = createRequire(require.resolve("vitest"))("esbuild")
const output = process.argv[2]
const clientImport = /^@\/lib\/orpc\/orpc$/
const anyPath = /.*/

await build({
  absWorkingDir: builder,
  bundle: true,
  minify: true,
  jsx: "automatic",
  outfile: path.join(output, "app.js"),
  define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: builder,
    loader: "jsx",
    contents: `
      import { createRoot } from "react-dom/client"
      import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
      import { NextIntlClientProvider } from "next-intl"
      import messages from "./messages/en.json"
      import { WorkspaceAssistant } from "./src/features/agentos/workspace-assistant"
      const query = new URLSearchParams(location.search)
      createRoot(document.getElementById("app")).render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <QueryClientProvider client={new QueryClient()}>
            <WorkspaceAssistant workspaceId="11" initialThreadId={query.get("thread") ?? undefined}
              initialSourceTurnId={query.get("turn") ?? undefined} />
          </QueryClientProvider>
        </NextIntlClientProvider>
      )
    `,
  },
  plugins: [
    {
      name: "loopback-workspace-api",
      setup(plugin) {
        plugin.onResolve({ filter: clientImport }, () => ({
          path: "client",
          namespace: "loopback",
        }))
        plugin.onLoad({ filter: anyPath, namespace: "loopback" }, () => ({
          contents: `
          async function request(input) {
            const response = await fetch("/workspace", {
              method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" }
            })
            if (!response.ok) throw Error("Workspace HTTP " + response.status)
            return response.json()
          }
          export const client = { agentosAPI: { workspace: request, approveWorkspaceWrite: (input) => request({ ...input, action: "approve-send" }) } }
        `,
        }))
      },
    },
  ],
})
const source = path.join(builder, "src/app/globals.css")
const css = await require("postcss")([
  require("@tailwindcss/postcss")({ base: builder }),
]).process(await readFile(source, "utf8"), { from: source })
await writeFile(path.join(output, "app.css"), css.css)
