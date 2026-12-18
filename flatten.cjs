'use strict';
// Nested JSON array -> dotted CSV. The input is also read as latin1 text, one character per byte,
// so every search and slice is a native string operation on its raw UTF-8 bytes. Most cells are
// kept as byte ranges of the input and copied into the table with copyWithin.
const fs = require('node:fs');

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const file = fs.readdirSync(inDir).find((f) => f.endsWith('.in'));

// The input goes into a buffer with room after it for the table, which most tables fit.
const fd = fs.openSync(inDir + '/' + file, 'r');
const end = fs.fstatSync(fd).size;
let input = Buffer.allocUnsafe(3 * end + 65536);
for (let got = 0; got < end; ) {
  const n = fs.readSync(fd, input, got, end - got, got);
  if (n <= 0) break;
  got += n;
}
fs.closeSync(fd);
const text = input.latin1Slice(0, end);

// One run is too short for TurboFan to pay back: compiling the loops below took more CPU on its
// background threads than the optimized code saved, so baseline (Sparkplug) code only. The v8
// binding sets the flag for a tenth of the CPU that loading the v8 module takes; noDeprecation
// keeps its deprecation warning off stderr.
process.noDeprecation = true;
process.binding('v8').setFlagsFromString('--no-opt');

// A key's node in the trie of paths; kids maps a key as written (escapes and all) to its node.
// byKey maps the decoded key, so differently escaped spellings of one key share a node.
function Node(name) {
  this.name = name; // the dotted column name as UTF-8 bytes
  this.kids = null;
  this.byKey = null;
  this.col = -1;
}
const root = new Node('');

function newSpelling(node, raw) {
  const key = raw.indexOf('\\') < 0 ? raw : unescape8(raw);
  let byKey = node.byKey;
  if (byKey === null) byKey = node.byKey = new Map();
  let child = byKey.get(key);
  if (child === undefined) {
    child = new Node(node === root ? key : node.name + '.' + key);
    byKey.set(key, child);
  }
  node.kids.set(raw, child);
  return child;
}

// Distinct paths can name one column ({"a.b":1} and {"a":{"b":1}}), so columns are keyed by name.
const colOf = new Map();
const names = [];
function columnOf(node) {
  let c = colOf.get(node.name);
  if (c === undefined) {
    c = names.length;
    names.push(node.name);
    colOf.set(node.name, c);
  }
  return (node.col = c);
}

// Every row's non-empty cells, rows back to back: its column, a kind and a byte range [a, b).
// RAW cells are the input's bytes; QUOTED ones the same in double quotes; ARRAY ones a compact
// array, quoted at the end; TEXT ones are written from extra[a], CSV text made while reading
// (b - a is its length). cellBytes bounds what the cells take in the table.
const RAW = 0;
const QUOTED = 1;
const ARRAY = 2;
const TEXT = 3;
const maxCells = (end >> 2) + 4;
const cellCol = new Int32Array(maxCells);
const cellKind = new Uint8Array(maxCells);
const cellA = new Int32Array(maxCells);
const cellB = new Int32Array(maxCells);
let nCells = 0;
let cellBytes = 0;
const extra = [];
const rowEnd = [];

function cell(col, kind, a, b) {
  cellCol[nCells] = col;
  cellKind[nCells] = kind;
  cellA[nCells] = a;
  cellB[nCells++] = b;
  cellBytes += b - a + 2;
}

function textCell(col, s) {
  const i = extra.length;
  extra.push(s);
  cell(col, TEXT, i, i + s.length);
}

const NON_ASCII = /[^\x00-\x7f]/;
const NEEDS_QUOTES = /[",\n\r]/;

// A JSON string body holding escapes -> its UTF-8 bytes as latin1 text.
function unescape8(raw) {
  if (NON_ASCII.test(raw)) raw = Buffer.from(raw, 'latin1').toString('utf8');
  const s = JSON.parse('"' + raw + '"');
  return NON_ASCII.test(s) ? Buffer.from(s, 'utf8').toString('latin1') : s;
}

function quoted(s) {
  return '"' + s.replaceAll('"', '""') + '"';
}

function arrayCsv(s) {
  return s.indexOf('"') >= 0 ? quoted(s) : s.indexOf(',') >= 0 ? '"' + s + '"' : s;
}

// Position of the quote closing the string whose body starts at p, past any escaped quotes.
function stringEnd(p) {
  for (;;) {
    const q = text.indexOf('"', p);
    let k = q - 1;
    while (input[k] === 92) k--;
    if (((q - 1 - k) & 1) === 0) return q;
    p = q + 1;
  }
}

// A compact array (no whitespace between tokens) nested at most four deep matches in one go;
// anything else is copied by arrayText.
const STR = '"(?:[^"\\\\]|\\\\.)*"';
const TOKEN = '[^\\[\\]" \\t\\n\\r]';
let ARR = '\\[(?:' + TOKEN + '|' + STR + ')*\\]';
for (let i = 0; i < 3; i++) ARR = '\\[(?:' + TOKEN + '|' + STR + '|' + ARR + ')*\\]';
const COMPACT_ARRAY = new RegExp(ARR, 'y');

// The array starting at p as JSON.stringify writes it: whitespace between tokens dropped.
let arrayEnd = 0;
function arrayText(p) {
  let out = '';
  let from = p;
  let depth = 0;
  for (;;) {
    const c = input[p];
    if (c === 34) p = stringEnd(p + 1) + 1;
    else if (c === 91) {
      depth++;
      p++;
    } else if (c === 93) {
      p++;
      if (--depth === 0) break;
    } else if (c <= 32) {
      // Outside strings, only JSON whitespace is at or below a space.
      out += text.slice(from, p);
      while (input[++p] <= 32);
      from = p;
    } else p++;
  }
  arrayEnd = p;
  return out + text.slice(from, p);
}

function scan() {
  const stack = [];
  let nb = text.indexOf('\\'); // the next backslash at or after the read position
  if (nb < 0) nb = end;
  let p = text.indexOf('[') + 1;
  let c;
  for (;;) {
    while ((c = input[p]) <= 32) p++;
    if (c === 93) break;
    if (c === 44) {
      p++;
      continue;
    }
    // c is '{': a row.
    p++;
    let node = root;
    let sp = 0;
    for (;;) {
      while ((c = input[p]) <= 32) p++;
      if (c === 34) {
        // A key, looked up as written; a new spelling is decoded to find its node.
        let q = text.indexOf('"', p + 1);
        if (nb < q) q = stringEnd(p + 1);
        const raw = text.slice(p + 1, q);
        p = q + 1;
        if (nb < p) {
          nb = text.indexOf('\\', p);
          if (nb < 0) nb = end;
        }
        let kids = node.kids;
        if (kids === null) kids = node.kids = new Map();
        let child = kids.get(raw);
        if (child === undefined) child = newSpelling(node, raw);
        while (input[p] !== 58) p++;
        p++;
        while ((c = input[p]) <= 32) p++;
        if (c === 123) {
          p++;
          stack[sp++] = node;
          node = child;
          continue;
        }
        const col = child.col >= 0 ? child.col : columnOf(child);
        if (c === 34) {
          let q = text.indexOf('"', p + 1);
          if (nb < q) {
            q = stringEnd(p + 1);
            const s = unescape8(text.slice(p + 1, q));
            textCell(col, NEEDS_QUOTES.test(s) ? quoted(s) : s);
          } else if (q > p + 1) {
            const comma = text.indexOf(',', p + 1);
            cell(col, comma >= 0 && comma < q ? QUOTED : RAW, p + 1, q);
          }
          p = q + 1;
          if (nb < p) {
            nb = text.indexOf('\\', p);
            if (nb < 0) nb = end;
          }
        } else if (c === 91) {
          COMPACT_ARRAY.lastIndex = p;
          if (COMPACT_ARRAY.test(text)) {
            cell(col, ARRAY, p, COMPACT_ARRAY.lastIndex);
            cellBytes += COMPACT_ARRAY.lastIndex - p; // each '"' may be doubled
            p = COMPACT_ARRAY.lastIndex;
          } else {
            textCell(col, arrayCsv(arrayText(p)));
            p = arrayEnd;
          }
          if (nb < p) {
            nb = text.indexOf('\\', p);
            if (nb < 0) nb = end;
          }
        } else if (c === 110) {
          p += 4;
        } else {
          const s = p;
          while ((c = input[p]) !== 44 && c !== 125 && c > 32) p++;
          cell(col, RAW, s, p);
        }
      }
      // After a value or at '}': a ',' leads to the next key, each '}' closes an object.
      let done = false;
      for (;;) {
        while ((c = input[p]) <= 32) p++;
        p++;
        if (c === 44) break;
        if (sp === 0) {
          done = true;
          break;
        }
        node = stack[--sp];
      }
      if (done) break;
    }
    rowEnd.push(nCells);
  }
}

scan();

// Header order is JavaScript's default sort of the names as text, so sort their decoded forms.
const ncols = names.length;
const order = new Array(ncols);
for (let i = 0; i < ncols; i++) {
  const n = names[i];
  order[i] = NON_ASCII.test(n) ? Buffer.from(n, 'latin1').toString('utf8') : n;
}
const decodedName = order.slice();
order.sort();
const byDecoded = new Map();
for (let i = 0; i < ncols; i++) byDecoded.set(decodedName[i], i);
const rank = new Int32Array(ncols);
const header = new Array(ncols);
for (let i = 0; i < ncols; i++) {
  const col = byDecoded.get(order[i]);
  rank[col] = i;
  const n = names[col];
  header[i] = NEEDS_QUOTES.test(n) ? quoted(n) : n;
}

// The table is written after the input in one buffer, so input cells move with copyWithin.
// Room: a row is ncols - 1 commas and an LF besides its cells; a cell grows at most to twice its
// bytes and two quotes.
const headerText = header.join(',') + '\n';
const tableEnd = end + headerText.length + rowEnd.length * (ncols || 1) + cellBytes;
let mem = input;
if (tableEnd > mem.length) {
  mem = Buffer.allocUnsafe(tableEnd);
  mem.set(input.subarray(0, end), 0);
}
const u8 = new Uint8Array(mem.buffer, mem.byteOffset, tableEnd);
// Every byte of the table that no cell writes is a comma, so the whole room starts as commas and
// a run of empty cells is a skip.
u8.fill(44, end);

// Whether the input holds the character c in [a, b).
function holds(c, a, b) {
  const i = text.indexOf(c, a);
  return i >= 0 && i < b;
}

function emit() {
  const rk = new Int32Array(ncols + 1);
  const ix = new Int32Array(ncols + 1);
  let o = end + mem.latin1Write(headerText, end);
  let start = 0;
  for (let r = 0; r < rowEnd.length; r++) {
    const stop = rowEnd[r];
    // Insertion sort of this row's cells by rank (rows hold few cells).
    let k = 0;
    for (let i = start; i < stop; i++) {
      const rc = rank[cellCol[i]];
      let j = k++;
      while (j > 0 && rk[j - 1] > rc) {
        rk[j] = rk[j - 1];
        ix[j] = ix[j - 1];
        j--;
      }
      rk[j] = rc;
      ix[j] = i;
    }
    let prev = 0;
    for (let i = 0; i < k; i++) {
      o += rk[i] - prev;
      prev = rk[i];
      const c = ix[i];
      const a = cellA[c];
      const b = cellB[c];
      const kind = cellKind[c];
      if (kind === RAW) {
        u8.copyWithin(o, a, b);
        o += b - a;
      } else if (kind === TEXT) {
        o += mem.latin1Write(extra[a], o);
      } else if (kind === QUOTED || !holds('"', a, b)) {
        // A string with a comma, or an array without a '"': quoted only when it holds a ','.
        const q = kind === QUOTED || holds(',', a, b);
        if (q) u8[o++] = 34;
        u8.copyWithin(o, a, b);
        o += b - a;
        if (q) u8[o++] = 34;
      } else {
        o += mem.latin1Write(quoted(text.slice(a, b)), o);
      }
    }
    if (ncols !== 0) o += ncols - 1 - prev;
    u8[o++] = 10;
    start = stop;
  }
  return o;
}

fs.writeFileSync(outDir + '/' + file.slice(0, -3) + '.out', u8.subarray(end, emit()));
