/**
 * pine_deploy — file-based atomic deploy for Pine Script.
 *
 * Reads a `.pine` file from disk, optionally pre-cleans same-title
 * instances from the chart (to avoid TV's max-N-instances cap +
 * duplicate-build-up), injects into the editor via setSource, saves,
 * and clicks "Add to chart" via smart_compile.
 *
 * The "file from disk" path matters: MCP callers (Claude, etc.) don't
 * have to embed the Pine source in the tool call. For a 50-100 KB Pine
 * file, that's a real token-tax saving — and it lets the agent treat
 * `pine_deploy` as a one-shot replacement for the four-step
 * pine_set_source + pine_save + Add-to-chart click + pine_get_errors
 * chain.
 *
 * Compose-from-primitives port (prezis fork commit e423ec9, May 2026):
 * we use our own hardened `setSource`, `save`, `smartCompile`,
 * `getErrors`, and `removeStudiesByTitle` rather than the upstream
 * implementations, since ours have been live-validated across more
 * dialog / Monaco / button-selector edge cases on TV 3.1+.
 */
import { readFile } from 'node:fs/promises';
import * as _pine from './pine.js';
import * as _chart from './chart.js';

/**
 * Parse a Pine string literal starting at index `i` of `source`. Returns
 * { value, end } where `end` is the index after the closing quote, or
 * null if no valid literal at that position. Honors `\\` and `\"`/`\'`
 * escape sequences inside the matching quote style.
 */
function _readPineString(source, i) {
  const quote = source[i];
  if (quote !== '"' && quote !== "'") return null;
  let out = '';
  let j = i + 1;
  while (j < source.length) {
    const ch = source[j];
    if (ch === '\\' && j + 1 < source.length) {
      const next = source[j + 1];
      if (next === quote || next === '\\') { out += next; j += 2; continue; }
    }
    if (ch === quote) return { value: out, end: j + 1 };
    if (ch === '\n' && quote === '"') return null;  // unterminated
    out += ch;
    j++;
  }
  return null;
}

/**
 * Derive a pre-clean title match from the Pine source's indicator() /
 * strategy() declaration title.
 *
 * Precedence: explicit `title=` named arg, then the first positional
 * string, then the file basename. The previous regex
 * `/['"]([^'"]+)['"]/` grabbed the FIRST quoted string after the paren,
 * which silently mis-derived `indicator(shorttitle="NQR", title="...")`
 * (returned "NQR") and broke entirely on titles containing escaped
 * quotes. The new parser is quote-aware (honors `\"` / `\\` escapes
 * inside the matching quote style) and named-arg aware so the resolved
 * title flows correctly into the chart.removeStudiesByTitle pre-clean.
 */
export function deriveCleanMatch(source, pinePath) {
  const decl = source.match(/\b(indicator|strategy)\s*\(/);
  if (decl) {
    const argsStart = decl.index + decl[0].length;
    let namedTitle = null;
    let positionalTitle = null;
    let i = argsStart;
    let depth = 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '(') { depth++; i++; continue; }
      if (ch === ')') { depth--; i++; continue; }
      if (ch === '"' || ch === "'") {
        const lit = _readPineString(source, i);
        if (!lit) { i++; continue; }
        if (positionalTitle === null) positionalTitle = lit.value;
        i = lit.end;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const nameMatch = source.slice(i).match(/^([A-Za-z_][A-Za-z_0-9]*)\s*=\s*/);
        if (nameMatch) {
          const name = nameMatch[1];
          const valStart = i + nameMatch[0].length;
          if (source[valStart] === '"' || source[valStart] === "'") {
            const lit = _readPineString(source, valStart);
            if (lit) {
              if (name === 'title' && namedTitle === null) namedTitle = lit.value;
              i = lit.end;
              continue;
            }
          }
          i = valStart;
          continue;
        }
      }
      i++;
    }
    const picked = namedTitle || positionalTitle;
    if (picked) return picked;
  }
  const base = String(pinePath || '').split(/[/\\]/).pop() || '';
  return base.replace(/\.pine$/i, '');
}

/**
 * File-based Pine deploy: delete old study → save → add to chart → save layout.
 *
 * Steps:
 *   0. Read source; reject empty. With expectScript, refuse to touch
 *      anything unless the editor is bound to exactly that saved script.
 *   1. Remove same-title instances from the chart (cleanMatch: null skips;
 *      omitted = derived from the indicator()/strategy() title).
 *   2. setSource, then save. An unsaved script cannot be added ("save this
 *      script before adding?" modal), so a failed save stops here.
 *   3. smartCompile — click "Add to chart".
 *   4. Verify exactly one instance is on the chart AND it runs the version
 *      just saved. TV adds the study asynchronously, so poll for it.
 *   5. Restore hidden state if the old instance was hidden.
 *   6. Save the layout, or the next page reload resurrects the old instance.
 *
 * `success` is true only if every step was verified; `failed_step` names the
 * first one that was not. Steps 4-6 are skipped when cleanMatch is null.
 */
export async function deployScript({ pinePath, cleanMatch, expectScript, _deps } = {}) {
  if (!pinePath) throw new Error('pinePath is required');
  const pine = _deps?.pine || _pine;
  const chart = _deps?.chart || _chart;
  const readFileImpl = _deps?.readFile || readFile;
  const pollMs = _deps?.pollMs ?? 300;

  const source = await readFileImpl(pinePath, 'utf-8');
  if (!source.trim()) throw new Error(`File is empty: ${pinePath}`);

  if (expectScript) {
    const { current_script: bound } = await pine.getSource({ _deps });
    if (bound !== expectScript) {
      throw new Error(`Editor is bound to "${bound}", not "${expectScript}". Nothing was changed.`);
    }
  }

  // Step 1 — delete the old study
  let preCleaned = null;
  let wasHidden = false;
  const match = cleanMatch === undefined ? deriveCleanMatch(source, pinePath) : cleanMatch;
  if (match) {
    try {
      const prior = await chart.getPineStudies({ title_match: match, _deps });
      wasHidden = prior.length > 0 && prior.every(s => s.visible === false);
      const r = await chart.removeStudiesByTitle({ title_match: match, _deps });
      preCleaned = { match, removed: r.removed || [], matched: r.matched || [] };
    } catch (e) {
      preCleaned = { match, error: e.message };
    }
  }

  // Step 2 — inject + save
  await pine.setSource({ source, _deps });
  const save = await pine.save({ _deps });
  const result = {
    success: false,
    failed_step: null,
    saved_version: save.version_after ?? null,
    pre_cleaned: preCleaned,
    source_bytes: source.length,
    file: pinePath,
    save,
  };
  if (save.success === false) return { ...result, failed_step: 'save' };

  // Step 3 — add to chart
  const compile = await pine.smartCompile({ _deps });
  let errors = [];
  try {
    const e = await pine.getErrors({ _deps });
    errors = e.errors || [];
  } catch { /* getErrors is best-effort */ }
  Object.assign(result, {
    errors,
    study_added: compile.study_added,
    matched_study: compile.matched_study || null,
    pine_title: compile.pine_title || null,
    compile,
  });
  // Monaco severity 8 = error; 4 = warning (e.g. "outdated version").
  if (errors.some(e => e.severity === undefined || e.severity >= 8)) return { ...result, failed_step: 'compile' };
  if (!match) {
    const ok = compile.study_added !== false;
    return { ...result, success: ok, failed_step: ok ? null : 'add_to_chart' };
  }

  // Step 4 — exactly one instance, running the saved version
  const wantVersion = result.saved_version == null ? null : parseFloat(result.saved_version);
  const isCurrent = list => list.length === 1 && (wantVersion === null || list[0].version === wantVersion);
  let onChart = [];
  for (let i = 0; i < 40; i++) {
    onChart = await chart.getPineStudies({ title_match: match, _deps });
    if (isCurrent(onChart)) break;
    await new Promise(r => setTimeout(r, pollMs));
  }
  result.on_chart = onChart;
  if (!isCurrent(onChart)) return { ...result, failed_step: 'add_to_chart' };
  result.study_added = true;

  // Step 5 — keep a hidden study hidden
  if (wasHidden) await chart.setStudyVisible({ entity_id: onChart[0].id, visible: false, _deps });

  // Step 6 — persist the swap
  result.layout_saved = (await chart.saveLayout({ _deps })).success;
  if (!result.layout_saved) return { ...result, failed_step: 'save_layout' };
  return { ...result, success: true };
}
