# Byte-Range Dotted CSV Flattener

[![make.fun competition](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/MakeFunWithSuuto/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-202612181325/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/MakeFunWithSuuto/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce-202612181325/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

An entry for make.fun's [Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).
It reads `/input/<id>.in` (a JSON array of objects) and writes `/output/<id>.out`: one CSV table whose
columns are the dotted paths of every leaf, sorted as JavaScript's `sort()` sorts them.

## How it works

- `main.ts` is one `require` line. All the code is in `flatten.cjs`, so Node strips types from a
  one-line file and loads plain CommonJS, with no ES module loader.
- No `JSON.parse`. The input is read once as a buffer and once as latin1 text (one character per
  byte). Keys, strings and numbers are found with native `indexOf` and `slice` on that text, and a
  compact array is matched whole by one sticky regular expression.
- Keys go through a trie of paths. Each node maps a key as written, escapes included, to its child,
  so a repeated key costs one `Map` lookup. Column names are joined once per new path.
- A cell is kept as a byte range of the input, not as a string. The table is built after the input
  in the same buffer, so cells move with `copyWithin` and runs of empty cells with `fill`.
- TurboFan is switched off: one short run never paid back its compile time, so the code runs as
  Sparkplug baseline code, where each builtin call costs about 80 ns. The design counts calls.
- Quotes inside a quoted field are doubled with `split('"').join('""')`, about twice as fast as
  `replaceAll` in baseline code (an array-heavy file went from 26 ms to 21 ms).
- Plain cells of dense rows (numbers, strings with no escape) are copied inline, not through a
  call per cell.

## Run

```sh
MAKEFUN_INPUT_DIR=examples/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

Node.js 22.18 or later runs `main.ts` as it is.
