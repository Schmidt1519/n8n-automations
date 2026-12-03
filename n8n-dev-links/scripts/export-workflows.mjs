// Export the Dev Links workflows from the running n8n container into workflows/,
// stripped of anything specific to this n8n instance so they're safe to commit.
//
//   node scripts/export-workflows.mjs
//
// Then review with `git diff` and commit.
//
// What gets sanitized (the same shape as the committed files):
//   - Only name, nodes, connections and settings are kept (no IDs, pinData, staticData, tags, owner).
//   - Credentials keep their name and lose their ID, so importers pick their own.
//   - settings.errorWorkflow is dropped (it's set by hand after import, see README).
//   - Instance-specific values become the placeholders listed in the README:
//       YOUR_NOTION_DATABASE_ID, YOUR_TELEGRAM_CHAT_ID,
//       YOUR_DEV_LINKS_WORKFLOW_ID, YOUR_SYNC_WORKFLOW_ID
//     They're read from the export itself, so no real values live in this script.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTAINER = process.env.N8N_CONTAINER || 'dev-links-n8n';
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows');
const TMP = '/tmp/dev-links-export.json';

// n8n workflow name -> file in workflows/
const FILES = {
  'Dev Links': 'dev-links.json',
  'Dev Links – Sync Category Buttons': 'sync-category-buttons.json',
  'Dev Links – Error Alert': 'error-alert.json',
};

const docker = (...args) =>
  execFileSync('docker', ['exec', CONTAINER, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

docker('n8n', 'export:workflow', '--all', `--output=${TMP}`);
const all = JSON.parse(docker('cat', TMP));
docker('rm', '-f', TMP);

const byName = Object.fromEntries(all.filter((w) => !w.isArchived).map((w) => [w.name, w]));
for (const name of Object.keys(FILES)) {
  if (!byName[name]) throw new Error(`Workflow "${name}" not found in n8n. Was it renamed?`);
}

// Find the instance-specific values by where they appear, not by hardcoding them.
const replacements = new Map(); // real value -> placeholder
replacements.set(byName['Dev Links'].id, 'YOUR_DEV_LINKS_WORKFLOW_ID');
replacements.set(byName['Dev Links – Sync Category Buttons'].id, 'YOUR_SYNC_WORKFLOW_ID');

for (const name of Object.keys(FILES)) {
  for (const node of byName[name].nodes) {
    const p = node.parameters || {};
    const chat = p.chatId;
    if (node.type === 'n8n-nodes-base.telegram' && chat != null && !String(chat).startsWith('=')) {
      replacements.set(String(chat), 'YOUR_TELEGRAM_CHAT_ID');
    }
    const db = p.databaseId?.value;
    if (node.type === 'n8n-nodes-base.notion' && db) {
      replacements.set(db, 'YOUR_NOTION_DATABASE_ID');
      replacements.set(db.replace(/-/g, ''), 'YOUR_NOTION_DATABASE_ID');
    }
    const url = String(p.url || '').match(/api\.notion\.com\/v1\/databases\/([0-9a-f-]{32,36})/i);
    if (url) {
      replacements.set(url[1], 'YOUR_NOTION_DATABASE_ID');
      replacements.set(url[1].replace(/-/g, ''), 'YOUR_NOTION_DATABASE_ID');
    }
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

for (const [name, file] of Object.entries(FILES)) {
  const wf = byName[name];

  const nodes = wf.nodes.map((node) => {
    const n = structuredClone(node);
    if (n.credentials) {
      for (const key of Object.keys(n.credentials)) n.credentials[key] = { name: n.credentials[key].name };
    }
    // Resource locators holding an instance-specific ID (Notion database, sub-workflow):
    // drop cached names/URLs and point at the placeholder by ID.
    for (const value of Object.values(n.parameters || {})) {
      if (value && typeof value === 'object' && value.__rl && replacements.has(String(value.value))) {
        delete value.cachedResultName;
        delete value.cachedResultUrl;
        if (value.mode === 'list') value.mode = 'id';
      }
    }
    return n;
  });

  const { errorWorkflow, ...settings } = wf.settings || {};
  let json = JSON.stringify({ name: wf.name, nodes, connections: wf.connections, settings }, null, 2);

  // Longest values first so a dashless ID never partially matches a dashed one.
  for (const [real, placeholder] of [...replacements].sort((a, b) => b[0].length - a[0].length)) {
    json = json.replace(new RegExp(escapeRe(real), 'g'), placeholder);
  }

  for (const [real, placeholder] of replacements) {
    if (json.includes(real)) throw new Error(`${file}: the real ${placeholder} value is still present`);
  }

  writeFileSync(join(OUT_DIR, file), json + '\n');
  console.log(`wrote workflows/${file}`);
}
