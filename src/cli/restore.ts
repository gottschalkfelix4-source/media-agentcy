import path from 'node:path';
import { restore } from '../db/backups.js';

if (process.argv[3] !== '--offline') throw Error('Bot zuerst stoppen. Aufruf: node dist/cli/restore.js daily-JJJJ-MM-TT.db --offline');
await restore(path.resolve(process.env.DATA_DIR || './data', 'media-agentcy.db'), process.argv[2]);
console.log('Datenbank wiederhergestellt. Vorherige Version liegt unter backups/.');
