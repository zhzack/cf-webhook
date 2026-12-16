import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const srcPath = path.join(root, 'scripts', 'forward.mjs');
const dstPath = path.join(root, 'server', 'forwardScript.ts');

const content = fs.readFileSync(srcPath, 'utf8');
const tsOutput = `// Auto-generated from scripts/forward.mjs by scripts/sync-cli.mjs\nexport const forwardScript = ${JSON.stringify(content)};\n`;
fs.writeFileSync(dstPath, tsOutput, 'utf8');
console.log(`Synced ${srcPath} -> ${dstPath} (${content.length} bytes)`);
