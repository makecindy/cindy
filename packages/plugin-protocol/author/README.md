# Cindy plugin manifest for authors

Use the v3.1.0 [TypeScript declaration](v3.1.0/ghost.d.ts) and
[JSON Schema](v3.1.0/ghost.schema.json) together when writing a v3 `ghost.json`.
This revision includes optional `fileOpener.view` for routing clicked local chat
file links directly to a named right-sidebar MCP App view. Projects pinned to
v3.0.0 can keep using its [declaration](v3.0.0/ghost.d.ts) and
[schema](v3.0.0/ghost.schema.json).
You can copy the standalone declaration to your project and import
`GhostManifest` with `import type`. In an editor that supports JSON Schema,
set `"$schema"` to the schema's published URL shown in the
[example manifest](../../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/ghost.json).

The schema checks the structure of a new v3 manifest. Forge packaging and
installation also check the files in the package, cross-field references,
byte sizes, and the host's version and approval requirements.

The artifact revision in the URL is separate from the manifest's
`schemaVersion: 3`. Keep published revisions fixed. From this workspace,
`pnpm --filter @cindy/plugin-protocol build` checks the latest artifact against
the contract. When changing the author contract, select the next revision and
run `pnpm --filter @cindy/plugin-protocol build:author-manifest`. Update the Forge
manual and author example to use the new paths.
