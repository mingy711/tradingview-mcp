/**
 * Smoke tests — src/core/pine.js.
 * analyze() and check() pure logic already unit-tested via pine_helpers.
 * These cover the remaining Monaco/DOM-dependent async exports.
 */
import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCdpMocks, resetCdpMocks, cleanupConnection, fakeCdpClient } from '../helpers/mock-cdp.js';
import * as pine from '../../src/core/pine.js';

/**
 * Content-aware evaluate() mock for the TV 3.3.0 expression set. Keys on
 * distinctive substrings of the injected page expressions instead of call
 * ordinals, so inserting a new probe into a flow doesn't break every
 * downstream test. `overrides` entries win over the built-in defaults and
 * are checked in insertion order; values may be functions (expr, state).
 */
function tvEvaluateMock(overrides = {}) {
  const state = { studiesCall: 0, currentScriptCall: 0 };
  return async (expr) => {
    const e = String(expr);
    for (const [key, val] of Object.entries(overrides)) {
      if (e.includes(key)) return typeof val === 'function' ? val(e, state) : val;
    }
    if (e.includes('pine-editor-dialog') && e.includes('offsetParent')) return true;  // editor-open probe
    if (e.includes('extractIfNeeded')) return true;                                    // Monaco available
    if (e.includes('editorBaseLayoutContainer-dialog-') && e.includes('_placement')) return false; // no zombie dialog
    if (e.includes('navigator.platform')) return 'MacIntel';
    return undefined;
  };
}

describe('core/pine.js — smoke', () => {
  afterEach(() => resetCdpMocks());
  after(cleanupConnection);

  it('test_ensurePineEditorOpen_smoke_alreadyOpen', async () => {
    installCdpMocks({ evaluate: async () => true });
    assert.equal(await pine.ensurePineEditorOpen(), true);
  });

  it('test_ensurePineEditorOpen_smoke_opens', async () => {
    let call = 0;
    installCdpMocks({
      evaluate: async () => {
        call++;
        if (call === 1) return false;   // initial Monaco check — not open
        if (call <= 3) return undefined; // activate tab + click button
        return true;                     // first poll succeeds
      },
    });
    assert.equal(await pine.ensurePineEditorOpen(), true);
  });

  it.todo('test_ensurePineEditorOpen_smoke_timeout', () => {
    // Timeout path polls 50 × 200ms = 10s — too slow for smoke.
    // Flagged for a real integration test.
  });

  it('test_getSource_smoke', async () => {
    // ensurePineEditorOpen uses evaluate (→true); getValue now goes through
    // evaluateChecked (truncation-guarded), mocked to return the source.
    installCdpMocks({
      evaluate: async () => true,
      evaluateChecked: async () => '//@version=6\nindicator("test")\nplot(close)',
    });
    const r = await pine.getSource();
    assert.equal(r.success, true);
    assert.equal(r.line_count, 3);
    assert.ok(r.char_count > 0);
  });

  it('test_setSource_smoke', async () => {
    // pine_set_source now uses a setTimeout-poll architecture (A.7 KarmicP fix
    // for hangs on large scripts). The mocked evaluate returns 'done' for the
    // status poll on the second call.
    let callIdx = 0;
    installCdpMocks({
      evaluate: async () => {
        callIdx++;
        if (callIdx === 1) return undefined; // initial setTimeout-wrap
        return 'done'; // poll status
      },
    });
    const r = await pine.setSource({ source: 'line1\nline2' });
    assert.equal(r.success, true);
    assert.equal(r.lines_set, 2);
  });

  it('test_compile_smoke_buttonFound', async () => {
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: tvEvaluateMock({ 'add-script-to-chart': 'Save and add to chart' }),
    });
    const r = await pine.compile();
    assert.equal(r.success, true);
    assert.equal(r.button_clicked, 'Save and add to chart');
  });

  it('test_compile_smoke_keyboardFallback', async () => {
    const client = fakeCdpClient();
    installCdpMocks({
      getClient: async () => client,
      evaluate: tvEvaluateMock({ 'add-script-to-chart': null }),
    });
    const r = await pine.compile();
    assert.equal(r.button_clicked, 'keyboard_shortcut');
    // macOS: the fallback must dispatch ⌘Enter (modifiers 4), not Ctrl.
    assert.ok(client.log.some(e => e.key === 'Enter' && e.modifiers === 4),
      'expected Meta-modifier Enter dispatch');
  });

  it('test_getErrors_smoke', async () => {
    let call = 0;
    installCdpMocks({
      evaluate: async () => (++call <= 2 ? true : [
        { line: 3, column: 5, message: 'Undeclared identifier', severity: 8 },
      ]),
    });
    const r = await pine.getErrors();
    assert.equal(r.success, true);
    assert.equal(r.has_errors, true);
    assert.equal(r.error_count, 1);
  });

  it('test_save_smoke', async () => {
    // TV 3.3.0 path: save() clicks [data-qa-id="pine-script-save-button"] in
    // the live container and verifies the label flips "Save" → "Saved".
    // Content-aware mock (not call ordinals): SAVE_STATE_EXPR is recognized
    // by its 'hasSaveButton' payload key, the click expr by the qa id.
    let clicked = false;
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: async (expr) => {
        const e = String(expr);
        if (e.includes('hasSaveButton')) {
          return { container: true, hasSaveButton: true, saveLabel: clicked ? 'Saved' : 'Save', version: clicked ? 40 : 39 };
        }
        if (e.includes('pine-script-save-button')) { clicked = true; return true; }
        if (e.includes('pine-editor-dialog') || e.includes('extractIfNeeded')) return true; // editor-open probes
        return false;  // no save-name dialog
      },
    });
    const r = await pine.save();
    assert.equal(r.success, true);
    assert.equal(r.action, 'save_button_clicked');
    assert.equal(r.verified, true);
    assert.equal(r.version_before, 39);
    assert.equal(r.version_after, 40);
  });

  it('test_save_smoke_unverified_warns', async () => {
    // Save button exists but never flips to "Saved" → success:false + warning
    // instead of the old fire-and-forget success. Poll is 25 × 400ms; the
    // mock keeps saveLabel at "Save" throughout.
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: async (expr) => {
        const e = String(expr);
        if (e.includes('hasSaveButton')) {
          return { container: true, hasSaveButton: true, saveLabel: 'Save', version: 39 };
        }
        if (e.includes('pine-script-save-button')) return true;
        if (e.includes('pine-editor-dialog') || e.includes('extractIfNeeded')) return true;
        return false;
      },
    });
    const r = await pine.save();
    assert.equal(r.success, false);
    assert.equal(r.verified, false);
    assert.match(r.warning, /did not verify/);
  });

  it('test_getConsole_smoke', async () => {
    let call = 0;
    installCdpMocks({
      evaluate: async () => (++call <= 2 ? true : [
        { timestamp: '12:00:00', type: 'info', message: 'compiled' },
      ]),
    });
    const r = await pine.getConsole();
    assert.equal(r.success, true);
    assert.equal(r.entry_count, 1);
  });

  it('test_smartCompile_smoke', async () => {
    installCdpMocks({
      evaluate: tvEvaluateMock({
        'getAllStudies': (e, s) => (++s.studiesCall === 1
          ? [{ id: 's1', name: 'RSI' }]
          : [{ id: 's1', name: 'RSI' }, { id: 's2', name: 'My Strategy' }]),
        'nameButton': 'My Strategy',            // CURRENT_SCRIPT_EXPR (pine_title)
        'updateScriptOnChart': null,            // store-API dispatch unavailable → DOM path
        'getModelMarkers': [],                  // errors
        'add-script-to-chart': 'Add to chart',  // DOM click
      }),
    });
    const r = await pine.smartCompile();
    assert.equal(r.success, true);
    assert.equal(r.button_clicked, 'Add to chart');
    assert.equal(r.has_errors, false);
    assert.equal(r.study_added, true);
    assert.equal(r.pine_title, 'My Strategy');
    assert.equal(r.matched_study.id, 's2');
  });

  it('test_smartCompile_smoke_store_api_dispatch', async () => {
    // TV 3.3.0 store path: addScriptOnChart fires via the editor test API —
    // no DOM button involved, works in the button-less docked placement.
    installCdpMocks({
      evaluate: tvEvaluateMock({
        'getAllStudies': (e, s) => (++s.studiesCall === 1
          ? [{ id: 's1', name: 'RSI' }]
          : [{ id: 's1', name: 'RSI' }, { id: 's2', name: 'My Strategy' }]),
        'nameButton': 'My Strategy',
        'updateScriptOnChart': 'api:addScriptOnChart',
        'getModelMarkers': [],
      }),
    });
    const r = await pine.smartCompile();
    assert.equal(r.button_clicked, 'api:addScriptOnChart');
    assert.equal(r.study_added, true);
  });

  it('test_smartCompile_smoke_rejects_unrelated_concurrent_add', async () => {
    // PasanteAdmin honest-success: a NEW study appeared but its name
    // doesn't match the Pine editor title — must NOT report study_added.
    installCdpMocks({
      evaluate: tvEvaluateMock({
        'getAllStudies': (e, s) => (++s.studiesCall === 1
          ? [{ id: 's1', name: 'RSI' }]
          // After: My Strategy did NOT land; user added MACD concurrently
          : [{ id: 's1', name: 'RSI' }, { id: 's3', name: 'MACD' }]),
        'nameButton': 'My Strategy',
        'updateScriptOnChart': null,
        'getModelMarkers': [],
        'add-script-to-chart': 'Add to chart',
      }),
    });
    const r = await pine.smartCompile();
    assert.equal(r.study_added, false, 'mismatched study name must not count as study_added');
    assert.equal(r.matched_study, null);
    assert.equal(r.new_studies.length, 1, 'new_studies still surfaced for caller inspection');
    assert.equal(r.new_studies[0].name, 'MACD');
  });

  it('test_smartCompile_smoke_no_new_studies', async () => {
    installCdpMocks({
      evaluate: tvEvaluateMock({
        'getAllStudies': [{ id: 's1', name: 'RSI' }],  // identical before/after — no diff
        'nameButton': 'My Strategy',
        'updateScriptOnChart': null,
        'getModelMarkers': [],
        'add-script-to-chart': 'Update on chart',      // existing study updated
      }),
    });
    const r = await pine.smartCompile();
    assert.equal(r.study_added, false);
    assert.deepEqual(r.new_studies, []);
  });

  it('test_newScript_smoke', async () => {
    installCdpMocks({ evaluate: async () => true });
    const r = await pine.newScript({ type: 'strategy' });
    assert.equal(r.success, true);
    assert.equal(r.type, 'strategy');
    assert.equal(r.action, 'new_script_created');
  });

  it('test_openScript_smoke', async () => {
    installCdpMocks({
      evaluate: async () => true,                   // ensurePineEditorOpen
      evaluateAsync: async () => ({ success: true, name: 'My Script', id: 'id_1', lines: 20 }),
    });
    const r = await pine.openScript({ name: 'My Script' });
    assert.equal(r.success, true);
    assert.equal(r.name, 'My Script');
    assert.equal(r.lines, 20);
  });

  it('test_listScripts_smoke', async () => {
    installCdpMocks({
      evaluateAsync: async () => ({
        scripts: [
          { id: 'id_1', name: 'Script A', title: 'Script A', version: 1, modified: null },
          { id: 'id_2', name: 'Script B', title: 'Script B', version: 3, modified: null },
        ],
      }),
    });
    const r = await pine.listScripts();
    assert.equal(r.success, true);
    assert.equal(r.count, 2);
    assert.equal(r.scripts[0].name, 'Script A');
  });

  // ── B.16 saveAs ────────────────────────────────────────────────────
  it('test_saveAs_smoke', async () => {
    let asyncIdx = 0;
    installCdpMocks({
      evaluate: async () => true,                              // ensurePineEditorOpen checks
      evaluateChecked: async () => 'indicator("test")\nplot(close)', // editor.getValue()
      // evaluateAsync sequence: save/new POST → openScript(by id) fetch chain
      evaluateAsync: async () => {
        asyncIdx++;
        if (asyncIdx === 1) return { status: 200, data: { scriptIdPart: 'new-id', name: 'My Copy' } };
        return { success: true, name: 'My Copy', id: 'new-id', lines: 2 };
      },
    });
    const r = await pine.saveAs({ name: 'My Copy' });
    assert.equal(r.success, true);
    assert.equal(r.action, 'save_as');
    assert.equal(r.name, 'My Copy');
    assert.equal(r.script_id, 'new-id');
    assert.equal(r.reopened, true);
  });

  // Regression: when openScript fails after save/new, saveAs used to swallow
  // the error and falsely report success — leaving the editor pointed at the
  // previous script so subsequent pine_save would clobber the wrong script.
  it('test_saveAs_smoke_surfaces_reopen_failure', async () => {
    let asyncIdx = 0;
    installCdpMocks({
      evaluate: async () => true,
      evaluateChecked: async () => 'indicator("test")\nplot(close)',
      evaluateAsync: async () => {
        asyncIdx++;
        if (asyncIdx === 1) return { status: 200, data: { scriptIdPart: 'new-id', name: 'My Copy' } };
        // openScript fails on the next call (list/get throws)
        throw new Error('openScript: dropdown not found');
      },
    });
    const r = await pine.saveAs({ name: 'My Copy' });
    assert.equal(r.success, true);
    assert.equal(r.action, 'save_as');
    assert.equal(r.reopened, false);
    assert.match(r.reopen_error, /dropdown not found/);
    assert.match(r.warning, /editor still points at the original script/);
  });

  it('test_saveAs_smoke_throws_on_save_failure', async () => {
    installCdpMocks({
      evaluate: async () => true,
      evaluateChecked: async () => 'source-code',
      evaluateAsync: async () => ({ status: 500, data: { error: 'server err' } }),
    });
    await assert.rejects(
      pine.saveAs({ name: 'Foo' }),
      /pine-facade save\/new failed/,
    );
  });

  // ── B.16 renameScript ─────────────────────────────────────────────
  it('test_renameScript_smoke', async () => {
    let asyncIdx = 0;
    installCdpMocks({
      evaluate: async () => true,  // ensurePineEditorOpen
      evaluateAsync: async () => {
        asyncIdx++;
        if (asyncIdx === 1) return { id: 'sid-1', name: 'Old', version: 2 }; // _currentScriptInfo
        return { status: 200, ok: true };                                     // rename
      },
    });
    const r = await pine.renameScript({ name: 'New Name' });
    assert.equal(r.success, true);
    assert.equal(r.action, 'renamed');
    assert.equal(r.old_name, 'Old');
    assert.equal(r.name, 'New Name');
    assert.equal(r.script_id, 'sid-1');
  });

  it('test_renameScript_smoke_throws_on_rename_failure', async () => {
    let asyncIdx = 0;
    installCdpMocks({
      evaluate: async () => true,
      evaluateAsync: async () => {
        asyncIdx++;
        if (asyncIdx === 1) return { id: 'sid-1', name: 'Old', version: 1 };
        return { status: 403, ok: false };
      },
    });
    await assert.rejects(
      pine.renameScript({ name: 'Forbidden' }),
      /pine-facade rename failed/,
    );
  });

  // ── B.16 versionHistory ───────────────────────────────────────────
  it('test_versionHistory_smoke', async () => {
    installCdpMocks({
      evaluate: async () => true,                          // ensurePineEditorOpen
      evaluateAsync: async () => ({ ok: true }),           // _pineMenuAction
    });
    const r = await pine.versionHistory();
    assert.equal(r.success, true);
    assert.equal(r.action, 'version_history_opened');
  });

  // ── B.16 deleteScript ─────────────────────────────────────────────
  it('test_deleteScript_smoke', async () => {
    let asyncIdx = 0;
    installCdpMocks({
      evaluateAsync: async () => {
        asyncIdx++;
        if (asyncIdx === 1) {
          // pine-facade list
          return [
            { scriptIdPart: 'sid-99', scriptName: 'doomed-script', scriptTitle: 'doomed-script' },
          ];
        }
        // delete call
        return { status: 200, ok: true };
      },
    });
    const r = await pine.deleteScript({ name: 'doomed-script' });
    assert.equal(r.success, true);
    assert.equal(r.action, 'deleted');
    assert.equal(r.script_id, 'sid-99');
  });

  it('test_deleteScript_smoke_throws_on_not_found', async () => {
    installCdpMocks({
      evaluateAsync: async () => [],   // empty list
    });
    await assert.rejects(
      pine.deleteScript({ name: 'nonexistent' }),
      /not found/,
    );
  });

  // ── B.17 switchScript (Cmd/Ctrl+O picker path) ────────────────────
  // getClient() is resolved first (mock with fakeCdpClient) — the Cmd/Ctrl+O
  // shortcut is dispatched as a TRUSTED cdp.Input.dispatchKeyEvent, so it does
  // NOT consume an evaluate() index.
  // evaluate() call sequence:
  //  1. ensurePineEditorOpen → PINE_EDITOR_DIALOG_PRESENT
  //  2. ensurePineEditorOpen → MONACO_PINE_EDITOR_AVAILABLE
  //  3. currentBefore (title button text)
  //  --- if short-circuit, return here ---
  //  --- picker-open retry loop (up to 2 attempts), per attempt: ---
  //  4. dismissBlockingDialogs (returns array/undefined; result unused)
  //  5. activate + focus the Pine editor (returns undefined)
  //     [Cmd/Ctrl+O via cdp.Input.dispatchKeyEvent — not an evaluate() call]
  //  6. poll for picker dialog → true/false (loop exits when true)
  //  --- after picker is open: ---
  //  7. set search input value (returns undefined)
  //  8. find + click matching row → { ok: true, matched_via: 'exact_title'|'prefix' } or { error }
  //  9..N. poll for title-button text to match (early-exit when match)
  //  N+1. close dialog (returns undefined)
  it('test_switchScript_smoke_short_circuits_when_already_active', async () => {
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: tvEvaluateMock({
        'nameButton': 'My Strategy',             // CURRENT_SCRIPT_EXPR (matches)
      }),
    });
    const r = await pine.switchScript({ name: 'My Strategy' });
    assert.equal(r.success, true);
    assert.equal(r.shortCircuited, true);
    assert.equal(r.current, 'My Strategy');
  });

  it('test_switchScript_smoke_throws_when_picker_does_not_open', async () => {
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: tvEvaluateMock({
        'searchbox': undefined,
        'itemInfo': undefined,
        'nameButton': 'Different',               // currentBefore (not target)
        'pine-facade/list': 'no_test_api',       // API kick unavailable → picker path
        'open-user-script-dialog': false,        // picker never mounts
      }),
    });
    await assert.rejects(
      pine.switchScript({ name: 'My Strategy' }),
      /picker dialog did not appear/,
    );
  });

  it('test_switchScript_smoke_completes_via_react_onclick', async () => {
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: tvEvaluateMock({
        'searchbox': undefined,                                       // set search input
        'itemInfo': { ok: true, matched_via: 'exact_title' },         // React onClick on row
        'data-qa-id="close"': undefined,                              // close picker
        'nameButton': (e, s) => (++s.currentScriptCall === 1 ? 'Different' : 'My Strategy'),
        'pine-facade/list': 'no_test_api',                            // API kick unavailable
        'open-user-script-dialog': true,                              // picker mounts
      }),
    });
    const r = await pine.switchScript({ name: 'My Strategy' });
    assert.equal(r.success, true);
    assert.equal(r.current, 'My Strategy');
    assert.equal(r.matched_via, 'exact_title');
  });

  it('test_switchScript_smoke_throws_when_script_not_in_picker', async () => {
    installCdpMocks({
      getClient: async () => fakeCdpClient(),
      evaluate: tvEvaluateMock({
        'searchbox': undefined,
        'itemInfo': { error: 'no_match', searched: 'Missing', results: ['Foo', 'Bar'] },
        'data-qa-id="close"': undefined,
        'nameButton': 'Different',
        'pine-facade/list': 'no_test_api',
        'open-user-script-dialog': true,
      }),
    });
    await assert.rejects(
      pine.switchScript({ name: 'Missing' }),
      /not found in picker.*Foo, Bar/,
    );
  });
});
