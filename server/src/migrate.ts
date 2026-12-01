import { db } from './db.js';

const [batch, files] = (await db.migrate.latest()) as [number, string[]];
console.log(files.length ? `migrated batch ${batch}: ${files.join(', ')}` : 'schema up to date');
await db.destroy();
