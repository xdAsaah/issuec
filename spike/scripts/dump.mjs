// 辅助脚本：把 issue 列表压成便于人工标注的紧凑视图。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA = join(__dirname, '..', 'data');

const issues = JSON.parse(readFileSync(join(DATA, 'issues.json'), 'utf8'));
const comments = JSON.parse(readFileSync(join(DATA, 'comments.json'), 'utf8'));

const args = process.argv.slice(2);
const width = Number(args[0] || 260);

for (const i of issues) {
  const body = (i.body || '').replace(/\r?\n/g, ' ⏎ ').replace(/\s+/g, ' ');
  const brief = body.slice(0, width);
  const cs = (comments[i.number] || []).map((c) => `${c.author}: ${(c.body || '').replace(/\s+/g, ' ').slice(0, 80)}`);
  console.log(`\n#${i.number} [${i.labels.join(',') || '-'}] ${i.title}`);
  console.log(`  ${brief}${body.length > width ? '…' : ''}`);
  if (cs.length) console.log(`  💬 ${cs.join(' || ')}`);
}
