/**
 * Core Pine Script logic — shared between MCP tools and CLI.
 * All functions accept plain options objects and return plain JS objects.
 * They throw on error (callers catch and format).
 */
import { evaluate as _evaluate, evaluateAsync as _evaluateAsync, evaluateChecked as _evaluateChecked, getClient as _getClient, dispatchClick, dispatchEscape } from '../connection.js';
import { dismissBlockingDialogs } from './dialog.js';

function _resolve(deps) {
  return {
    evaluate: deps?.evaluate || _evaluate,
    evaluateAsync: deps?.evaluateAsync || _evaluateAsync,
    evaluateChecked: deps?.evaluateChecked || _evaluateChecked,
    getClient: deps?.getClient || _getClient,
  };
}

// Function-declaration snippet: resolve the LIVE Pine editor container.
// TV 3.3.0 mounts the editor in one of two placements — docked bottom panel
// or floating dialog — and BOTH can stay mounted (and even both be VISIBLE)
// at once, the inactive one a zombie holding a stale buffer, stale title
// button, and dead action buttons. Placement from the editor store is
// authoritative when available: a zombie dialog can sit visible on top of
// the live docked panel (observed live 2026-08-18, dialog stuck on the
// previous script while the store had moved on), so "visible dialog wins"
// is only the last-resort heuristic for store-dead states.
// Inject inside an IIFE and call findLivePineContainer().
const FIND_LIVE_CONTAINER_FN = `
  function findLivePineContainer() {
    var placement = null;
    try {
      var api = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
        ? window.TradingViewApi.pineEditorTestApi()
        : null;
      var pe = api && api._pineEditor;
      if (pe && pe._placement != null) {
        placement = typeof pe._placement === 'function' ? String(pe._placement.call(pe)) : String(pe._placement);
      }
    } catch (e) {}
    var conts = document.querySelectorAll('[class*="editorBaseLayoutContainer-"]');
    if (placement) {
      for (var p = 0; p < conts.length; p++) {
        if (conts[p].className.indexOf('editorBaseLayoutContainer-' + placement + '-') !== -1
            && conts[p].offsetParent !== null) return conts[p];
      }
    }
    var dialog = null, other = null;
    for (var i = 0; i < conts.length; i++) {
      var el = conts[i];
      if (el.offsetParent === null) continue;
      if (el.className.indexOf('-dialog-') !== -1) { if (!dialog) dialog = el; }
      else if (!other) other = el;
    }
    return dialog || other || null;
  }
`;

// Scalar snapshot of the Pine editor's Redux store — ground truth for
// save-slot binding, save status, and on-chart state on TV 3.3.0. alive:false
// on builds/states where pineEditorTestApi()._pineEditor is not populated
// (it materializes once the editor has been opened via the test API/UI).
const EDITOR_STORE_STATE_EXPR = `(function() {
  try {
    var api = window.TradingViewApi.pineEditorTestApi();
    var st = api._pineEditor._editorStore._reduxState.getState();
    return {
      alive: true,
      scriptName: (st.script && st.script.scriptName) || null,
      version: (st.script && st.script.version) || null,
      saveStatus: (st.saveScript && st.saveScript.status) || null,
      isScriptOnChart: !!(st.ui && st.ui.isScriptOnChart),
    };
  } catch (e) { return { alive: false }; }
})()`;

// Platform-correct primary-shortcut modifier for CDP Input events: Meta (⌘,
// bit 4) on macOS, Ctrl (bit 2) elsewhere. Ctrl+S / Ctrl+Enter are silent
// no-ops in TV Desktop on a Mac — the exact mechanism behind pine_save
// "succeeding" while the cloud version never bumped.
async function _primaryModifier(evaluate) {
  const plat = await evaluate('navigator.platform').catch(() => null);
  return /mac/i.test(String(plat || '')) ? 4 : 2;
}

// ── Monaco finder (injected into TV page) ──
//
// Resolves TV's Pine Editor Monaco instance via two paths:
//
//   1. FAST PATH: window.monaco.editor.getEditors() — direct Monaco API,
//      filtered to the editor whose container sits under .pine-editor-monaco.
//      Works whenever TV exposes the global monaco namespace (most builds
//      since TV Desktop 3.x). No React-fiber traversal; robust under
//      transitional fiber states (mid-render, post-setValue, post-pine_new).
//
//   2. FALLBACK: React fiber walk — original behaviour. Used when the fast
//      path is unavailable (older TV builds, or window.monaco not exposed).
const FIND_MONACO = `
  (function findMonacoEditor() {
    // Pick the Pine editor (by .pine-editor-monaco ancestor) out of any
    // editors returned by monaco.editor.getEditors(). getEditors() can
    // also return detached/offscreen instances — e.g. pineEditorTestApi
    // creates a hidden editor for pine_open's internal-API read path that
    // is never attached to the DOM. If none match .pine-editor-monaco,
    // prefer a visible, in-DOM editor (the one the user actually sees and
    // that pine_save/pine_compile operate on) before falling back to the
    // first editor — covers brief windows during tab switches where the
    // editor container hasn't remounted yet.
    function pickPineEditor(monaco) {
      try {
        var editors = monaco.editor.getEditors();

        // TV 3.3.0 renders the Pine editor in one of two placements —
        // docked bottom panel or floating dialog — and BOTH can be mounted
        // at once, with the inactive one a store-detached zombie holding a
        // stale buffer. The editor store's placement ("bottom" | "dialog")
        // says which one is live; its container wrapper carries the class
        // editorBaseLayoutContainer-<placement>-<hash>. Prefer that match
        // absolutely: reading/writing the zombie's Monaco silently targets
        // days-old content.
        var placement = null;
        try {
          var api = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
            ? window.TradingViewApi.pineEditorTestApi()
            : null;
          var pe = api && api._pineEditor;
          if (pe && pe._placement != null) {
            placement = typeof pe._placement === 'function' ? String(pe._placement()) : String(pe._placement);
          }
        } catch (e) {}
        if (placement) {
          for (var p = 0; p < editors.length; p++) {
            var edp = editors[p];
            var nodep = typeof edp.getContainerDomNode === 'function' ? edp.getContainerDomNode() : null;
            if (nodep && document.body.contains(nodep) && nodep.closest
                && nodep.closest('[class*="editorBaseLayoutContainer-' + placement + '"]')) {
              return { editor: edp, env: { editor: monaco.editor } };
            }
          }
        }

        for (var i = 0; i < editors.length; i++) {
          var ed = editors[i];
          var node = typeof ed.getContainerDomNode === 'function' ? ed.getContainerDomNode() : null;
          if (node && node.closest && node.closest('.pine-editor-monaco')) {
            return { editor: ed, env: { editor: monaco.editor } };
          }
        }
        // TV 3.3.0: .pine-editor-monaco is gone and _pineEditor (placement
        // source) is null, so this is the branch that actually runs. Prefer
        // the editor inside the LIVE container (dialog wins over docked when
        // both are visible) so reads/writes never target a zombie buffer.
        var live = (function() {
          var conts = document.querySelectorAll('[class*="editorBaseLayoutContainer-"]');
          var dialog = null, other = null;
          for (var k = 0; k < conts.length; k++) {
            var el = conts[k];
            if (el.offsetParent === null) continue;
            if (el.className.indexOf('-dialog-') !== -1) { if (!dialog) dialog = el; }
            else if (!other) other = el;
          }
          return dialog || other || null;
        })();
        if (live) {
          for (var j = 0; j < editors.length; j++) {
            var edL = editors[j];
            var nodeL = typeof edL.getContainerDomNode === 'function' ? edL.getContainerDomNode() : null;
            if (nodeL && live.contains(nodeL)) {
              return { editor: edL, env: { editor: monaco.editor } };
            }
          }
        }
        for (var j2 = 0; j2 < editors.length; j2++) {
          var ed2 = editors[j2];
          var node2 = typeof ed2.getContainerDomNode === 'function' ? ed2.getContainerDomNode() : null;
          if (node2 && document.body.contains(node2) && node2.offsetParent !== null) {
            return { editor: ed2, env: { editor: monaco.editor } };
          }
        }
        // NO editors[0] last resort. With every visibility check failed, the
        // only remaining candidates are hidden zombies / detached internal
        // editors — returning one made setSource silently write days-old
        // slots while pine_get_source read the same wrong buffer back and
        // "verified" it (the 2026-08 six-session save-no-op fault). Failing
        // loudly here routes callers through ensurePineEditorOpen instead.
      } catch (e) {}
      return null;
    }

    // Path 1: cached monaco namespace from a prior extraction (~free).
    if (window.__tvMonaco && window.__tvMonaco.editor && typeof window.__tvMonaco.editor.getEditors === 'function') {
      var hit = pickPineEditor(window.__tvMonaco);
      if (hit) return hit;
    }

    // Path 2: legacy window.monaco — kept defensive in case TV re-exposes it.
    // Confirmed undefined on TV Desktop 3.1.0.7818 (2026-05-17).
    try {
      if (window.monaco && window.monaco.editor && typeof window.monaco.editor.getEditors === 'function') {
        var hit2 = pickPineEditor(window.monaco);
        if (hit2) return hit2;
      }
    } catch (e) {}

    // Path 3: extract monaco from webpack chunk registry. TV 3.1+ keeps
    // the monaco namespace inside its webpack bundle but doesn't expose
    // it on window. We push a fake chunk whose runtime callback scans
    // all modules for one exporting editor.getEditors, then cache it on
    // window.__tvMonaco for subsequent calls. One-time ~100 ms cost.
    //
    // Chunk id MUST be unique per push: webpack's webpackJsonpCallback marks
    // installedChunks[chunkId] = 0 once a chunk id has been seen, and skips
    // invoking the runtime callback entirely on any later push whose chunk
    // ids are all already 0. If the Pine Monaco module (lazy-loaded) hadn't
    // registered yet on the first call — e.g. right after pine_open — a
    // fixed id permanently disables this extraction path for the rest of
    // the page session, even after Monaco becomes available.
    try {
      var chunkArray = window.webpackChunktradingview;
      if (chunkArray && typeof chunkArray.push === 'function') {
        chunkArray.push([
          ['__tv_monaco_extract__' + Date.now() + '_' + Math.random()],
          {},
          function(require) {
            try {
              var ids = Object.keys(require.m || {});
              for (var i = 0; i < ids.length; i++) {
                try {
                  var mod = require(ids[i]);
                  if (mod && mod.editor && typeof mod.editor.getEditors === 'function') {
                    window.__tvMonaco = mod;
                    return;
                  }
                } catch (e) { /* modules that throw at require-time are not monaco */ }
              }
            } catch (e) {}
          },
        ]);
      }
    } catch (e) {}

    if (window.__tvMonaco && window.__tvMonaco.editor && typeof window.__tvMonaco.editor.getEditors === 'function') {
      var hit3 = pickPineEditor(window.__tvMonaco);
      if (hit3) return hit3;
    }
    return null;
  })()
`;

// Pine Editor panel-open trigger. Idempotent — safe to re-invoke during the
// poll loop in ensurePineEditorOpen when the panel self-closes between calls
// (observed on TV 3.1 after pine_new or failed setValue).
//
// Calls BOTH the API method and the toolbar button click, in that order.
// On TV Desktop 3.1.0 the bottomWidgetBar API methods (activateScriptEditorTab,
// showWidget) are silent no-ops — _enabledWidgets is empty and the widget
// system was reworked to use WatchableValue. The button click is what
// actually opens the panel on current builds. Older builds still respond to
// the API calls. Calling both is harmless (idempotent) and covers both eras.
const OPEN_PINE_PANEL = `
  (function() {
    var actions = [];
    // TV 3.3.0 primary: pineEditorTestApi().openEditor() opens the editor
    // in its STORE-BOUND placement (docked bottom by default) and populates
    // _pineEditor. The toolbar pine-dialog-button below instead mounts the
    // FLOATING dialog layer — which, when the real placement is the docked
    // panel, is exactly the zombie-dialog machine. Prefer the API.
    try {
      var api = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
        ? window.TradingViewApi.pineEditorTestApi()
        : null;
      if (api && typeof api.openEditor === 'function') {
        api.openEditor();
        actions.push('testApi.openEditor');
      }
    } catch (e) {}
    var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
    if (bwb) {
      try {
        if (typeof bwb.activateScriptEditorTab === 'function') { bwb.activateScriptEditorTab(); actions.push('activateScriptEditorTab'); }
        else if (typeof bwb.showWidget === 'function') { bwb.showWidget('pine-editor'); actions.push('showWidget'); }
      } catch(e) {}
    }
    // Selector cascade — try the most stable first, fall back through.
    // On TV 3.1.0+ pine-dialog-button is the bottom-toolbar button; if a
    // chart already has a Pine indicator loaded, [data-qa-id="legend-pine-action"]
    // ("Source code" button in the indicator's legend) is also a valid
    // opener and is sometimes present earlier in the cold-start lifecycle
    // than pine-dialog-button.
    var openers = [
      '[data-name="pine-dialog-button"]',
      '[aria-label="Pine"]',
      '[data-qa-id="legend-pine-action"]',
    ];
    // Only fall back to clicking a toolbar opener when the bottomWidgetBar
    // API was unavailable. On TV 3.3.0 pine-dialog-button opens the
    // FLOATING-dialog presentation of the editor; clicking it while the
    // docked bottom panel is (or is becoming) the active placement mounts
    // a second, store-detached copy of the editor whose stale title button
    // and stale Monaco buffer then shadow the live ones (the zombie-dialog
    // layer of the 2026-07/08 bind-stuck fault).
    if (actions.length === 0) {
      for (var i = 0; i < openers.length; i++) {
        var el = document.querySelector(openers[i]);
        if (el && el.offsetParent !== null) {
          el.click();
          actions.push('click:' + openers[i]);
          break;
        }
      }
    }
    return actions.length ? actions.join('+') : null;
  })()
`;

// Fast presence check for "Pine editor is open" — the dialog container has
// a stable data-qa-id and is cheaper to query than the FIND_MONACO React
// fiber walk. Used as a short-circuit before falling back to FIND_MONACO.
const PINE_EDITOR_DIALOG_PRESENT = `
  (function() {
    var d = document.querySelector('[data-qa-id="pine-editor-dialog"]');
    return d !== null && d.offsetParent !== null;
  })()
`;

// Existence-only check for "Pine Monaco editor is reachable". Triggers
// webpack extraction if needed (same as FIND_MONACO's path 3) but returns
// ONLY a boolean — never the editor reference. Critical because
// Runtime.evaluate with returnByValue:true rejects the editor object with
// "Object reference chain is too long"; we hit this when `FIND_MONACO !==
// null` was used as a probe (V8 evaluates to a boolean, but the error
// surface still bites the protocol). Used by ensurePineEditorOpen.
const MONACO_PINE_EDITOR_AVAILABLE = `
  (function() {
    function extractIfNeeded() {
      if (window.__tvMonaco) return;
      try {
        var chunkArray = window.webpackChunktradingview;
        if (chunkArray && typeof chunkArray.push === 'function') {
          // Unique chunk id per push — see Path 3 comment in FIND_MONACO
          // for why a fixed id permanently disables this extraction.
          chunkArray.push([
            ['__tv_monaco_extract__' + Date.now() + '_' + Math.random()],
            {},
            function(require) {
              try {
                var ids = Object.keys(require.m || {});
                for (var i = 0; i < ids.length; i++) {
                  try {
                    var mod = require(ids[i]);
                    if (mod && mod.editor && typeof mod.editor.getEditors === 'function') {
                      window.__tvMonaco = mod;
                      return;
                    }
                  } catch (e) {}
                }
              } catch (e) {}
            },
          ]);
        }
      } catch (e) {}
    }
    extractIfNeeded();
    if (!window.__tvMonaco || !window.__tvMonaco.editor) return false;
    try {
      var editors = window.__tvMonaco.editor.getEditors();
      for (var i = 0; i < editors.length; i++) {
        var ed = editors[i];
        var node = typeof ed.getContainerDomNode === 'function' ? ed.getContainerDomNode() : null;
        if (!node) continue;
        if (node.closest && node.closest('.pine-editor-monaco')) return true;
        // TV 3.3.0: .pine-editor-monaco is gone. Only a VISIBLE in-DOM
        // editor counts as "open" — a bare in-memory instance also exists
        // while the panel is collapsed, and treating that as ready let
        // every pine op run against a closed editor with no Save /
        // Add-to-chart buttons in the DOM (save/compile then fell back to
        // wrong-modifier keyboard shortcuts and silently no-opped).
        if (document.body.contains(node) && node.offsetParent !== null) return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  })()
`;

// DOM element carrying the bound script's title. Only rendered by the
// floating-dialog presentation of the editor on TV 3.3.0 — the docked
// bottom panel has no title element at all — and a closed-then-reopened
// dialog can keep rendering a STALE title detached from the store. Kept
// only as the fallback signal inside CURRENT_SCRIPT_EXPR; never read it
// directly for binding decisions.
// Scoped to the LIVE editor container when one is visible: a hidden zombie
// dialog keeps its stale title button mounted, and a document-wide
// querySelector happily returns it — the source of the recurring false
// "pine_title mismatch / corruption" alarms. Document-wide lookup remains
// only for builds/states with no recognizable container at all.
const TITLE_BTN_EXPR = `(function() {
  ${FIND_LIVE_CONTAINER_FN}
  var live = findLivePineContainer();
  if (live) {
    return live.querySelector('[data-qa-id="pine-script-title-button"]') || live.querySelector('[class*="nameButton"]');
  }
  return document.querySelector('[data-qa-id="pine-script-title-button"]') || document.querySelector('[class*="nameButton"]');
})()`;

// Authoritative "which saved script is the editor bound to" signal, shared
// by getSource and switchScript so binding is read the same way everywhere.
// The Pine editor's Redux store is the save-slot ground truth (it is what
// pine_save / compile write against). The DOM title button is only a
// fallback for builds without pineEditorTestApi: it exists solely in the
// floating-dialog presentation and can survive as a zombie showing the
// PREVIOUS script after the store has moved on — verifying against it made
// successful switches look like failures for six straight days (2026-07-30
// .. 08-04) while tv_reconnect could never help, because the stale DOM
// isn't a connection problem.
const CURRENT_SCRIPT_EXPR = `(function() {
  try {
    var api = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
      ? window.TradingViewApi.pineEditorTestApi()
      : null;
    var store = api && api._pineEditor && api._pineEditor._editorStore;
    var st = store && store._reduxState && typeof store._reduxState.getState === 'function'
      ? store._reduxState.getState()
      : null;
    var n = st && st.script && st.script.scriptName;
    if (n) return String(n).trim();
  } catch (e) {}
  var btn = ${TITLE_BTN_EXPR};
  if (!btn) return null;
  var h = btn.querySelector('h2');
  return ((h || btn).textContent || '').trim() || null;
})()`;

/**
 * Opens the Pine Editor panel and waits for Monaco to become available.
 * Returns true if editor is accessible, false on timeout.
 *
 * Re-invokes the panel-open trigger every 2s during the poll, to recover
 * from transitional states where the panel auto-closes or Monaco hasn't yet
 * settled. Total budget: 20s (100 × 200ms) — covers fresh-chart cold start
 * where the pine-dialog-button takes longer than the prior 10s window to
 * register in the DOM.
 */
// A visible floating-dialog editor while the store's placement is the docked
// bottom panel is a ZOMBIE: its title, buffer, and buttons belong to a dead
// presentation and shadow the live ones. Escape closes only the floating
// layer (buffer content survives in the store-bound editor). Best-effort.
async function _dismissZombiePineDialog(evaluate, getClient) {
  for (let i = 0; i < 2; i++) {
    const zombie = await evaluate(`
      (function() {
        try {
          var api = window.TradingViewApi.pineEditorTestApi();
          var pe = api._pineEditor;
          if (!pe || pe._placement == null) return false;
          var placement = typeof pe._placement === 'function' ? String(pe._placement.call(pe)) : String(pe._placement);
          if (placement !== 'bottom') return false;
          var dlg = document.querySelector('[class*="editorBaseLayoutContainer-dialog-"]');
          return !!(dlg && dlg.offsetParent !== null);
        } catch (e) { return false; }
      })()
    `).catch(() => false);
    if (zombie !== true) return;
    try {
      const c = await getClient();
      await dispatchEscape(c);
    } catch { return; }
    await new Promise(r => setTimeout(r, 400));
  }
}

export async function ensurePineEditorOpen({ _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);

  // Cheap check first: is the dialog visible? Skips the heavier
  // FIND_MONACO walk in the common case.
  const dialogOpen = await evaluate(PINE_EDITOR_DIALOG_PRESENT);
  if (dialogOpen) {
    // MONACO_PINE_EDITOR_AVAILABLE returns boolean only — never the editor
    // reference, which CDP refuses to serialize ("Object reference chain
    // is too long"). FIND_MONACO is still used inside IIFEs that consume
    // the editor without returning it across CDP.
    const monacoReady = await evaluate(MONACO_PINE_EDITOR_AVAILABLE);
    if (monacoReady) {
      await _dismissZombiePineDialog(evaluate, getClient);
      // The zombie might have been the only VISIBLE editor — re-check, and
      // fall through to the open flow (openEditor mounts the live docked
      // panel) if dismissing it left nothing visible.
      if (await evaluate(MONACO_PINE_EDITOR_AVAILABLE)) return true;
    }
  }

  await evaluate(OPEN_PINE_PANEL);

  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 200));
    const ready = await evaluate(MONACO_PINE_EDITOR_AVAILABLE);
    if (ready) {
      await _dismissZombiePineDialog(evaluate, getClient);
      if (await evaluate(MONACO_PINE_EDITOR_AVAILABLE)) return true;
      // Zombie closed and nothing live visible yet — keep polling; the
      // periodic OPEN_PINE_PANEL below re-opens the store-bound placement.
    }
    // Re-invoke the panel-open trigger every 2s — idempotent, no-op if
    // panel is already open, recovers if the panel self-closed.
    if (i > 0 && i % 10 === 0) {
      await evaluate(OPEN_PINE_PANEL);
    }
    // If programmatic clicks haven't opened anything after ~6s, escalate to
    // a real CDP pointer click on the opener — some TV builds' React
    // toolbar buttons ignore synthetic element.click() (same fault class as
    // the watchlist dropdown button).
    if (i === 30) {
      try {
        const rect = await evaluate(`
          (function() {
            var el = document.querySelector('[data-name="pine-dialog-button"]')
                  || document.querySelector('[aria-label="Pine"]');
            if (!el || el.offsetParent === null) return null;
            var r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })()
        `);
        if (rect) {
          const c = await getClient();
          await dispatchClick(c, rect.x, rect.y);
        }
      } catch { /* best-effort escalation */ }
    }
  }
  return false;
}

// ── Pure / offline functions ──

export function analyze({ source }) {
  const lines = source.split('\n');
  const diagnostics = [];

  let isV6 = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('//@version=6')) { isV6 = true; break; }
    if (trimmed.startsWith('//@version=')) break;
    if (trimmed === '' || trimmed.startsWith('//')) continue;
    break;
  }

  const arrays = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fromMatch = line.match(/(\w+)\s*=\s*array\.from\(([^)]*)\)/);
    if (fromMatch) {
      const name = fromMatch[1].trim();
      const args = fromMatch[2].trim();
      const size = args === '' ? 0 : args.split(',').length;
      arrays.set(name, { name, size, line: i + 1 });
      continue;
    }
    const newMatch = line.match(/(\w+)\s*=\s*array\.new(?:<\w+>|_\w+)\((\d+)?/);
    if (newMatch) {
      const name = newMatch[1].trim();
      const size = newMatch[2] !== undefined ? parseInt(newMatch[2], 10) : null;
      arrays.set(name, { name, size, line: i + 1 });
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pattern = /array\.(get|set)\(\s*(\w+)\s*,\s*(-?\d+)/g;
    let match;
    while ((match = pattern.exec(line)) !== null) {
      const method = match[1];
      const arrName = match[2];
      const idx = parseInt(match[3], 10);
      const info = arrays.get(arrName);
      if (!info || info.size === null) continue;
      if (idx < 0 || idx >= info.size) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `array.${method}(${arrName}, ${idx}) — index ${idx} out of bounds (array size is ${info.size})`,
          severity: 'error',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const firstLastPattern = /(\w+)\.(first|last)\(\)/g;
    let match;
    while ((match = firstLastPattern.exec(line)) !== null) {
      const arrName = match[1];
      if (arrName === 'array') continue;
      const info = arrays.get(arrName);
      if (info && info.size === 0) {
        diagnostics.push({
          line: i + 1, column: match.index + 1,
          message: `${arrName}.${match[2]}() called on possibly empty array (declared with size 0)`,
          severity: 'warning',
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.includes('strategy.entry') || trimmed.includes('strategy.close')) {
      let hasStrategyDecl = false;
      for (const l of lines) {
        if (l.trim().startsWith('strategy(')) { hasStrategyDecl = true; break; }
      }
      if (!hasStrategyDecl) {
        diagnostics.push({
          line: i + 1, column: 1,
          message: 'strategy.entry/close used but no strategy() declaration found — did you mean to use indicator()?',
          severity: 'error',
        });
        break;
      }
    }
  }

  if (!isV6 && source.includes('//@version=')) {
    const vMatch = source.match(/\/\/@version=(\d+)/);
    if (vMatch && parseInt(vMatch[1]) < 5) {
      diagnostics.push({
        line: 1, column: 1,
        message: `Script uses Pine v${vMatch[1]} — consider upgrading to v6 for latest features`,
        severity: 'info',
      });
    }
  }

  return {
    success: true,
    issue_count: diagnostics.length,
    diagnostics,
    note: diagnostics.length === 0 ? 'No static analysis issues found. Use pine_compile or pine_smart_compile for full server-side compilation check.' : undefined,
  };
}

export async function check({ source }) {
  // check() is pure HTTP to pine-facade — no CDP eval involved, so _deps
  // would be unused. Removed for lint cleanliness; restore if a future
  // call path needs to inject the fetch implementation.
  const formData = new URLSearchParams();
  formData.append('source', source);

  const response = await fetch(
    'https://pine-facade.tradingview.com/pine-facade/translate_light?user_name=Guest&pine_id=00000000-0000-0000-0000-000000000000',
    {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://www.tradingview.com/',
      },
      body: formData,
    }
  );

  if (!response.ok) {
    throw new Error(`TradingView API returned ${response.status}: ${response.statusText}`);
  }

  const result = await response.json();
  const errors = [];
  const warnings = [];
  const inner = result?.result;

  if (inner) {
    if (inner.errors2 && inner.errors2.length > 0) {
      for (const e of inner.errors2) {
        errors.push({
          line: e.start?.line, column: e.start?.column,
          end_line: e.end?.line, end_column: e.end?.column,
          message: e.message,
        });
      }
    }
    if (inner.warnings2 && inner.warnings2.length > 0) {
      for (const w of inner.warnings2) {
        warnings.push({ line: w.start?.line, column: w.start?.column, message: w.message });
      }
    }
  }

  if (result.error && typeof result.error === 'string') {
    errors.push({ message: result.error });
  }

  const compiled = errors.length === 0;
  return {
    success: true,
    compiled,
    error_count: errors.length,
    warning_count: warnings.length,
    errors: errors.length > 0 ? errors : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    note: compiled ? 'Pine Script compiled successfully.' : undefined,
  };
}

// ── Functions requiring TradingView connection ──

export async function getSource({ _deps } = {}) {
  const { evaluateChecked } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor or Monaco not found in React fiber tree.');

  // evaluateChecked (not evaluate): a large script's getValue() can exceed
  // CDP's silent-truncation threshold; the length checksum surfaces a cut-off
  // read as an error instead of returning a corrupted source.
  // Prefer the store's _editorRef buffer — the exact buffer saveScript()
  // commits — over a raw Monaco pick, which can resolve to a sibling
  // instance holding different content (TV 3.3.0 mounts several).
  const source = await evaluateChecked(`
    (function() {
      try {
        var ref = window.TradingViewApi.pineEditorTestApi()._pineEditor._editorRef;
        if (ref && ref.current && typeof ref.current.getValue === 'function') return ref.current.getValue();
      } catch (e) {}
      var m = ${FIND_MONACO};
      if (!m) return null;
      return m.editor.getValue();
    })()
  `, { label: 'pine_get_source' });

  if (source === null || source === undefined) {
    throw new Error('Monaco editor found but getValue() returned null.');
  }

  // Read the authoritative "which saved script is this editor bound to"
  // signal (same expression switchScript verifies against — Redux store
  // first, DOM title button fallback). Callers use `current_script` to
  // confirm the editor is bound to the intended script BEFORE writing, so
  // a set_source/save can't land on the wrong slot. It is the editor
  // binding, not the buffer's indicator() name.
  const { evaluate } = _resolve(_deps);
  const currentScript = await evaluate(CURRENT_SCRIPT_EXPR);

  return {
    success: true,
    source,
    line_count: source.split('\n').length,
    char_count: source.length,
    current_script: currentScript,
  };
}

export async function setSource({ source, _deps }) {
  const { evaluate } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const escaped = JSON.stringify(source);

  // Store-first path (TV 3.3.0): api.setEditorText() writes through TV's
  // own _editorRef — the SAME reference saveScript() reads from. Writing
  // Monaco directly (fallback below) can land in a sibling editor instance
  // that _editorRef does not point at; the buffer then LOOKS right (and
  // reads back right) while every subsequent save sees "no changes" and
  // rejects — the persistent "version stuck" no-op save, root-caused live
  // 2026-08-18.
  const viaApi = await evaluate(`
    (function() {
      try {
        var api = window.TradingViewApi.pineEditorTestApi();
        if (api && api._pineEditor && typeof api.setEditorText === 'function') {
          api.setEditorText(${escaped});
          return true;
        }
      } catch (e) {}
      return false;
    })()
  `).catch(() => false);
  if (viaApi === true) {
    // setEditorText applies asynchronously — verify by polling the ref's
    // buffer until it matches what we sent. Compare EOL-normalized lengths:
    // the editor may store CRLF sources with either convention.
    const expectLen = source.replace(/\r\n/g, '\n').length;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const matched = await evaluate(`
        (function() {
          try {
            var ref = window.TradingViewApi.pineEditorTestApi()._pineEditor._editorRef;
            var v = ref && ref.current && typeof ref.current.getValue === 'function' ? ref.current.getValue() : null;
            return v !== null && v.replace(/\\r\\n/g, '\\n').length === ${expectLen};
          } catch (e) { return false; }
        })()
      `).catch(() => false);
      if (matched === true) {
        return { success: true, lines_set: source.split('\n').length, method: 'api_setEditorText' };
      }
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('pine_set_source: setEditorText did not settle within 15s (editor ref buffer never matched the injected source).');
  }

  // Monaco setValue() is synchronous and can freeze the renderer on large
  // scripts, deadlocking the CDP evaluate() round-trip. Run the work via
  // setTimeout(..., 0) so the eval call returns immediately, then poll a
  // window-scoped status flag for completion. Use pushEditOperations when
  // a model is available (better batching, preserves undo stack).
  const token = `__pineSetSource_${Date.now()}`;
  await evaluate(`
    (function() {
      window.${token} = 'pending';
      setTimeout(function() {
        try {
          var m = ${FIND_MONACO};
          if (!m) { window.${token} = 'no_editor'; return; }
          var model = m.editor.getModel();
          if (model) {
            var fullRange = model.getFullModelRange();
            model.pushEditOperations([], [{ range: fullRange, text: ${escaped} }], function() { return null; });
          } else {
            m.editor.setValue(${escaped});
          }
          window.${token} = 'done';
        } catch(e) { window.${token} = 'error:' + e.message; }
      }, 0);
    })()
  `);

  const maxWait = 15000;
  const start = Date.now();
  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, 200));
    const status = await evaluate(`window.${token}`);
    if (status === 'done') {
      await evaluate(`delete window.${token}`);
      return { success: true, lines_set: source.split('\n').length };
    }
    if (status === 'no_editor') {
      await evaluate(`delete window.${token}`);
      throw new Error('Monaco editor not found during setValue().');
    }
    if (status && status.startsWith('error:')) {
      const msg = status.slice(6);
      await evaluate(`delete window.${token}`);
      throw new Error(`Monaco setValue() failed: ${msg}`);
    }
  }

  await evaluate(`delete window.${token}`);
  throw new Error('Pine Editor setValue() timed out after 15s. The script may be too large or the editor is unresponsive.');
}

export async function compile({ _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const clicked = await evaluate(`
    (function() {
      ${FIND_LIVE_CONTAINER_FN}
      // Scope to the LIVE editor container when present — a hidden zombie
      // copy of the editor keeps identically-labeled (dead) buttons in the
      // DOM, and a document-wide scan can click those instead.
      var scope = findLivePineContainer() || document;
      var qa = scope.querySelector('[data-qa-id="add-script-to-chart"]');
      if (qa && qa.offsetParent !== null) {
        qa.click();
        var t = qa.getAttribute('title') || '';
        return /update on chart/i.test(t) ? 'Update on chart' : 'Add to chart';
      }
      var btns = scope.querySelectorAll('button');
      var fallback = null;
      var fallbackLabel = null;
      var saveBtn = null;
      for (var i = 0; i < btns.length; i++) {
        var text = btns[i].textContent.trim();
        // TV Desktop 3.1.0+ ships these as icon-only buttons; label lives in the title attr.
        var title = btns[i].getAttribute('title') || '';
        var label = text || title;
        if (/save and add to chart/i.test(label)) {
          btns[i].click();
          return 'Save and add to chart';
        }
        if (!fallback && /^(Add to chart|Update on chart)$/i.test(label)) {
          fallback = btns[i];
          fallbackLabel = label;
        }
        if (!saveBtn && btns[i].className.indexOf('saveButton') !== -1 && btns[i].offsetParent !== null) {
          saveBtn = btns[i];
        }
      }
      if (fallback) { fallback.click(); return fallbackLabel; }
      if (saveBtn) { saveBtn.click(); return 'Pine Save'; }
      return null;
    })()
  `);

  if (!clicked) {
    // Platform-correct modifier: ⌘Enter on macOS, Ctrl+Enter elsewhere.
    const mod = await _primaryModifier(evaluate);
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: mod, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2000));
  return { success: true, button_clicked: clicked || 'keyboard_shortcut', source: 'dom_fallback' };
}

export async function getErrors({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  return {
    success: true,
    has_errors: errors?.length > 0,
    error_count: errors?.length || 0,
    errors: errors || [],
  };
}

// Read the live editor's save-state signals: the stable
// [data-qa-id="pine-script-save-button"] whose label toggles "Save"
// (dirty) → "Saved" (clean), and the version widget ("103 ∙ Today, 06:37").
// Both live ONLY inside the visible container — scoping there keeps zombies
// out of the reading. Returns nulls on builds without these elements.
const SAVE_STATE_EXPR = `(function() {
  ${FIND_LIVE_CONTAINER_FN}
  var live = findLivePineContainer();
  if (!live) return { container: false, saveLabel: null, version: null };
  var saveBtn = live.querySelector('[data-qa-id="pine-script-save-button"]');
  var label = saveBtn ? (saveBtn.textContent || '').trim() : null;
  var version = null;
  var btns = live.querySelectorAll('button, [role="button"]');
  for (var i = 0; i < btns.length; i++) {
    var t = (btns[i].textContent || '').trim();
    var m = t.match(/^(\\d+)\\s*[\\u2219\\u2022\\u00b7]/);
    if (m) { version = parseInt(m[1], 10); break; }
  }
  return { container: true, hasSaveButton: !!saveBtn, saveLabel: label, version: version };
})()`;

export async function save({ _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  // Store-first path (TV 3.3.0): api.saveScript() dispatches the same Redux
  // action as the UI Save button and works in BOTH placements — the docked
  // bottom panel renders NO save button at all, so the DOM path below can
  // never cover it. Verified via state.saveScript.status.
  const store = await evaluate(EDITOR_STORE_STATE_EXPR).catch(() => null);
  if (store && store.alive) {
    const kicked = await evaluate(`
      (function() {
        try {
          var api = window.TradingViewApi.pineEditorTestApi();
          if (typeof api.saveScript !== 'function') return 'no_fn';
          // No-change guard: saveScript() REJECTS a save when the buffer is
          // identical to the last saved source (state.saveScript.status goes
          // to "error", observed live 2026-08-18). Compare the live buffer
          // against scriptDiff.originalSource and skip the kick when clean.
          try {
            var st = api._pineEditor._editorStore._reduxState.getState();
            var orig = st.scriptDiff && st.scriptDiff.originalSource;
            // Compare the buffer saveScript() itself reads (_editorRef) —
            // not a raw Monaco pick, which can be a sibling instance.
            var ref = api._pineEditor._editorRef;
            var cur = ref && ref.current && typeof ref.current.getValue === 'function' ? ref.current.getValue() : null;
            if (cur == null) {
              var m = ${FIND_MONACO};
              cur = m && m.editor.getModel && m.editor.getModel() ? m.editor.getModel().getValue() : null;
            }
            if (orig != null && cur != null && orig === cur) return 'clean';
          } catch (e) {}
          api.saveScript();
          return 'started';
        } catch (e) { return 'error:' + ((e && e.message) || String(e)); }
      })()
    `).catch(e => 'error:' + e.message);
    if (kicked === 'clean') {
      return {
        success: true,
        action: 'already_saved',
        verified: true,
        script: store.scriptName,
        version_before: store.version,
        version_after: store.version,
      };
    }
    if (kicked === 'started') {
      // Give the async save a beat to leave "saved" before polling for it,
      // so an in-flight save isn't mistaken for an already-clean state.
      await new Promise(r => setTimeout(r, 600));
      let after = null;
      let verified = false;
      for (let i = 0; i < 25; i++) {
        after = await evaluate(EDITOR_STORE_STATE_EXPR).catch(() => null);
        if (after && after.alive && after.saveStatus === 'saved') { verified = true; break; }
        await new Promise(r => setTimeout(r, 400));
      }
      const result = {
        success: verified,
        action: 'api_saveScript',
        verified,
        script: (after && after.scriptName) || store.scriptName,
        version_before: store.version,
        version_after: after ? after.version : null,
      };
      if (!verified) {
        result.warning = `saveScript() did not reach status "saved" within 10s (status: ${after && after.saveStatus}).`;
      }
      return result;
    }
    // Kick failed — fall through to the DOM/button path.
  }

  const stateBefore = await evaluate(SAVE_STATE_EXPR).catch(() => null);

  // Preferred path (TV 3.3.0+): click the editor's own Save button, scoped
  // to the LIVE container. Deterministic — no focus or keymap dependency.
  const buttonClicked = await evaluate(`
    (function() {
      ${FIND_LIVE_CONTAINER_FN}
      var live = findLivePineContainer();
      if (!live) return false;
      var btn = live.querySelector('[data-qa-id="pine-script-save-button"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()
  `);

  if (!buttonClicked) {
    // Fallback for builds without the save button: keyboard shortcut with
    // the PLATFORM-CORRECT modifier. The previous hardcoded Ctrl+S was a
    // silent no-op on macOS (TV binds ⌘S) — the six-session save-no-op.
    // Focus the live Monaco first so the keystroke lands in the editor.
    await evaluate(`
      (function() {
        var m = ${FIND_MONACO};
        if (m && m.editor && typeof m.editor.focus === 'function') { try { m.editor.focus(); return 'monaco'; } catch(e) {} }
        var ta = document.querySelector('.pine-editor-monaco textarea')
              || document.querySelector('[class*="pine-editor"] textarea')
              || document.querySelector('.monaco-editor textarea.inputarea');
        if (ta && typeof ta.focus === 'function') { try { ta.focus(); } catch(e) {} }
        return !!ta;
      })()
    `);
    const mod = await _primaryModifier(evaluate);
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: mod, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', modifiers: mod, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83 });
  }
  await new Promise(r => setTimeout(r, 800));

  // Handle "Save Script" name dialog that appears for new/unsaved scripts
  const dialogHandled = await evaluate(`
    (function() {
      var saveBtn = null;
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var text = btns[i].textContent.trim();
        if (text === 'Save' && btns[i].offsetParent !== null) {
          // Check if it's in a dialog (not the Pine Editor save button)
          var parent = btns[i].closest('[class*="dialog"], [class*="modal"], [class*="popup"], [role="dialog"]');
          if (parent) { saveBtn = btns[i]; break; }
        }
      }
      if (saveBtn) { saveBtn.click(); return true; }
      return false;
    })()
  `);

  if (dialogHandled) await new Promise(r => setTimeout(r, 500));

  // Honest verification: poll the live container's save-state until the
  // Save button flips to "Saved" (cloud commit landed). Where the signals
  // exist, report verified true/false instead of the old fire-and-forget
  // "Ctrl+S_dispatched" success that masked six sessions of no-op saves.
  let stateAfter = null;
  let verified = null;
  const hadSignals = stateBefore && stateBefore.hasSaveButton;
  for (let i = 0; i < 25; i++) {
    stateAfter = await evaluate(SAVE_STATE_EXPR).catch(() => null);
    if (stateAfter && stateAfter.hasSaveButton) {
      if (/saved/i.test(stateAfter.saveLabel || '')) { verified = true; break; }
      verified = false;
    }
    await new Promise(r => setTimeout(r, 400));
  }

  const result = {
    success: hadSignals ? verified !== false : true,
    action: dialogHandled ? 'saved_with_dialog' : (buttonClicked ? 'save_button_clicked' : 'save_shortcut_dispatched'),
    verified: hadSignals ? !!verified : null,
    version_before: stateBefore ? stateBefore.version : null,
    version_after: stateAfter ? stateAfter.version : null,
  };
  if (hadSignals && verified === false) {
    result.warning = `Save did not verify: save button still shows "${stateAfter && stateAfter.saveLabel}" after 10s (version ${result.version_before} → ${result.version_after}).`;
  }
  return result;
}

export async function getConsole({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const entries = await evaluate(`
    (function() {
      var results = [];
      var rows = document.querySelectorAll('[class*="consoleRow"], [class*="log-"], [class*="consoleLine"]');
      if (rows.length === 0) {
        var bottomArea = document.querySelector('[class*="layout__area--bottom"]')
          || document.querySelector('[class*="bottom-widgetbar-content"]');
        if (bottomArea) {
          rows = bottomArea.querySelectorAll('[class*="message"], [class*="log"], [class*="console"]');
        }
      }
      if (rows.length === 0) {
        var pinePanel = document.querySelector('.pine-editor-container')
          || document.querySelector('[class*="pine-editor"]')
          || document.querySelector('[class*="layout__area--bottom"]');
        if (pinePanel) {
          var allSpans = pinePanel.querySelectorAll('span, div');
          for (var s = 0; s < allSpans.length; s++) {
            var txt = allSpans[s].textContent.trim();
            if (/^\\d{2}:\\d{2}:\\d{2}/.test(txt) || /error|warning|info/i.test(allSpans[s].className)) {
              rows = Array.from(rows || []);
              rows.push(allSpans[s]);
            }
          }
        }
      }
      for (var i = 0; i < rows.length; i++) {
        var text = rows[i].textContent.trim();
        if (!text) continue;
        var ts = null;
        var tsMatch = text.match(/^(\\d{4}-\\d{2}-\\d{2}\\s+)?\\d{2}:\\d{2}:\\d{2}/);
        if (tsMatch) ts = tsMatch[0];
        var type = 'info';
        var cls = rows[i].className || '';
        if (/error/i.test(cls) || /error/i.test(text.substring(0, 30))) type = 'error';
        else if (/compil/i.test(text.substring(0, 40))) type = 'compile';
        else if (/warn/i.test(cls)) type = 'warning';
        results.push({ timestamp: ts, type: type, message: text });
      }
      return results;
    })()
  `);

  return { success: true, entries: entries || [], entry_count: entries?.length || 0 };
}

export async function smartCompile({ _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);
  const startedAt = Date.now();
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  // Snapshot studies WITH ids so the post-check can tell whether the
  // delta came from this script vs an unrelated study added concurrently
  // (the PasanteAdmin honest-success case). Falls back to legacy count
  // semantics if getAllStudies isn't available.
  const studiesBefore = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') {
          return chart.getAllStudies().map(function(s) {
            return { id: s.id, name: s.name || s.title || '' };
          });
        }
      } catch(e) {}
      return null;
    })()
  `);

  // Read the bound script's title for matching against newly-added studies.
  // CURRENT_SCRIPT_EXPR is store-first with a LIVE-container-scoped title
  // button fallback. The previous document-wide read of
  // [data-qa-id="pine-script-title-button"] returned a hidden zombie
  // dialog's STALE title whenever one was mounted — the recurring false
  // "pine_title mismatch / corruption" alarm.
  const pineTitleBefore = await evaluate(CURRENT_SCRIPT_EXPR);

  // Store-first dispatch (TV 3.3.0): addScriptOnChart / updateScriptOnChart
  // are the same Redux actions the buttons fire, work in both placements
  // (the docked panel renders NO add-to-chart button), and cannot hit a
  // zombie presentation's dead button. ui.isScriptOnChart picks add vs
  // update. DOM click below stays as the store-dead fallback.
  let buttonClicked = await evaluate(`
    (function() {
      try {
        var api = window.TradingViewApi.pineEditorTestApi();
        var st = api._pineEditor._editorStore._reduxState.getState();
        var onChart = !!(st.ui && st.ui.isScriptOnChart);
        if (onChart && typeof api.updateScriptOnChart === 'function') { api.updateScriptOnChart(); return 'api:updateScriptOnChart'; }
        if (!onChart && typeof api.addScriptOnChart === 'function') { api.addScriptOnChart(); return 'api:addScriptOnChart'; }
        return null;
      } catch (e) { return null; }
    })()
  `).catch(() => null);
  if (typeof buttonClicked !== 'string' || buttonClicked.indexOf('api:') !== 0) buttonClicked = null;

  // The add/update button unmounts for a moment after a save while the
  // header re-renders (live on TV 3.5.1). Clicking in that gap fell through
  // to the Save button below ("Pine Save"), so the study was never added.
  // Only an explicit 'absent' keeps waiting.
  if (!buttonClicked) {
    for (let i = 0; i < 25; i++) {
      const state = await evaluate(`
        (function() {
          ${FIND_LIVE_CONTAINER_FN}
          var scope = findLivePineContainer() || document;
          var btn = scope.querySelector('[data-qa-id="add-script-to-chart"]');
          return btn && btn.offsetParent !== null ? 'ready' : 'absent';
        })()
      `).catch(() => null);
      if (state !== 'absent') break;
      await new Promise(r => setTimeout(r, 200));
    }
  }

  if (!buttonClicked) buttonClicked = await evaluate(`
    (function() {
      ${FIND_LIVE_CONTAINER_FN}
      // Scope to the LIVE editor container when present — a zombie copy of
      // the editor keeps identically-labeled (dead) buttons mounted.
      var scope = findLivePineContainer() || document;
      // Fast path: TV's stable selector. Survives icon-only button refactors
      // because data-qa-id is a test/QA attribute, not styling.
      var qa = scope.querySelector('[data-qa-id="add-script-to-chart"]');
      if (qa && qa.offsetParent !== null) {
        qa.click();
        var t = qa.getAttribute('title') || '';
        return /update on chart/i.test(t) ? 'Update on chart' : 'Add to chart';
      }

      // Fallback: walk buttons by label. Skip elements whose textContent
      // is the *concatenation* of multiple child labels (an outer wrapper
      // div around several buttons would have textContent like
      // "Untitled scriptAdd to chartAdd to chartPublish script" — never a
      // real single-button label). Real Pine action buttons are leaf
      // BUTTON elements with ≤30 chars of text/title.
      var btns = document.querySelectorAll('button');
      var addBtn = null;
      var updateBtn = null;
      var saveAddBtn = null;
      var saveBtn = null;
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.offsetParent === null) continue;
        var text = (b.textContent || '').trim();
        var title = b.getAttribute('title') || '';
        var label = text || title;
        // Sanity bound: a legitimate Pine button label is short.
        if (label.length > 30) continue;
        if (!saveAddBtn && /save and add to chart/i.test(label)) saveAddBtn = b;
        if (!addBtn && /^add to chart$/i.test(label)) addBtn = b;
        if (!updateBtn && /^update on chart$/i.test(label)) updateBtn = b;
        if (!saveBtn && (b.className || '').indexOf('saveButton') !== -1) saveBtn = b;
      }
      if (saveAddBtn) { saveAddBtn.click(); return 'Save and add to chart'; }
      if (addBtn) { addBtn.click(); return 'Add to chart'; }
      if (updateBtn) { updateBtn.click(); return 'Update on chart'; }
      if (saveBtn) { saveBtn.click(); return 'Pine Save'; }
      return null;
    })()
  `);

  if (!buttonClicked) {
    // Platform-correct modifier: ⌘Enter on macOS, Ctrl+Enter elsewhere.
    const mod = await _primaryModifier(evaluate);
    const c = await getClient();
    await c.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: mod, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  }

  await new Promise(r => setTimeout(r, 2500));

  const errors = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return [];
      var model = m.editor.getModel();
      if (!model) return [];
      var markers = m.env.editor.getModelMarkers({ resource: model.uri });
      return markers.map(function(mk) {
        return { line: mk.startLineNumber, column: mk.startColumn, message: mk.message, severity: mk.severity };
      });
    })()
  `);

  const studiesAfter = await evaluate(`
    (function() {
      try {
        var chart = window.TradingViewApi._activeChartWidgetWV.value();
        if (chart && typeof chart.getAllStudies === 'function') {
          return chart.getAllStudies().map(function(s) {
            return { id: s.id, name: s.name || s.title || '' };
          });
        }
      } catch(e) {}
      return null;
    })()
  `);

  // Identify which studies were added by ID diff, then verify the new
  // one's title matches the Pine script — that's "honest" study_added.
  // If a study was added but its name doesn't match the editor title,
  // it came from somewhere else (user clicked Indicators panel during
  // compile, etc.) and we shouldn't claim our compile added it.
  let studyAdded = null;
  let newStudies = null;
  let titleMatch = null;
  if (Array.isArray(studiesBefore) && Array.isArray(studiesAfter)) {
    const beforeIds = new Set(studiesBefore.map(s => s.id));
    newStudies = studiesAfter.filter(s => !beforeIds.has(s.id));
    if (newStudies.length === 0) {
      studyAdded = false;
    } else if (pineTitleBefore) {
      // Tight match: equality first, then strict prefix `title + " "` so
      // "RSI Divergence" doesn't claim credit when the editor title is
      // "RSI". For titles ≤3 chars the substring match was statistically
      // worthless — bail to the "any new study" fallback there.
      const titleLower = pineTitleBefore.toLowerCase().trim();
      if (titleLower.length <= 3) {
        studyAdded = true;
      } else {
        titleMatch = newStudies.find(s => {
          const name = (s.name || '').toLowerCase();
          return name === titleLower || name.startsWith(titleLower + ' ');
        }) || null;
        studyAdded = !!titleMatch;
      }
    } else {
      // No editor title available — fall back to "any new study counts"
      // semantics rather than reporting a false negative.
      studyAdded = true;
    }
  }

  return {
    success: true,
    button_clicked: buttonClicked || 'keyboard_shortcut',
    has_errors: errors?.length > 0,
    errors: errors || [],
    study_added: studyAdded,
    pine_title: pineTitleBefore,
    new_studies: newStudies,
    matched_study: titleMatch,
    elapsed_ms: Date.now() - startedAt,
  };
}

export async function newScript({ type, _deps }) {
  const { evaluate } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const typeMap = { indicator: 'indicator', strategy: 'strategy', library: 'library' };
  const templates = {
    indicator: '//@version=6\nindicator("My script")\nplot(close)',
    strategy: '//@version=6\nstrategy("My strategy", overlay=true)\n',
    library: '//@version=6\n// @description TODO: add library description here\nlibrary("MyLibrary")\n',
  };

  const template = templates[type] || templates.indicator;

  // Simply set the source to a new template — this is the most reliable approach
  const escaped = JSON.stringify(template);
  const set = await evaluate(`
    (function() {
      var m = ${FIND_MONACO};
      if (!m) return false;
      m.editor.setValue(${escaped});
      return true;
    })()
  `);

  if (!set) throw new Error('Monaco editor not found. Ensure Pine Editor is open.');

  // setValue swaps Monaco's buffer but does NOT rebind the editor's active
  // script slot — it still points at whatever cloud script was open. A
  // subsequent pine_save / pine_compile would write this blank template back
  // over that script (the same clobber class #158 fixed for pine_open). Flag
  // it so callers don't blind-save; pine_save_as persists as a distinct script.
  return {
    success: true, type, action: 'new_script_created', template: typeMap[type],
    slot_rebound: false,
    warning: 'pine_new replaced the editor buffer with a blank template but did not rebind the editor to a new script slot. A subsequent pine_save / pine_compile may write this template back over the previously-open script. Use pine_save_as to persist it as a distinct new script.',
  };
}

export async function openScript({ name, id, _deps }) {
  if (!name && !id) throw new Error('openScript requires either `name` or `id` (scriptIdPart, e.g. "USER;0da8b34c...").');

  const { evaluateAsync } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  // Normalize id: callers may pass "USER;<hash>" or just "<hash>". The
  // pine-facade list returns scripts whose scriptIdPart is the full
  // "USER;<hash>" form, so we compare on that.
  const normalizedId = id ? (id.startsWith('USER;') ? id : ('USER;' + id)) : null;
  const escapedName = name ? JSON.stringify(name.toLowerCase()) : 'null';
  const escapedId = normalizedId ? JSON.stringify(normalizedId) : 'null';

  const result = await evaluateAsync(`
    (function() {
      var targetName = ${escapedName};
      var targetId = ${escapedId};
      return fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(scripts) {
          if (!Array.isArray(scripts)) return {error: 'pine-facade returned unexpected data'};
          var match = null;
          // Resolve by ID first when given — IDs are unique.
          if (targetId) {
            for (var i = 0; i < scripts.length; i++) {
              if (scripts[i].scriptIdPart === targetId) { match = scripts[i]; break; }
            }
            if (!match) return {error: 'Script with id "' + targetId + '" not found in your saved scripts.'};
          } else {
            for (var i = 0; i < scripts.length; i++) {
              var sn = (scripts[i].scriptName || '').toLowerCase();
              var st = (scripts[i].scriptTitle || '').toLowerCase();
              if (sn === targetName || st === targetName) { match = scripts[i]; break; }
            }
            if (!match) {
              // Substring fallback, but disambiguate: with multiple
              // matches, refuse rather than picking arbitrarily — the
              // previous "first hit wins" silently opened "Strategy v2"
              // when the user asked for "Strategy" if it appeared first.
              var candidates = [];
              for (var j = 0; j < scripts.length; j++) {
                var sn2 = (scripts[j].scriptName || '').toLowerCase();
                var st2 = (scripts[j].scriptTitle || '').toLowerCase();
                if (sn2.indexOf(targetName) !== -1 || st2.indexOf(targetName) !== -1) candidates.push(scripts[j]);
              }
              if (candidates.length === 1) match = candidates[0];
              else if (candidates.length > 1) {
                var names = candidates.map(function(c){ return c.scriptName || c.scriptTitle; }).slice(0, 10).join(', ');
                return {error: 'Ambiguous open: "' + targetName + '" matches ' + candidates.length + ' scripts (' + names + '). Pass the exact scriptName or use id=.'};
              }
            }
            if (!match) return {error: 'Script "' + targetName + '" not found. Use pine_list_scripts to see available scripts.'};
          }

          var id = match.scriptIdPart;
          var ver = (match.version == null) ? 1 : match.version;
          return fetch('https://pine-facade.tradingview.com/pine-facade/get/' + id + '/' + ver, { credentials: 'include' })
            .then(function(r2) { return r2.json(); })
            .then(function(data) {
              var source = data.source || '';
              if (!source) return {error: 'Script source is empty', name: match.scriptName || match.scriptTitle};

              // Prefer pineEditorTestApi when available: it dispatches the same
              // fetchAndOpenScript Redux action TV's File → Open UI fires,
              // atomically rebinding the editor's active script slot
              // (state.script.scriptIdPart). Without this, a bare
              // m.editor.setValue() updates only Monaco's text buffer; the
              // next pine_save / pine_compile fires its save against the
              // PREVIOUSLY-bound slot and silently clobbers an unrelated
              // cloud script. Three reproductions documented upstream
              // (PR tradesdontlie/tradingview-mcp#158).
              var testApi = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
                ? window.TradingViewApi.pineEditorTestApi()
                : null;
              if (testApi && typeof testApi.openScript === 'function' && typeof testApi.openEditor === 'function') {
                return testApi.openEditor()
                  .then(function() { return testApi.openScript({scriptIdPart: id, version: ver}); })
                  .then(function() {
                    return {success: true, name: match.scriptName || match.scriptTitle, id: id, version: ver, lines: source.split('\\n').length, slot_rebound: true};
                  })
                  .catch(function(e) {
                    return {error: 'pineEditorTestApi.openScript failed: ' + (e && e.message || String(e)), name: match.scriptName || match.scriptTitle};
                  });
              }

              // Fallback for pre-testApi TV builds. Flag slot_rebound:false
              // so callers can detect the unsafe path and avoid a subsequent
              // pine_save / pine_compile that would clobber the prior slot.
              var m = ${FIND_MONACO};
              if (m) {
                m.editor.setValue(source);
                return {success: true, name: match.scriptName || match.scriptTitle, id: id, version: ver, lines: source.split('\\n').length, slot_rebound: false, warning: 'pineEditorTestApi unavailable on this TV build; fell back to setValue. A subsequent pine_save / pine_compile may clobber the previously-bound slot.'};
              }
              return {error: 'Monaco editor not found to inject source and pineEditorTestApi unavailable', name: match.scriptName || match.scriptTitle};
            });
        })
        .catch(function(e) { return {error: e.message}; });
    })()
  `);

  if (!result) {
    throw new Error('openScript: no result returned from page (CDP returned undefined — possibly a dropped or oversized response).');
  }
  if (result.error) {
    throw new Error(result.error);
  }

  const out = {
    success: true,
    name: result.name,
    script_id: result.id,
    version: result.version,
    lines: result.lines,
    slot_rebound: result.slot_rebound,
    source: 'internal_api',
    opened: true,
  };
  // warning only set on the unsafe setValue fallback; omit it on the safe path.
  if (result.warning) out.warning = result.warning;
  return out;
}

export async function listScripts({ _deps } = {}) {
  const { evaluate, evaluateAsync } = _resolve(_deps);
  const scripts = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!Array.isArray(data)) return {scripts: [], error: 'Unexpected response from pine-facade'};
        return {
          scripts: data.map(function(s) {
            return {
              id: s.scriptIdPart || null,
              name: s.scriptName || s.scriptTitle || 'Untitled',
              title: s.scriptTitle || null,
              version: s.version || null,
              modified: s.modified || null,
            };
          })
        };
      })
      .catch(function(e) { return {scripts: [], error: e.message}; })
  `);

  const list = scripts?.scripts || [];
  const count = list.length;

  // The pine-facade list endpoint intermittently returns an empty array on
  // transient/auth hiccups — indistinguishable from a genuinely empty account.
  // That false "no scripts" reading is dangerous: callers have used it to
  // decide a script doesn't exist and then CREATE one (overwriting a sibling).
  // Cross-check against the editor's bound script: if the list is empty but a
  // script is clearly open in the editor, the list is unreliable, NOT empty.
  // Never treat reliable:false as "no scripts exist".
  let reliable = true;
  let warning;
  if (count === 0 && !scripts?.error) {
    const boundScript = await evaluate(CURRENT_SCRIPT_EXPR).catch(() => null);
    if (boundScript) {
      reliable = false;
      warning = `pine-facade returned 0 saved scripts, but the editor is bound to "${boundScript}" — the list is unreliable (transient/auth), NOT empty. Do not treat this as "no scripts exist" or create a new script.`;
    }
  }

  return {
    success: true,
    scripts: list,
    count,
    source: 'internal_api',
    reliable,
    ...(warning ? { warning } : {}),
    error: scripts?.error,
  };
}

/**
 * Switch the Pine editor to a different saved script via the UI.
 * Properly switches editor context (unlike pine_open, which just rewrites
 * the source via Monaco — leaves the title button stale).
 *
 * On TV 3.1+ the title-button dropdown is a *context menu* (Save/Copy/
 * Rename/...), not a script-list dropdown. The recent-scripts subsection
 * only carries ~4 entries. The reliable path is the "Open script…" picker
 * (Ctrl+O), which has a search box and lists every saved script.
 *
 * Steps:
 *   1. Focus the Pine editor and send Ctrl+O.
 *   2. Wait for [data-name="open-user-script-dialog"].
 *   3. Set the search input via the React-friendly native setter, then
 *      dispatch 'input' so React's onChange fires.
 *   4. Find the list row whose title prefix-matches `name`. Use exact
 *      title-portion match (text before "Version:") to disambiguate
 *      "Foo" from "Foo v2".
 *   5. Invoke the React onClick on the row's [class*="itemInfo"] element
 *      (hash-proof prefix match — CSS-module hashes drift per TV release)
 *      with a full SyntheticEvent shape (TV's handler calls
 *      isDefaultPrevented()).
 *   6. Close the dialog via mouse-event sequence on [data-qa-id="close"]
 *      (ESC is ignored by TV's dialog).
 *   7. Verify the editor-store binding (CURRENT_SCRIPT_EXPR) now names the
 *      requested script.
 */
export async function switchScript({ name, _deps }) {
  const { evaluate, getClient } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const currentBefore = await evaluate(CURRENT_SCRIPT_EXPR);
  if (currentBefore === name) {
    return { success: true, requested: name, current: name, shortCircuited: true };
  }

  // Preferred path: TV's pineEditorTestApi — the same Redux
  // fetchAndOpenScript action File → Open dispatches. It rebinds the
  // editor's save slot atomically with NO picker DOM involved. The picker
  // flow below is kept only as a fallback for builds without the test API:
  // its hashed CSS classes drift per TV release and its row onClick can
  // silently no-op (the 2026-07/08 bind-stuck fault — 6 consecutive daily
  // failures that reconnect+retry never cleared).
  //
  // Fire-and-forget + poll, NOT evaluateAsync: promises minted inside
  // TV's editor bundle resolve in a different V8 context, and CDP's
  // awaitPromise silently yields `undefined` for them — awaiting the
  // openEditor()/openScript() chain always "failed" even when the switch
  // actually landed. The page stashes the outcome on a window token and
  // the client polls it alongside the store binding.
  const escapedTarget = JSON.stringify(name);
  const token = `__tvSwitchScript_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const kicked = await evaluate(`
    (function() {
      var target = ${escapedTarget};
      var api = window.TradingViewApi && typeof window.TradingViewApi.pineEditorTestApi === 'function'
        ? window.TradingViewApi.pineEditorTestApi()
        : null;
      if (!api || typeof api.openScript !== 'function' || typeof api.openEditor !== 'function') {
        return 'no_test_api';
      }
      window.${token} = { state: 'pending' };
      fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(list) {
          if (!Array.isArray(list)) { window.${token} = { state: 'error', reason: 'bad_list' }; return; }
          var match = null;
          for (var i = 0; i < list.length; i++) {
            var sn = (list[i].scriptName || '').trim();
            var st = (list[i].scriptTitle || '').trim();
            if (sn === target || st === target) { match = list[i]; break; }
          }
          if (!match) {
            window.${token} = { state: 'error', reason: 'not_found', names: list.map(function(s) { return s.scriptName || s.scriptTitle; }) };
            return;
          }
          var ver = (match.version == null) ? 1 : match.version;
          return api.openEditor()
            .then(function() { return api.openScript({ scriptIdPart: match.scriptIdPart, version: ver }); })
            .then(function() { window.${token} = { state: 'done', version: ver }; })
            .catch(function(e) { window.${token} = { state: 'error', reason: 'open_failed', detail: (e && e.message) || String(e) }; });
        })
        .catch(function(e) { window.${token} = { state: 'error', reason: 'fetch_failed', detail: e.message }; });
      return 'started';
    })()
  `).catch(() => null);

  let apiOutcome = null;
  if (kicked === 'started') {
    // openScript fetches the source over the network before rebinding, so
    // give the store binding up to 15s (vs the picker poll's 2s). The
    // store flipping to the requested name is the success signal — the
    // token only reports errors and metadata.
    for (let i = 0; i < 150; i++) {
      const current = await evaluate(CURRENT_SCRIPT_EXPR);
      if (current === name) {
        try { apiOutcome = await evaluate(`JSON.stringify(window.${token} || null)`).then(JSON.parse); } catch { apiOutcome = null; }
        await evaluate(`try { delete window.${token}; } catch (e) {}`).catch(() => {});
        return {
          success: true,
          requested: name,
          current,
          matched_via: 'pine_editor_api',
          version: apiOutcome && apiOutcome.version,
        };
      }
      try { apiOutcome = await evaluate(`JSON.stringify(window.${token} || null)`).then(JSON.parse); } catch { apiOutcome = null; }
      if (apiOutcome && apiOutcome.state === 'error') break;
      await new Promise(r => setTimeout(r, 100));
    }
    await evaluate(`try { delete window.${token}; } catch (e) {}`).catch(() => {});
    if (apiOutcome && apiOutcome.reason === 'not_found') {
      throw new Error(`Script "${name}" not found in your saved scripts. Available: ${(apiOutcome.names || []).join(', ')}`);
    }
    // Any other API failure (or a store that never flipped) falls through
    // to the picker as a last resort rather than failing outright.
  }

  // Open the script picker. A blocking modal (e.g. an unsaved-changes prompt)
  // or a lost editor focus can swallow the shortcut so the dialog never mounts
  // — the exact failure that used to abort the switch and push callers onto an
  // unsafe fallback. Dismiss blocking dialogs, (re)focus the editor, fire the
  // trusted Cmd/Ctrl+O shortcut, and poll; retry once (with the other
  // modifier) if the picker doesn't appear.
  let dialogReady = false;
  for (let attempt = 0; attempt < 2 && !dialogReady; attempt++) {
    // Non-destructive: clears menus/overlays but leaves an unsaved-changes
    // dialog blocked rather than discarding the user's draft.
    await dismissBlockingDialogs({ evaluate, discardUnsaved: false }).catch(() => {});

    // Activate + focus the Pine editor so the trusted Cmd/Ctrl+O below is
    // captured by TV's script-editor keybinding. ensurePineEditorOpen alone
    // does NOT give the editor input focus, and TV 3.2.0's Monaco has no bare
    // <textarea> (the focus target is `.inputarea`), so the previous
    // `querySelector('textarea').focus()` was a silent no-op — focus stayed
    // elsewhere and the shortcut was ignored. That was the real cause of
    // "picker did not appear". activateScriptEditorTab() is idempotent (safe
    // when the panel is already open — it won't toggle it closed); if focus is
    // still not on an input we click the editor element to place the caret.
    await evaluate(`(function() {
      try {
        var bwb = window.TradingView && window.TradingView.bottomWidgetBar;
        if (bwb && typeof bwb.activateScriptEditorTab === 'function') bwb.activateScriptEditorTab();
      } catch (e) {}
      var el = document.querySelector('.monaco-editor.pine-editor-monaco')
        || document.querySelector('.pine-editor-monaco')
        || document.querySelector('[class*="pine-editor"]');
      if (el) {
        var ia = el.querySelector('textarea, .inputarea');
        if (ia) ia.focus(); else el.click();
      }
    })()`);
    await new Promise(r => setTimeout(r, 200));

    // Fire the "Open script…" shortcut as a TRUSTED key event via the CDP
    // Input domain. A synthetic DOM KeyboardEvent (isTrusted:false) is ignored
    // by TV/Electron's keybinding service, so the picker never mounts — that
    // was the real cause of "picker did not appear". The shortcut is Cmd+O on
    // macOS and Ctrl+O elsewhere; try meta first, Ctrl on the retry so one
    // build of switchScript covers both platforms.
    // Fetch a FRESH client immediately before dispatching — do NOT cache it
    // across the earlier evaluate()/ensurePineEditorOpen()/dismiss() calls. A
    // cached client can be silently replaced by connection.js's liveness/
    // reconnect path, leaving a stale reference whose Input events never reach
    // the live page (evaluate() would still work via the new client, so the
    // poll below sees "no dialog"). ui_keyboard dispatches this same way.
    const mod = attempt === 0 ? 4 /* meta (⌘) */ : 2 /* ctrl */;
    const cdp = await getClient();
    await cdp.Input.dispatchKeyEvent({ type: 'keyDown', modifiers: mod, key: 'o', code: 'KeyO', windowsVirtualKeyCode: 79 });
    await cdp.Input.dispatchKeyEvent({ type: 'keyUp', modifiers: mod, key: 'o', code: 'KeyO', windowsVirtualKeyCode: 79 });

    // Poll for the picker dialog to mount with a CLIENT-side loop of plain
    // evaluate() checks. Do NOT use a page-side evaluateAsync setInterval
    // Promise here: while the "Open script" modal is mounting it can fail to
    // resolve/observe the element and returns false even though the picker is
    // actually open — the real reason switchScript reported "did not appear"
    // after successfully opening the dialog. A client-driven poll (same
    // pattern as the title-button poll below) reads the live DOM reliably.
    for (let i = 0; i < 40; i++) {
      if (await evaluate(`!!document.querySelector('[data-name="open-user-script-dialog"]')`)) {
        dialogReady = true;
        break;
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }
  if (!dialogReady) throw new Error('Open-script picker dialog did not appear after Ctrl+O (retried once, dismissed blocking dialogs).');

  // Type the name into the search box. React inputs ignore plain
  // `input.value = x` — use the native setter then dispatch 'input'.
  const escapedName = JSON.stringify(name);
  await evaluate(`(function() {
    var dialog = document.querySelector('[data-name="open-user-script-dialog"]');
    var input = dialog && (dialog.querySelector('input[role="searchbox"]') || dialog.querySelector('input'));
    if (!input) return;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${escapedName});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise(r => setTimeout(r, 400));

  // Find the row matching `name` and invoke its React onClick.
  // List rows are bare DIVs (no role/data-name); structure (TV 3.3.0) is
  //   <div>
  //     <div.itemRow-<hash>>
  //       <span.favorite-<hash> onClick>      ← favorite star, FIRST in DOM order
  //       <div.itemInfo-<hash> onClick>       ← the real "open script" handler
  //       <span.removeButton-<hash> onClick>  ← delete button
  //     </div>
  //   </div>
  // CSS-module hashes drift across TV releases (3.2.0 shipped
  // itemInfo-gisYB8vu, 3.3.0 shipped itemInfo-NICszPfu), so match on the
  // stable class PREFIX, never a full hashed name. The old exact-hash
  // selector missing silently routed clicks to the "first descendant with
  // a React onClick" fallback — which is the favorite star, so the click
  // "succeeded" while the editor binding never changed (the 2026-07/08
  // bind-stuck fault). The fallback below now also excludes the
  // favorite/remove buttons so it can never misfire that way again.
  // Match the title portion (text before "Version:") for exact equality
  // so "Foo" doesn't accidentally select "Foo v2".
  const clickResult = await evaluate(`(function() {
    var dialog = document.querySelector('[data-name="open-user-script-dialog"]');
    if (!dialog) return { error: 'dialog missing after search' };
    var listContainer = dialog.querySelector('div[class^="list-"]') || dialog.querySelector('div[class*=" list-"]');
    var itemsRoot = listContainer && listContainer.firstElementChild;
    var items = itemsRoot ? Array.prototype.slice.call(itemsRoot.children) : [];
    if (items.length === 0) return { error: 'no_results_in_picker', searched: ${escapedName} };

    function titlePart(text) {
      var idx = text.indexOf('Version:');
      return (idx >= 0 ? text.slice(0, idx) : text).trim();
    }

    var target = ${escapedName};
    var exact = null;
    var prefix = null;
    for (var i = 0; i < items.length; i++) {
      var t = items[i].textContent || '';
      if (titlePart(t) === target) { exact = items[i]; break; }
      if (!prefix && t.indexOf(target) === 0) prefix = items[i];
    }
    var match = exact || prefix;
    if (!match) {
      return {
        error: 'no_match',
        searched: target,
        results: items.slice(0, 10).map(function(el) { return titlePart(el.textContent || ''); }),
      };
    }

    var info = match.querySelector('[class*="itemInfo"]');
    if (!info) {
      // fallback: first descendant carrying a React onClick that is NOT the
      // favorite star or the remove/delete button — those also carry onClick
      // and the favorite star comes FIRST in DOM order, so an unfiltered
      // scan silently toggles the favorite instead of opening the script.
      var all = match.querySelectorAll('*');
      for (var j = 0; j < all.length; j++) {
        var el = all[j];
        var cls = (el.className || '').toString();
        if (/favorite|remove|delete/i.test(cls)) continue;
        var pk = Object.keys(el).find(function(k) { return k.indexOf('__reactProps$') === 0; });
        if (pk && el[pk] && typeof el[pk].onClick === 'function') { info = el; break; }
      }
    }
    if (!info) return { error: 'no_clickable_element_in_row' };

    var propKey = Object.keys(info).find(function(k) { return k.indexOf('__reactProps$') === 0; });
    var props = propKey ? info[propKey] : null;
    if (!props || typeof props.onClick !== 'function') return { error: 'no_react_onclick' };

    var ev = {
      preventDefault: function() {}, stopPropagation: function() {},
      isDefaultPrevented: function() { return false; },
      isPropagationStopped: function() { return false; },
      persist: function() {},
      currentTarget: info, target: info,
      nativeEvent: { type: 'click' }, type: 'click',
      button: 0, buttons: 1, bubbles: true, cancelable: true,
    };
    try { props.onClick(ev); }
    catch (e) { return { error: 'onclick_threw', detail: String(e) }; }
    return { ok: true, matched_via: exact ? 'exact_title' : 'prefix' };
  })()`);

  if (clickResult && clickResult.error) {
    // Close the dialog so the editor isn't left stuck open.
    await _closeOpenScriptDialog(evaluate);
    if (clickResult.error === 'no_match') {
      throw new Error(`Script "${name}" not found in picker. Available results (first 10): ${(clickResult.results || []).join(', ')}`);
    }
    if (clickResult.error === 'no_results_in_picker') {
      throw new Error(`Script "${name}" not found in picker (search returned 0 results). Check pine_list_scripts for available names.`);
    }
    throw new Error(`switchScript failed: ${clickResult.error}${clickResult.detail ? ' — ' + clickResult.detail : ''}`);
  }

  // Wait for the store binding to reflect the new script (TV updates it
  // after the load completes — Monaco setValue is sync, but the binding
  // goes through a redux dispatch).
  let currentName = null;
  for (let i = 0; i < 40; i++) {
    currentName = await evaluate(CURRENT_SCRIPT_EXPR);
    if (currentName === name) break;
    await new Promise(r => setTimeout(r, 50));
  }

  // Close picker regardless of outcome so the editor is usable.
  await _closeOpenScriptDialog(evaluate);

  if (currentName !== name) {
    throw new Error(
      `switchScript: clicked picker row but the editor is still bound to "${currentName}" (expected "${name}"). ` +
      `Nothing was written; retry or investigate with pine_get_source.`
    );
  }

  return {
    success: true,
    requested: name,
    current: currentName,
    matched_via: clickResult.matched_via,
  };
}

// Close the open-user-script-dialog by firing a real mouse-event
// sequence on its X button. ESC keydown is silently ignored by TV's
// picker; only mousedown+mouseup+click on [data-qa-id="close"] works.
async function _closeOpenScriptDialog(evaluate) {
  await evaluate(`(function() {
    var dialog = document.querySelector('[data-name="open-user-script-dialog"]');
    if (!dialog) return;
    var btn = dialog.querySelector('[data-qa-id="close"]');
    if (!btn) return;
    var r = btn.getBoundingClientRect();
    function fire(type) {
      btn.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window,
        clientX: r.x + r.width/2, clientY: r.y + r.height/2,
        button: 0, buttons: 1,
      }));
    }
    fire('mousedown'); fire('mouseup'); fire('click');
  })()`);
  await new Promise(r => setTimeout(r, 200));
}

// Open the Pine title-button menu and click an item (with optional submenu).
// Used by version_history and other menu-driven flows. Real MouseEvents
// (mousedown+mouseup+click) are required — TV's React tree ignores .click()
// on these dropdown items in current builds.
async function _pineMenuAction(label, subLabel, _deps) {
  const { evaluateAsync } = _resolve(_deps);
  const result = await evaluateAsync(`
    (function() {
      function mc(el) {
        ['mousedown','mouseup','click'].forEach(function(t) {
          el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
        });
      }
      function poll(fn, interval, timeout) {
        return new Promise(function(resolve, reject) {
          var elapsed = 0;
          var t = setInterval(function() {
            var r = fn();
            if (r !== null) { clearInterval(t); resolve(r); return; }
            elapsed += interval;
            if (elapsed >= timeout) { clearInterval(t); reject(new Error('poll timeout')); }
          }, interval);
        });
      }

      var btn = document.querySelector('[data-qa-id="pine-script-title-button"]');
      if (!btn) return Promise.resolve({ error: 'title button not found' });
      btn.click();

      var menuId = btn.getAttribute('aria-controls');
      return poll(function() {
        var menu = menuId && document.getElementById(menuId);
        if (!menu || menu.querySelectorAll('[role="menuitem"]').length === 0) return null;
        return menu;
      }, 50, 2000).then(function(menu) {
        var items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
        var label = ${JSON.stringify(label)};
        var target = items.find(function(el) {
          return el.getAttribute('aria-label') === label ||
                 (label === 'Create new' && el.getAttribute('aria-haspopup') === 'menu' && !el.getAttribute('aria-label'));
        });
        if (!target) return { error: 'menu item not found: ' + label, available: items.map(function(el) { return el.getAttribute('aria-label'); }) };

        if (!${JSON.stringify(subLabel || null)}) {
          mc(target);
          return { ok: true };
        }

        target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        var subId = target.getAttribute('aria-controls');

        return poll(function() {
          var submenu = subId && document.getElementById(subId);
          if (!submenu || submenu.querySelectorAll('[role="menuitem"]').length === 0) return null;
          return submenu;
        }, 50, 1000).then(function(submenu) {
          var sub = ${JSON.stringify((subLabel || '').toLowerCase())};
          var subTarget = Array.from(submenu.querySelectorAll('[role="menuitem"]')).find(function(el) {
            return (el.getAttribute('aria-label') || '').toLowerCase() === sub;
          });
          if (!subTarget) return { error: 'submenu item not found: ' + sub };
          mc(subTarget);
          return { ok: true };
        });
      }).catch(function(e) { return { error: e.message }; });
    })()
  `);
  if (result?.error) throw new Error(result.error);
}

// Resolve the currently open script's pine-facade {id, name, version}.
// Reads the editor title button's text, then matches it against the saved
// scripts list. When `strict: true` (the default for destructive flows
// like renameScript / deleteScript) the substring fallback is disabled —
// the title button text is authoritative for destructive operations and
// the previous fuzzy fallback could resolve "My Test" to the wrong
// script (e.g. "Test" or "My Test v2") when title-button text was
// truncated or stale.
async function _currentScriptInfo(_deps, { strict = true } = {}) {
  const { evaluateAsync } = _resolve(_deps);
  const result = await evaluateAsync(`
    (function() {
      var titleBtn = document.querySelector('[data-qa-id="pine-script-title-button"]');
      var currentName = titleBtn ? (titleBtn.querySelector('h2') || titleBtn).textContent.trim() : null;
      var strict = ${strict ? 'true' : 'false'};
      return fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(scripts) {
          if (!Array.isArray(scripts)) return { error: 'unexpected pine-facade response' };
          var match = null;
          var nameLower = (currentName || '').toLowerCase();
          for (var i = 0; i < scripts.length; i++) {
            var sn = (scripts[i].scriptName || '').toLowerCase();
            var st = (scripts[i].scriptTitle || '').toLowerCase();
            if (sn === nameLower || st === nameLower) { match = scripts[i]; break; }
          }
          if (!match && !strict) {
            for (var j = 0; j < scripts.length; j++) {
              var sn2 = (scripts[j].scriptName || '').toLowerCase();
              if (sn2.indexOf(nameLower) !== -1 || nameLower.indexOf(sn2) !== -1) { match = scripts[j]; break; }
            }
          }
          if (!match) return { error: 'Could not find current script in pine-facade (exact match required). Editor title: ' + currentName };
          return { id: match.scriptIdPart, name: match.scriptName || match.scriptTitle, version: match.version };
        })
        .catch(function(e) { return { error: e.message }; });
    })()
  `);
  if (result?.error) throw new Error(result.error);
  return result;
}

/**
 * Save the current Pine script as a new file via pine-facade REST API,
 * then reopen the new script so the editor reflects the new identity.
 * Without the reopen, subsequent pine_save would write back to the
 * previous script — not the saved-as copy.
 */
export async function saveAs({ name, overwrite = false, _deps }) {
  const { evaluateChecked, evaluateAsync } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  // evaluateChecked: a large editor buffer can exceed CDP's silent-truncation
  // threshold; without the checksum a cut-off source would be POSTed to the
  // cloud, persisting a corrupted copy.
  const source = await evaluateChecked(`
    (function() { var m = ${FIND_MONACO}; return m ? m.editor.getValue() : null; })()
  `, { label: 'pine_save_as_read' });
  if (!source) throw new Error('Could not read source from Monaco editor.');

  const copyName = name || 'Copy';
  // Default overwrite:false so "save as a copy" never silently replaces an
  // existing same-named cloud script. Caller must pass overwrite:true to replace.
  const result = await evaluateAsync(`
    (function() {
      var fd = new FormData();
      fd.append('source', ${JSON.stringify(source)});
      return fetch('https://pine-facade.tradingview.com/pine-facade/save/new?name=' + encodeURIComponent(${JSON.stringify(copyName)}) + '&allow_overwrite=${overwrite ? 'true' : 'false'}', {
        method: 'POST', credentials: 'include', body: fd,
      })
        .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
        .catch(function(e) { return { error: e.message }; });
    })()
  `);
  if (result?.error) throw new Error(result.error);
  if (result?.status >= 400) {
    const detail = JSON.stringify(result.data);
    throw new Error(
      overwrite
        ? 'pine-facade save/new failed: ' + detail
        : `pine-facade save/new failed (a script named "${copyName}" may already exist — pass overwrite:true to replace it): ${detail}`,
    );
  }

  const d = result?.data || {};
  // TV 3.2.0 changed the save/new response shape: identity moved from a
  // top-level scriptIdPart to result.metaInfo.id, formatted as
  // "Script$USER;<hash>@tv-scripting-101". Without unwrapping it, scriptId
  // falls back to null and the reopen below degrades to the unsafe
  // reopen-by-name path (can rebind a different same-named script) —
  // re-opening the data-loss window 07d8117 closed. Extract the bare
  // "USER;<hash>" form; keep the legacy top-level keys for older builds.
  let scriptId = d.scriptIdPart || d.id || d.script_id || null;
  if (!scriptId && d.result?.metaInfo?.id) {
    const m = String(d.result.metaInfo.id).match(/USER;[0-9a-fA-F]+/);
    if (m) scriptId = m[0];
  }

  // After save/new, the editor still points at the previous script; reopen
  // the new copy so subsequent pine_save writes back to the right identity.
  // Reopen by the freshly-saved id when available — reopening by name can
  // rebind to a DIFFERENT same-named script. Fall back to name only if the
  // save response carried no id. If the reopen fails, the save itself
  // succeeded — surface the partial success so callers can decide.
  let reopened = true;
  let reopenError = null;
  try {
    if (scriptId) await openScript({ id: scriptId, _deps });
    else await openScript({ name: copyName, _deps });
  } catch (err) {
    reopened = false;
    reopenError = err.message;
  }

  return {
    success: true, action: 'save_as', name: copyName, script_id: scriptId,
    reopened,
    ...(reopenError ? { reopen_error: reopenError, warning: `Saved as "${copyName}" but the editor still points at the original script. Subsequent pine_save will write back to the previous script — open "${copyName}" via pine_open to switch.` } : {}),
  };
}

/**
 * Rename the currently open Pine script via pine-facade REST API.
 */
export async function renameScript({ name, _deps }) {
  const { evaluateAsync } = _resolve(_deps);
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  const { id, name: oldName } = await _currentScriptInfo(_deps);
  const encoded = encodeURIComponent(id);

  const result = await evaluateAsync(`
    (function() {
      return fetch('https://pine-facade.tradingview.com/pine-facade/rename/' + ${JSON.stringify(encoded)} + '?name=' + encodeURIComponent(${JSON.stringify(name)}) + '&force=true', {
        method: 'POST', credentials: 'include',
      })
        .then(function(r) { return { status: r.status, ok: r.ok }; })
        .catch(function(e) { return { error: e.message }; });
    })()
  `);
  if (result?.error) throw new Error(result.error);
  if (!result?.ok) throw new Error('pine-facade rename failed with status ' + result?.status);

  return { success: true, action: 'renamed', old_name: oldName, name, script_id: id };
}

/**
 * Open TV's "Version history" dialog for the current script.
 * No way to navigate the history tree programmatically — this just opens
 * the dialog so the user can pick a revision.
 */
export async function versionHistory({ _deps } = {}) {
  const editorReady = await ensurePineEditorOpen({ _deps });
  if (!editorReady) throw new Error('Could not open Pine Editor.');

  await _pineMenuAction('Version history…', null, _deps);
  await new Promise(r => setTimeout(r, 500));

  return { success: true, action: 'version_history_opened' };
}

/**
 * Delete a saved Pine script by name via pine-facade REST API.
 * The Recently Used dropdown still shows the name until next TV reload.
 */
export async function deleteScript({ name, _deps }) {
  const { evaluateAsync } = _resolve(_deps);
  const list = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/list/?filter=saved', { credentials: 'include' })
      .then(function(r) { return r.json(); })
      .catch(function(e) { return { error: e.message }; })
  `);
  if (list?.error) throw new Error('Could not fetch script list: ' + list.error);
  if (!Array.isArray(list)) throw new Error('Unexpected pine-facade response');

  const target = name.toLowerCase();
  // Delete is destructive and irreversible. Exact match required; if missing,
  // fall back to substring ONLY when there is exactly one candidate. Multiple
  // substring matches → refuse and ask the caller to disambiguate. The fuzzy
  // single-hit fallback preserves convenience for "delete my one Strategy v2"
  // without risking deletion of an unrelated 'Strategy' / 'Old Strategy'.
  let match = list.find(s => (s.scriptName || '').toLowerCase() === target || (s.scriptTitle || '').toLowerCase() === target);
  if (!match) {
    const candidates = list.filter(s =>
      (s.scriptName || '').toLowerCase().includes(target) ||
      (s.scriptTitle || '').toLowerCase().includes(target)
    );
    if (candidates.length === 1) {
      match = candidates[0];
    } else if (candidates.length > 1) {
      const names = candidates.map(s => s.scriptName || s.scriptTitle).slice(0, 10).join(', ');
      throw new Error(
        `Ambiguous delete: "${name}" matches ${candidates.length} scripts (${names}). ` +
        `Pass the exact scriptName to disambiguate.`
      );
    }
  }
  if (!match) throw new Error(`Script "${name}" not found. Use pine_list_scripts to see available scripts.`);

  const id = match.scriptIdPart;
  const scriptName = match.scriptName || match.scriptTitle;

  const result = await evaluateAsync(`
    fetch('https://pine-facade.tradingview.com/pine-facade/delete/' + encodeURIComponent(${JSON.stringify(id)}), {
      method: 'POST', credentials: 'include',
    }).then(function(r) { return { status: r.status, ok: r.ok }; })
      .catch(function(e) { return { error: e.message }; })
  `);

  if (result?.error) throw new Error('pine-facade delete failed: ' + result.error);
  if (!result?.ok) throw new Error('pine-facade delete returned status ' + result?.status);

  return {
    success: true,
    action: 'deleted',
    name: scriptName,
    script_id: id,
    note: 'Script removed from TV cloud. Recently Used list clears on next TV session reload.',
  };
}
