<div align="center">

<img src="assets/tailbone.png" alt="tailbone" width="160">

# tailbone

Deobfuscate, unpack and rename minified JavaScript — locally, with one command.

**English** · [Русский](README.ru.md)

</div>

```
decode → webcrack → wakaru → humanify (--ai)
```

| Stage | What it does |
|---|---|
| decode | decodes obfuscator.io string arrays: runs only the array, the decoder and the rotation IIFE in a `vm` sandbox, then inlines the strings through the AST. Works on code that already contains JSX |
| webcrack | the rest of deobfuscation and cleanup (npm `webcrack`) |
| wakaru | modern syntax recovery; `--unpack` splits a bundle into modules (npm `wakaru`) |
| humanify | renames variables with a local LLM (`bin/humanify`, built from a modified humanify v3) |

## Install

Requires Node.js 20+.

**From a release** (no Rust needed): download the archive for your OS from
[Releases](https://github.com/digital-bombyx/tailbone/releases), unpack it and run
`npm install`. `bin/humanify` is already built.

**From source:** for `--ai` you also need Rust (cargo) to build humanify.

```
git clone https://github.com/digital-bombyx/tailbone
cd tailbone
npm install
npm run build        # only for --ai: builds vendor/humanify into bin/
```

## Usage

```
node src/cli.js <input.js> [options]
tailbone.cmd <input.js> [options]
```

### Global command

To run `tailbone` from any folder, pick one:

**npm link** (recommended): npm creates a global command from the `bin` field of `package.json`.

```
cd tailbone
npm link
```

Remove it with `npm unlink -g tailbone`.

**Add the folder to PATH** (Windows): puts `tailbone.cmd` on PATH.

```powershell
[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';C:\path\to\tailbone', 'User')
```

Restart the terminal afterwards and check `tailbone --help`.

### Options

- `-o <path>` — output (default `<name>.tb.js`; with `--unpack`, folder `<name>.tb/`)
- `-u, --unpack` — split the bundle into modules
- `--ai` — rename variables with the model; `--dry-run` only prints the humanify command
- `--level minimal|standard|aggressive` — wakaru rewrite level
- `--keep` — keep intermediate files of each stage
- `--no-decode`, `--no-webcrack`, `--no-wakaru` — skip a stage

## Model (`--ai`)

Copy `tailbone.config.example.json` to `tailbone.config.json` and set your model
(`tailbone.config.json` is git-ignored). humanify talks to an OpenAI-compatible server at `llm.url`.

- If a server is already running (llama.cpp `llama-server`, Jan Local API Server, etc.), just set `url` and `model`.
- If you set `llm.server` (path to `llama-server`), tailbone starts it with `llm.modelPath` and stops it when done.

The model must be able to turn reasoning off through its chat template (`enable_thinking`).
Tested with `DeepSeek-V4-Pro-Qwen3.5-4B` (Q4_K_M). Some Qwen3.5 builds hard-code reasoning in
the template and get much slower.

Reasoning is disabled by default (`llm.think: false`): tailbone adds
`chat_template_kwargs: {"enable_thinking": false}` to every request, otherwise a "thinking"
model like Qwen3 writes hundreds of tokens for a single name. Any other request fields go to
`llm.extraBody`, e.g. `{"temperature": 0.2}`.

humanify makes one model request per variable, so for large bundles run `--ai` on
individual modules after `-u`.

## humanify

A modified copy of humanify v3.1.1 lives in `vendor/humanify`
(details in `vendor/humanify/TAILBONE_CHANGES.md`):

- `src/rename/walker.rs` — the parser accepts JSX, and a binding used as a JSX tag
  (`<Foo />`) is always renamed with a capital letter;
- `src/llm/http.rs` — fields from the `HUMANIFY_EXTRA_BODY` environment variable (a JSON
  object) are merged into every request;
- `src/llm/renamer.rs` — for generated names (`_0x4b9e46`, `a0_0x2d50db`, `e`, `t1`) the prompt no longer
  says "return it unchanged if meaningful", since small models just echo `_0x…` back. If the
  model still returns the same name, the request is retried once.

Build: `npm run build` (cargo, 4 jobs) — the binary goes to `bin/`.

## Credits and licenses

tailbone is MIT-licensed (see `LICENSE`). It stands on the shoulders of:

- [webcrack](https://github.com/j4k0xb/webcrack) — MIT, npm dependency;
- [wakaru](https://github.com/pionxzh/wakaru) — Apache-2.0, npm dependency;
- [humanify](https://github.com/jehna/humanify) — MIT, modified copy in `vendor/humanify`
  (license in `vendor/humanify/LICENSE`, changes in `vendor/humanify/TAILBONE_CHANGES.md`).
