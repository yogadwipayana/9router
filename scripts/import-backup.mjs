/**
 * Import a plain-SQL backup (e.g. backup-9router.sql) into DATABASE_URL.
 *
 *   node -r dotenv/config scripts/import-backup.mjs <file.sql> [--batch-kb 1024]
 *
 *   --batch-kb N  SQL sent per round trip, in KiB (default 1024). 0 sends each
 *                 statement on its own, which is slow over a long network path.
 *
 * The file is streamed and split into statements, which are sent in small
 * batches. Sending the whole file as one query makes Postgres parse every
 * statement at once: a 434 MB backup ran a 3.8 GB server out of memory and the
 * connection was reset.
 *
 * Everything runs in one transaction: on any error nothing is committed. A
 * COMMIT inside the file still commits at that point, as it would in psql.
 * psql meta-commands (\connect, \i, …) and COPY … FROM stdin are not supported.
 */
import { createReadStream, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";

const USAGE = "Usage: node -r dotenv/config scripts/import-backup.mjs <file.sql> [--batch-kb 1024]";

// Lexer states: only what matters for telling a statement-ending ";" apart
// from one inside a literal, identifier or comment.
const NORMAL = 0;
const SINGLE_QUOTE = 1; // '…', '' is a quote
const E_STRING = 2; // E'…', backslash escapes as well
const DOUBLE_QUOTE = 3; // "identifier", "" is a quote
const LINE_COMMENT = 4; // -- …
const BLOCK_COMMENT = 5; // /* … */, nests
const DOLLAR_QUOTE = 6; // $tag$ … $tag$

const UNTERMINATED = {
  [SINGLE_QUOTE]: "quoted string",
  [E_STRING]: "quoted string",
  [DOUBLE_QUOTE]: "quoted identifier",
  [BLOCK_COMMENT]: "block comment",
  [DOLLAR_QUOTE]: "dollar-quoted string",
};

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const E_STRING_STOP = /['\\]/g;

const isWhitespace = (c) => c === 32 || (c >= 9 && c <= 13);
const isIdentChar = (c) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;

/**
 * Splits SQL text into statements. Feed it with push(): every piece except the
 * last must end with a line break, so no token is cut between two pieces.
 * Whitespace and comments before a statement are dropped; each statement keeps
 * its terminating ";" and the line it starts on.
 */
export class SqlStatementSplitter {
  #state = NORMAL;
  #commentDepth = 0;
  #dollarTag = "";
  #parts = []; // text of the current statement from earlier pieces
  #hasCode = false; // the current statement has started
  #startLine = 0;
  #line = 1; // line number at the start of the next piece
  #prev = 10; // last two characters seen outside literals and comments
  #prev2 = 10;

  /** @returns {{ sql: string, line: number }[]} the statements completed by this piece */
  push(text) {
    const out = [];
    const n = text.length;
    let state = this.#state;
    let hasCode = this.#hasCode;
    let prev = this.#prev;
    let prev2 = this.#prev2;
    let segStart = 0;
    let i = 0;

    let line = this.#line;
    let lineScan = 0;
    const lineAt = (pos) => {
      let k;
      while ((k = text.indexOf("\n", lineScan)) !== -1 && k < pos) {
        line++;
        lineScan = k + 1;
      }
      return line;
    };

    while (i < n) {
      switch (state) {
        case NORMAL: {
          const c = text.charCodeAt(i);
          const next = text.charCodeAt(i + 1);
          if (c === 45 && next === 45) {
            state = LINE_COMMENT;
            i += 2;
            continue;
          }
          if (c === 47 && next === 42) {
            state = BLOCK_COMMENT;
            this.#commentDepth = 1;
            i += 2;
            continue;
          }
          if (!hasCode) {
            if (isWhitespace(c)) {
              prev2 = prev;
              prev = c;
              i++;
              continue;
            }
            hasCode = true;
            this.#startLine = lineAt(i);
            segStart = i;
          }
          if (c === 59) {
            this.#parts.push(text.slice(segStart, i + 1));
            out.push({ sql: this.#parts.join(""), line: this.#startLine });
            this.#parts = [];
            hasCode = false;
          } else if (c === 39) {
            state = (prev === 69 || prev === 101) && !isIdentChar(prev2) ? E_STRING : SINGLE_QUOTE;
          } else if (c === 34) {
            state = DOUBLE_QUOTE;
          } else if (c === 36 && !isIdentChar(prev)) {
            DOLLAR_TAG.lastIndex = i;
            const m = DOLLAR_TAG.exec(text);
            if (m) {
              state = DOLLAR_QUOTE;
              this.#dollarTag = m[0];
              i += m[0].length;
              continue;
            }
          }
          prev2 = prev;
          prev = c;
          i++;
          break;
        }
        case SINGLE_QUOTE:
        case DOUBLE_QUOTE: {
          const quote = state === SINGLE_QUOTE ? 39 : 34;
          const k = text.indexOf(String.fromCharCode(quote), i);
          if (k === -1) {
            i = n;
          } else if (text.charCodeAt(k + 1) === quote) {
            i = k + 2;
          } else {
            state = NORMAL;
            prev2 = 32;
            prev = quote;
            i = k + 1;
          }
          break;
        }
        case E_STRING: {
          E_STRING_STOP.lastIndex = i;
          const m = E_STRING_STOP.exec(text);
          if (!m) {
            i = n;
          } else if (text.charCodeAt(m.index) === 92 || text.charCodeAt(m.index + 1) === 39) {
            i = m.index + 2;
          } else {
            state = NORMAL;
            prev2 = 32;
            prev = 39;
            i = m.index + 1;
          }
          break;
        }
        case LINE_COMMENT: {
          const k = text.indexOf("\n", i);
          if (k === -1) {
            i = n;
          } else {
            state = NORMAL;
            prev2 = 32;
            prev = 10;
            i = k + 1;
          }
          break;
        }
        case BLOCK_COMMENT: {
          const close = text.indexOf("*/", i);
          const open = text.indexOf("/*", i);
          if (open !== -1 && (close === -1 || open < close)) {
            this.#commentDepth++;
            i = open + 2;
          } else if (close !== -1) {
            i = close + 2;
            if (--this.#commentDepth === 0) {
              state = NORMAL;
              prev2 = 32;
              prev = 32;
            }
          } else {
            i = n;
          }
          break;
        }
        case DOLLAR_QUOTE: {
          const k = text.indexOf(this.#dollarTag, i);
          if (k === -1) {
            i = n;
          } else {
            state = NORMAL;
            prev2 = 32;
            prev = 32;
            i = k + this.#dollarTag.length;
          }
          break;
        }
      }
    }

    if (hasCode && segStart < n) this.#parts.push(text.slice(segStart));
    lineAt(n);
    this.#line = line;
    this.#state = state;
    this.#hasCode = hasCode;
    this.#prev = prev;
    this.#prev2 = prev2;
    return out;
  }

  /** Call once after the last push(): returns a final statement that had no ";". */
  end() {
    if (!this.#hasCode) return [];
    if (UNTERMINATED[this.#state]) {
      throw new Error(`Unterminated ${UNTERMINATED[this.#state]} in the statement starting at line ${this.#startLine}.`);
    }
    const sql = this.#parts.join("");
    this.#parts = [];
    this.#hasCode = false;
    return [{ sql, line: this.#startLine }];
  }
}

/** Streams `sqlPath` through the splitter and runs it in batches on `client`. */
async function runFile(client, sqlPath, totalBytes, batchChars) {
  const stream = createReadStream(sqlPath, { encoding: "utf8", highWaterMark: 1 << 20 });
  const splitter = new SqlStatementSplitter();
  const started = Date.now();
  let lastReport = started;
  let executed = 0;
  let batch = [];
  let batchLength = 0;

  const flush = async () => {
    if (batch.length === 0) return;
    try {
      await client.query(batch.map((s) => s.sql).join("\n"));
    } catch (err) {
      err.batch = batch;
      err.firstIndex = executed + 1;
      throw err;
    }
    executed += batch.length;
    batch = [];
    batchLength = 0;
    if (Date.now() - lastReport >= 5000) {
      lastReport = Date.now();
      const pct = Math.min(100, Math.floor((stream.bytesRead / totalBytes) * 100));
      console.log(`  ${pct}% · ${executed.toLocaleString()} statements · ${seconds(started)}s`);
    }
  };

  const add = async (statements) => {
    for (const s of statements) {
      batch.push(s);
      batchLength += s.sql.length;
      if (batchLength >= batchChars) await flush();
    }
  };

  let carry = "";
  let first = true;
  for await (let chunk of stream) {
    if (first && chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    first = false;
    const text = carry + chunk;
    const cut = text.lastIndexOf("\n") + 1;
    carry = text.slice(cut);
    if (cut > 0) await add(splitter.push(text.slice(0, cut)));
  }
  await add(splitter.push(carry));
  await add(splitter.end());
  await flush();
  return { executed, started };
}

/** Index within `batch` of the statement a server error position points at. */
function failingIndex(err) {
  const pos = Number(err.position);
  if (!err.batch || !pos) return -1;
  let offset = 0;
  for (let k = 0; k < err.batch.length; k++) {
    offset += err.batch[k].sql.length + 1; // +1 for the "\n" between statements
    if (pos <= offset) return k;
  }
  return err.batch.length - 1;
}

function reportFailure(err, connectionError) {
  const cause = connectionError ?? err;
  const code = cause.code && !cause.message.includes(cause.code) ? ` (${cause.code})` : "";
  console.error(`\nImport failed: ${cause.message}${code}`);
  if (err.detail) console.error(`  detail: ${err.detail}`);
  if (err.hint) console.error(`  hint: ${err.hint}`);
  if (err.batch) {
    const k = failingIndex(err);
    if (k >= 0) {
      const s = err.batch[k];
      console.error(`  at statement #${(err.firstIndex + k).toLocaleString()}, line ${s.line.toLocaleString()}:`);
      console.error(`  ${s.sql.slice(0, 300).replace(/\s+/g, " ")}${s.sql.length > 300 ? " …" : ""}`);
    } else {
      const firstLine = err.batch[0].line;
      const lastLine = err.batch.at(-1).line;
      const last = err.firstIndex + err.batch.length - 1;
      console.error(
        `  in statements #${err.firstIndex.toLocaleString()}–#${last.toLocaleString()} ` +
          `(lines ${firstLine.toLocaleString()}–${lastLine.toLocaleString()})`,
      );
    }
  }
  console.error("The import transaction was not committed; the database is unchanged.");
}

function describeTarget(connectionString) {
  try {
    const url = new URL(connectionString);
    return `${decodeURIComponent(url.username)}@${url.hostname}:${url.port || 5432}${url.pathname}`;
  } catch {
    return "DATABASE_URL";
  }
}

const seconds = (since) => ((Date.now() - since) / 1000).toFixed(1);

async function main() {
  let args;
  try {
    args = parseArgs({ allowPositionals: true, options: { "batch-kb": { type: "string", default: "1024" } } });
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 1;
  }
  const sqlPath = args.positionals[0];
  const batchKb = Number(args.values["batch-kb"]);
  if (!sqlPath || args.positionals.length > 1 || !Number.isFinite(batchKb) || batchKb < 0) {
    console.error(USAGE);
    return 1;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("DATABASE_URL is required.");
    return 1;
  }

  let totalBytes;
  try {
    totalBytes = statSync(sqlPath).size;
  } catch (err) {
    console.error(`Cannot read ${sqlPath}: ${err.message}`);
    return 1;
  }

  const client = new pg.Client({ connectionString });
  // Without a listener a dropped connection is an unhandled 'error' event that
  // kills the process. Keep it for the report; the pending query rejects too.
  let connectionError;
  client.on("error", (err) => {
    connectionError ??= err;
  });
  // Our BEGIN/COMMIT wrap the file's own, so the server warns that a
  // transaction is already (or no longer) in progress. Show other warnings.
  const expected = new Set(["25001", "25P01"]);
  client.on("notice", (msg) => {
    if (msg.severity === "WARNING" && !expected.has(msg.code)) console.warn(`WARNING: ${msg.message}`);
  });

  console.log(`Importing ${sqlPath} (${(totalBytes / 1e6).toFixed(1)} MB) into ${describeTarget(connectionString)}`);
  try {
    await client.connect();
    await client.query("BEGIN");
    const { executed, started } = await runFile(client, sqlPath, totalBytes, batchKb * 1024);
    await client.query("COMMIT");
    console.log(`Done: ${executed.toLocaleString()} statements in ${seconds(started)}s.`);
    return 0;
  } catch (err) {
    reportFailure(err, connectionError);
    await client.query("ROLLBACK").catch(() => {});
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = await main();
