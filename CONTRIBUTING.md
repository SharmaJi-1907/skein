# How to help

Thank you for looking. A clear report is as useful as code.

## Report a problem

[Open an issue](https://github.com/SharmaJi-1907/skein/issues/new/choose). The most useful reports are *"Skein says A uses B, and it does not"* or *"it misses that A uses B"*, with a few lines of code that show it. Please leave out private code.

## Change the code

You need Node.js 22.5 or newer.

```bash
npm install && npm run build
npm test                                   # the engine
npm run typecheck
cd extension && npm install && npm run test:unit
npm run package                            # makes extension/skein-vscode.vsix
```

Then `node scripts/skein.mjs view path/to/project` shows your version of the map.

Before a pull request:

- Read [docs/AGENTS.md](docs/AGENTS.md), the rules for people and for AI agents, and [docs/decisions.md](docs/decisions.md), what is settled and why.
- Add a test that fails without your change.
- An expected graph in `tests/fixtures` changes only when the new result is right, never to make a test pass.
- Keep commits small, with a message such as `fix(ros): read remapped topic names`.

These are never accepted: AI or network calls inside Skein, a guessed link shown as certain, and anything that writes in the project being read.

## Add a language

Most languages need one file and its tests: [docs/adding-a-language.md](docs/adding-a-language.md).

Be kind and assume good intent.
