// pytest output: keep FAILURES/ERRORS and everything after them verbatim.
// Upstream drops the progress header; unlike upstream, no failure line is
// truncated or capped.
import { trimTrailingNewlines } from "../text.js";
const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const RE_FAILURE_HEADER = /^=+ (FAILURES|ERRORS) =+$/;

export function pytest(input) {
  const text = input.includes("\x1b") ? input.replace(RE_ANSI_CSI, "") : input;
  const lines = text.split("\n");

  const start = lines.findIndex((line) => RE_FAILURE_HEADER.test(line.trim()));
  if (start === -1) return text;

  return trimTrailingNewlines(lines.slice(start).join("\n"));
}

pytest.filterName = "pytest";
