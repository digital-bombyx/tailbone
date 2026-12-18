# Changes made for tailbone

This is a modified copy of [humanify](https://github.com/jehna/humanify) v3.1.1
(MIT, Copyright (c) 2023 Jesse Luoto, see `LICENSE`). Changes:

- `src/rename/walker.rs`
  - parse sources as JSX (`SourceType::jsx()`), so React bundles do not fail with
    `Unexpected JSX expression`;
  - a binding used as a JSX tag (`<Foo />`) is always renamed with a capital first
    letter, otherwise `<foo />` becomes an intrinsic HTML element and breaks the code.
- `src/llm/http.rs` — fields of the JSON object in the `HUMANIFY_EXTRA_BODY`
  environment variable are merged into every request body (e.g.
  `{"chat_template_kwargs":{"enable_thinking":false}}`).
- `src/llm/renamer.rs` — for generated names (`_0x4b9e46`, `a0_0x2d50db`, `e`, `t1`) the prompt no
  longer says "return it unchanged if meaningful", and the request is retried once
  if the model echoes the same name back.
