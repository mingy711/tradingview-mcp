import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/pine-deploy.js';

export function registerPineDeployTools(server) {
  server.tool(
    'pine_deploy',
    'PREFERRED PATH for deploying Pine Script from a file on disk (source is never embedded in the call). Deletes the old study from the chart, saves the script, clicks Add to chart, verifies exactly one instance is running the just-saved version, then saves the layout so a reload keeps it. success:false names the failed_step. Pass expect_script to refuse to write unless the editor is bound to that saved script. Pass clean_match="" to leave existing instances alone (this also skips the verification and layout save).',
    {
      pine_path: z.string().describe('Absolute path to a .pine file on disk'),
      clean_match: z.string().optional().describe('Title substring (case-insensitive) of prior chart studies to remove BEFORE deploy. Omit to auto-derive from indicator()/strategy() title; pass "" to skip pre-clean entirely.'),
      expect_script: z.string().optional().describe('Exact saved-script name the editor must be bound to. On mismatch nothing is changed.'),
    },
    async ({ pine_path, clean_match, expect_script }) => {
      try {
        // empty string from caller = explicit opt-out; null = auto-derive
        const cleanMatch = clean_match === '' ? null : clean_match;
        return jsonResult(await core.deployScript({ pinePath: pine_path, cleanMatch, expectScript: expect_script }));
      } catch (err) {
        return jsonResult({ success: false, error: err.message }, true);
      }
    }
  );
}
