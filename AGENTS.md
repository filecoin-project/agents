# Filecoin for Agents repository instructions

<!-- intent-skills:start -->
## Skill Loading

Use the repository’s installed Intent. If it is unavailable, report the missing dependency instead of downloading a replacement.
Before editing files for a substantial task:

- Run `bun x --no-install intent list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bun x --no-install intent load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.
<!-- intent-skills:end -->

- Before changing server code in `apps/filecoin-api`, `apps/filecoin-app`, or `apps/filecoin-page`, a `cloudflare.config.ts` file, or Cloudflare resources, load `workers-best-practices` and consult the [Cloudflare CLI docs](https://developers.cloudflare.com/cf/index.md).
- For Cloudflare commands, load `cf-cli` and run `bun run cf` in the relevant app. The skill still describes the beta. For flags and exit codes, follow the installed CLI's `--help` and the [current agent guide](https://developers.cloudflare.com/cf/agents/index.md#run-commands-safely).

## Changes and validation

- Before you write a commit message or a pull request title, read [Write commit messages and pull request titles](.github/CONTRIBUTING.md#write-commit-messages-and-pull-request-titles) and follow it. It sets the format, the one-component-per-commit rule, the type that releases a change, and the merge method.
- Add a short JSDoc description for every new type, class, function, or method, with links to relevant references.
- After changes, run `bun run verify` to check types, run Biome, and run tests through Turborepo. Use `bun run check:fix` to apply Biome fixes. Each package's and app's README covers its own development commands. Run `bun run build` when changing package exports or compilation settings.

## Documentation

- Keep [docs/filecoin/README.md](docs/filecoin/README.md) and [docs/filecoin/architecture.md](docs/filecoin/architecture.md) current in the same change as the code, including the open questions a change answers and the follow-ups it completes.
- When code and these docs disagree, list each inconsistency for the user and let them decide which side is right before you edit either.
- Before you write or edit docs, READMEs, commit messages, or pull request descriptions, read [`.agents/skills/technical-writing/SKILL.md`](.agents/skills/technical-writing/SKILL.md) and [`.agents/skills/unslop/SKILL.md`](.agents/skills/unslop/SKILL.md), and apply both. Read the files directly, because both skills set `disable-model-invocation: true`, so Claude Code can't load them as skills.
