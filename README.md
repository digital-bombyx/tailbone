<div align="center">

<img src="assets/tailbone.png" alt="tailbone" width="160">

# tailbone

Deobfuscate, unpack and rename minified JavaScript — locally, with one command.

**English** · [Русский](README.ru.md)

</div>

```
webcrack → decode → eval → antidebug → flow → unflatten → (--vm)   repeated until nothing changes
   → wakaru → humanify (--ai)
```

| Stage | What it does |
|---|---|
| decode | decodes obfuscator.io string arrays at any nesting level: runs only the array, the decoder and the rotation IIFE in an isolated V8 (`isolated-vm`), then inlines the strings through the AST |
| eval | unfolds `eval`, `Function`, `setTimeout("...")`, the Dean Edwards packer and JSFuck when the source string can be computed statically |
| antidebug | removes `debugger` traps and the timers left empty by that |
| flow | inlines control flow proxy objects (`{AwqSa: function (a, b) { return a === b; }}`) and drops dead branches |
| unflatten | restores `if`/`while` from control flow flattening (`"2\|0\|1".split` order strings and state machines) |
| `--vm` | experimental: recovers the program from the bytecode of a custom interpreter |
| webcrack | the rest of deobfuscation and cleanup (npm `webcrack`) |
| wakaru | modern syntax recovery; `--unpack` splits a bundle into modules (npm `wakaru`) |
| humanify | renames variables with a local LLM (`bin/humanify`, built from a modified humanify v3) |

## Install

Requires Node.js 22 or 24 (needed by webcrack and isolated-vm).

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
- `--vm` — devirtualize, listing goes to `<name>.vm.txt`
- `--trace` — run the sample in isolation and log what it does into `<name>.trace/`;
  `--trace-env browser|node`, `--trace-url <url>`, `--trace-time <seconds>`,
  `--trace-har <file>` — answer the sample's requests from a DevTools recording
- `--trace --vm` — if the bytecode or its key exists only at run time, take it from the trace
- `--no-decode`, `--no-eval`, `--no-antidebug`, `--no-unflatten`, `--no-webcrack`, `--no-wakaru` — skip a stage

## Tracing (`--trace`)

Executes the sample in an isolated V8 with a fake browser or Node environment. There is no real
network, file system or `process` inside; tailbone only records what the code tried to do.
The `<name>.trace/` folder gets:

- `report.txt` — URLs, network calls, cookies and storage, DOM, decoded strings, errors;
- `code-NNN.js` — every piece of code created at run time (`eval`, `Function`, string timers);
- `report.json` — the full event log;
- `code-NNN.vm.js` — with `--vm`: run-time code that turned out to be an interpreter, devirtualized.

If the code depends on server responses, record them in the browser: DevTools → Network → export HAR
**with content**, then `--trace --trace-har session.har`. `fetch`, `XMLHttpRequest`, `WebSocket` and
`<script src>` get the recorded answers; nothing is sent to the network. `http`/`https` modules of Node
are not covered. A HAR file holds cookies and tokens, and parts of the responses can end up in
`report.json`, so do not share either of them blindly.

Only the executed path is visible, and a sample can detect that the environment is fake.
Isolation relies on `isolated-vm`; for live malware use a separate virtual machine as well.

## Devirtualization (`--vm`)

tailbone executes the interpreter symbolically over its known bytecode: opcodes, the program
counter and the stack are computed away, and what remains is the original program with `if` and `while`.

Works for interpreters with a main loop (`switch`, `if` chain or a handler table; stack or registers;
bytecode as an array or an encoded string), written as a function, a class or a constructor with
prototype methods. Functions, closures and recursion created by the bytecode become ordinary
functions, and exceptions handled by the interpreter become `try/catch`.

With `--trace --vm`, bytecode and keys that cannot be computed statically are taken from a run of the
sample. The output file says so in its first line: the result is correct for that run only. A value that
differs between calls is never substituted.

Not supported: self-modifying bytecode, generators and `async` inside the interpreter, closures that
need the interpreter's own changing state. In those cases the code is left as is and the reason is
printed. An exception thrown by plain arithmetic on objects or BigInt inside `try` may be missed.

Tested on random programs for seven home-made VMs, not on commercial protectors: expect failures there.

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

## Tests

```
npm test
```

Includes fuzzing: random state machines and random bytecode programs must print the same output before and after processing.

## Credits and licenses

tailbone is MIT-licensed (see `LICENSE`). It stands on the shoulders of:

- [webcrack](https://github.com/j4k0xb/webcrack) — MIT, npm dependency;
- [wakaru](https://github.com/pionxzh/wakaru) — Apache-2.0, npm dependency;
- [humanify](https://github.com/jehna/humanify) — MIT, modified copy in `vendor/humanify`
  (license in `vendor/humanify/LICENSE`, changes in `vendor/humanify/TAILBONE_CHANGES.md`).
