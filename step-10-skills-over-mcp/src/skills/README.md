# Skills

The skills this server serves over the Skills over MCP extension
(`io.modelcontextprotocol/skills`), one folder per skill, next to the tools
they use in `src/tools/`. `source.ts` decides which skills each caller sees.

- **One folder per skill.** The folder name is the skill's `name` in the
  `SKILL.md` frontmatter (Agent Skills format), and it becomes the URI
  `skill://stockroom/<name>/SKILL.md`.
- **Versioned with the server.** A skill lives in git beside the code it
  describes, so a change to a tool and to the skill that uses it ship
  together. Bump `metadata.version` in the frontmatter on any meaningful change.
- **Any byte changes the digest.** `skills/list` publishes a sha256 digest of
  every file. When a file changes, even a comma, the digest changes, and
  clients ask the user to approve the skill again before loading it.
- **Bundled, not read at run time.** `source.ts` imports each file with `?raw`,
  so a new file must also be added there.
- **Checked.** `npm run check:skills` checks the frontmatter, that the name
  matches the folder, and that every tool a skill names is registered.
