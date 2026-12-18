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

// The trie of paths. kids maps a key as written (escapes and all) to its child, so a repeated
// spelling costs one Map lookup; byKey maps the decoded key, so differently escaped spellings of
// one key share a node. A name is the dotted path as UTF-8 bytes in latin1 text. Columns are
// keyed by name, so distinct paths of one name share a column ({"a.b":1} and {"a":{"b":1}}).
function Node(name, id) {
  this.name = name;
  this.id = id;
  this.kids = null;
  this.byKey = null;
  this.used = false; // names a column though it holds no cell (null or "")
}
const root = new Node('', 0);
const nodes = [root];

function newSpelling(node, raw) {
  const key = raw.indexOf('\\') < 0 ? raw : decodeKey(raw);
  let byKey = node.byKey;
  if (byKey === null) byKey = node.byKey = new Map();
  let child = byKey.get(key);
  if (child === undefined) {
    child = new Node(node === root ? key : node.name + '.' + key, nodes.length);
    nodes.push(child);
    byKey.set(key, child);
  }
  node.kids.set(raw, child);
  return child;
}

// A code point as UTF-8 bytes in latin1 text.
function utf8(cp) {
  const f = String.fromCharCode;
  if (cp < 0x80) return f(cp);
  if (cp < 0x800) return f(0xc0 | (cp >> 6), 0x80 | (cp & 63));
  if (cp < 0x10000) return f(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  return f(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
}

const SIMPLE_ESCAPE = { 110: '\n', 116: '\t', 114: '\r', 98: '\b', 102: '\f', 34: '"', 92: '\\', 47: '/' };

// A key's raw body with its escapes decoded, as UTF-8 bytes in latin1 text.
function decodeKey(raw) {
  let out = '';
  let from = 0;
  for (let i = raw.indexOf('\\'); i >= 0; i = raw.indexOf('\\', from)) {
    out += raw.slice(from, i);
    const e = raw.charCodeAt(i + 1);
    if (e !== 117) {
      out += SIMPLE_ESCAPE[e];
      from = i + 2;
      continue;
    }
    const cu = parseInt(raw.slice(i + 2, i + 6), 16);
    if (cu >= 0xd800 && cu < 0xdc00) {
      const lo = parseInt(raw.slice(i + 8, i + 12), 16);
      out += utf8(0x10000 + ((cu - 0xd800) << 10) + (lo - 0xdc00));
      from = i + 12;
    } else {
      out += utf8(cu);
      from = i + 6;
    }
  }
  return out + raw.slice(from);
}

// Every row's non-empty cells, rows back to back: its node, a kind and a range [a, b).
// RAW cells are the input's bytes; QUOTED ones the same in double quotes; ARRAY ones a compact
// array, quoted at the end. TEXT ones are written from extra[a] as latin1, ESCAPED ones from
// decoded[a] as UTF-8; for both b - a is a bound on the bytes. cellBytes bounds them all.
const RAW = 0;
const QUOTED = 1;
const ARRAY = 2;
const TEXT = 3;
const ESCAPED = 4;
const maxCells = (end >> 2) + 4;
const cellNode = new Int32Array(maxCells);
const cellKind = new Uint8Array(maxCells);
const cellA = new Int32Array(maxCells);
const cellB = new Int32Array(maxCells);
let nCells = 0;
let cellBytes = 0;
const extra = [];
const escaped = []; // the raw bodies of string values holding escapes, in cell order
const rowEnd = [];

function cell(node, kind, a, b) {
  cellNode[nCells] = node;
  cellKind[nCells] = kind;
  cellA[nCells] = a;
  cellB[nCells++] = b;
  cellBytes += b - a + 2;
}

const NON_ASCII = /[^\x00-\x7f]/;
const NEEDS_QUOTES = /[",\n\r]/;

// split and join double the quotes about twice as fast as replaceAll in baseline code.
function quoted(s) {
  return '"' + s.split('"').join('""') + '"';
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
        // A key, looked up as written.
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
        if (c === 34) {
          let q = text.indexOf('"', p + 1);
          if (nb < q) {
            q = stringEnd(p + 1);
            cell(child.id, ESCAPED, escaped.length, escaped.length + q - p - 1);
            escaped.push(text.slice(p + 1, q));
          } else if (q > p + 1) {
            const comma = text.indexOf(',', p + 1);
            // cell(), written out: this and numbers are most of the cells.
            cellNode[nCells] = child.id;
            cellKind[nCells] = comma >= 0 && comma < q ? QUOTED : RAW;
            cellA[nCells] = p + 1;
            cellB[nCells++] = q;
            cellBytes += q - p + 1;
          } else child.used = true;
          p = q + 1;
          if (nb < p) {
            nb = text.indexOf('\\', p);
            if (nb < 0) nb = end;
          }
        } else if (c === 91) {
          COMPACT_ARRAY.lastIndex = p;
          if (COMPACT_ARRAY.test(text)) {
            cell(child.id, ARRAY, p, COMPACT_ARRAY.lastIndex);
            cellBytes += COMPACT_ARRAY.lastIndex - p; // each '"' may be doubled
            p = COMPACT_ARRAY.lastIndex;
          } else {
            const s = arrayText(p);
            const csv = s.indexOf('"') >= 0 ? quoted(s) : s.indexOf(',') >= 0 ? '"' + s + '"' : s;
            cell(child.id, TEXT, extra.length, extra.length + csv.length);
            extra.push(csv);
            p = arrayEnd;
          }
          if (nb < p) {
            nb = text.indexOf('\\', p);
            if (nb < 0) nb = end;
          }
        } else if (c === 110) {
          child.used = true;
          p += 4;
        } else {
          const s = p;
          while ((c = input[p]) !== 44 && c !== 125 && c > 32) p++;
          cellNode[nCells] = child.id;
          cellKind[nCells] = RAW;
          cellA[nCells] = s;
          cellB[nCells++] = p;
          cellBytes += p - s + 2;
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

// Escaped string values are decoded in one JSON.parse: their raw bodies joined into one JSON
// array, read as UTF-8.
const decoded = escaped.length === 0 ? [] : JSON.parse(Buffer.from('["' + escaped.join('","') + '"]', 'latin1').utf8Slice());

// Columns: a node used by a cell or a null names one; names as text for the sort.
const nNodes = nodes.length;
const nodeUsed = new Uint8Array(nNodes);
for (let i = 0; i < nCells; i++) nodeUsed[cellNode[i]] = 1;
const colOf = new Map();
const names = [];
const nodeCol = new Int32Array(nNodes);
for (let i = 1; i < nNodes; i++) {
  const nd = nodes[i];
  if (nodeUsed[i] === 1 || nd.used) {
    const n = NON_ASCII.test(nd.name) ? Buffer.from(nd.name, 'latin1').utf8Slice() : nd.name;
    let c = colOf.get(n);
    if (c === undefined) {
      c = names.length;
      names.push(n);
      colOf.set(n, c);
    }
    nodeCol[i] = c;
  }
}

// Header order is JavaScript's default sort; nodeRank[node] is its column's place in it.
const ncols = names.length;
const sorted = names.slice().sort();
const rank = new Int32Array(ncols);
const header = new Array(ncols);
for (let i = 0; i < ncols; i++) {
  rank[colOf.get(sorted[i])] = i;
  header[i] = NEEDS_QUOTES.test(sorted[i]) ? quoted(sorted[i]) : sorted[i];
}
const nodeRank = new Int32Array(nNodes);
for (let i = 1; i < nNodes; i++) nodeRank[i] = rank[nodeCol[i]];

// Escaped values as CSV text.
for (let i = 0; i < escaped.length; i++) {
  const s = decoded[i];
  decoded[i] = NEEDS_QUOTES.test(s) ? quoted(s) : s;
}

// The table is written after the input in one buffer, so input cells move with copyWithin.
// Room: a row is ncols - 1 commas and an LF besides its cells; the header is at most 3 bytes per
// UTF-16 unit.
const headerText = header.join(',') + '\n';
const tableEnd = end + 3 * headerText.length + rowEnd.length * (ncols || 1) + cellBytes;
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

// Writes cell c at o; returns the offset after it.
function put(c, o) {
  const a = cellA[c];
  const b = cellB[c];
  const kind = cellKind[c];
  if (kind === RAW) {
    u8.copyWithin(o, a, b);
    return o + b - a;
  }
  if (kind === ESCAPED) return o + mem.utf8Write(decoded[a], o);
  if (kind === TEXT) return o + mem.latin1Write(extra[a], o);
  if (kind === QUOTED || !holds('"', a, b)) {
    // A string with a comma, or an array without a '"': quoted only when it holds a ','.
    const q = kind === QUOTED || holds(',', a, b);
    if (q) u8[o++] = 34;
    u8.copyWithin(o, a, b);
    o += b - a;
    if (q) u8[o++] = 34;
    return o;
  }
  u8[o++] = 34;
  o += mem.latin1Write(text.slice(a, b).split('"').join('""'), o);
  u8[o] = 34;
  return o + 1;
}

// A row whose cells fill a quarter of the columns or more is laid out by dropping each cell in
// its column's slot and walking the columns; a sparser one is sorted by insertion.
function emit() {
  const slot = new Int32Array(ncols + 1); // cell index + 1 at each column of the current row
  const rk = new Int32Array(ncols + 1);
  const ix = new Int32Array(ncols + 1);
  let o = end + mem.utf8Write(headerText, end);
  let start = 0;
  for (let r = 0; r < rowEnd.length; r++) {
    const stop = rowEnd[r];
    if (ncols === 0) {
      u8[o++] = 10;
      continue;
    }
    if ((stop - start) * 4 >= ncols) {
      for (let i = start; i < stop; i++) slot[nodeRank[cellNode[i]]] = i + 1;
      for (let col = 0; col < ncols; col++) {
        const c = slot[col];
        if (c !== 0) {
          slot[col] = 0;
          if (cellKind[c - 1] === RAW) {
            // put(), written out for the commonest cell: a number or a plain string.
            const a = cellA[c - 1];
            const b = cellB[c - 1];
            u8.copyWithin(o, a, b);
            o += b - a;
          } else o = put(c - 1, o);
        }
        o++; // the comma after this column, or the LF's place after the last
      }
      u8[o - 1] = 10;
    } else {
      let k = 0;
      for (let i = start; i < stop; i++) {
        const rc = nodeRank[cellNode[i]];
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
        o = put(ix[i], o + rk[i] - prev);
        prev = rk[i];
      }
      o += ncols - 1 - prev;
      u8[o++] = 10;
    }
    start = stop;
  }
  return o;
}

fs.writeFileSync(outDir + '/' + file.slice(0, -3) + '.out', u8.subarray(end, emit()));
