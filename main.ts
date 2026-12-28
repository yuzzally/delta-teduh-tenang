// Sandbox entrypoint for Delta Teduh Tenang (predicted-options-all-week-01).
// The grader sandbox has no network and no secrets; this program only copies
// the bind receipt PREDICTED.json from the repository root (/bot) to
// /output/PREDICTED.json, byte for byte. Live trading runs outside the
// sandbox from node/bot.mjs on the entrant's own machine.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
