# Cindy Monorepo

Desktop (`apps/desktop`), Mobile (`apps/mobile`), Node Host (`apps/host`), and shared `packages/*`.

## Commands
- Engineering guards (security, architecture, SVG animations, cross-platform inode): `pnpm check:engineering-guards`
- Test hygiene gate: `pnpm check:test-hygiene`
- Migration validation: `pnpm --filter desktop db:validate`
- i18n & design gates: `pnpm check:i18n`, `pnpm check:i18n-glossary`, `pnpm check:design-colors`
- Tests & types: `pnpm test:unit:related`, `pnpm --filter <pkg> typecheck`

## Ground Rules
- Read existing code and tests before editing; do not overwrite dirty user changes.
- Never commit credentials, tokens, or secrets; never skip or weaken tests to pass.
- Sign commits with DCO (`git commit -s`); do not push/merge/delete without explicit authorization.
