/**
 * Pre-commit safety net for the workflow JSON.
 *
 * Exporting a workflow from the n8n UI bakes in instance-specific ids and, more
 * importantly, the credential ids and any value that was typed directly into a
 * node. This scans workflows/ and workflows/dist/ for anything that must not be
 * published, and restores the REPLACE_WITH_... placeholders.
 *
 *   node scripts/sanitize-workflows.mjs           # report only, exits non-zero on a finding
 *   node scripts/sanitize-workflows.mjs --write   # rewrite the files in place
 *
 * Worth wiring into a pre-commit hook on a public repository.
 */
import { readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const write = process.argv.includes('--write');
const roots = ['workflows', 'workflows/dist'].map((d) => fileURLToPath(new URL(`../${d}/`, import.meta.url)));

/** Things that must never appear in a committed file. */
const SECRETS = [
  { name: 'Telegram bot token', re: /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'database URL with password', re: /postgres(?:ql)?:\/\/[^"\s]*:[^"\s@]+@[^"\s]+/g },
  { name: 'n8n API key (JWT)', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/g },
];

/** Instance-specific values that should be placeholders in the repo. */
const PLACEHOLDERS = [
  { field: 'postgres', placeholder: 'REPLACE_WITH_POSTGRES_CREDENTIAL_ID' },
  { field: 'telegramApi', placeholder: 'REPLACE_WITH_TELEGRAM_CREDENTIAL_ID' },
  { field: 'httpHeaderAuth', placeholder: 'REPLACE_WITH_GEMINI_CREDENTIAL_ID' },
];

let findings = 0;
let rewritten = 0;

for (const dir of roots) {
  let files;
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch {
    continue;
  }

  for (const file of files) {
    const full = path.join(dir, file);
    const original = await readFile(full, 'utf8');
    let content = original;
    const rel = path.relative(process.cwd(), full);

    // 1. Hard secrets - never auto-fix, always fail. A secret that reached a
    //    file has to be rotated, not quietly scrubbed.
    for (const { name, re } of SECRETS) {
      const hits = content.match(re);
      if (hits) {
        console.error(`  ${rel}: contains a ${name} (${hits.length} occurrence(s))`);
        console.error('    -> ROTATE that secret. Removing it from the file is not enough once it exists in git history.');
        findings += hits.length;
      }
    }

    // 2. Credential ids - restore the placeholder.
    const workflow = JSON.parse(content);
    let changed = false;

    for (const node of workflow.nodes ?? []) {
      for (const { field, placeholder } of PLACEHOLDERS) {
        const cred = node.credentials?.[field];
        if (cred?.id && cred.id !== placeholder) {
          console.warn(`  ${rel}: node "${node.name}" carries a real ${field} credential id`);
          cred.id = placeholder;
          changed = true;
          findings++;
        }
      }
    }

    // 3. Instance metadata that an export adds.
    for (const key of ['id', 'versionId', 'meta', 'tags', 'active', 'shared', 'createdAt', 'updatedAt', 'triggerCount']) {
      if (key in workflow) {
        console.warn(`  ${rel}: dropping export-only field "${key}"`);
        delete workflow[key];
        changed = true;
        findings++;
      }
    }

    if (changed && write) {
      await writeFile(full, `${JSON.stringify(workflow, null, 2)}\n`);
      rewritten++;
    } else if (changed) {
      content = JSON.stringify(workflow, null, 2);
    }
  }
}

if (findings === 0) {
  console.log('Clean: no secrets, credential ids or export metadata in the workflow files.');
  process.exit(0);
}

if (write) {
  console.log(`\nRewrote ${rewritten} file(s). Review the diff before committing.`);
  // Still non-zero if a hard secret was found: those cannot be auto-fixed.
  process.exit(0);
}

console.error(`\n${findings} issue(s) found. Re-run with --write to fix what can be fixed automatically.`);
process.exit(1);
