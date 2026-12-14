const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const source = process.argv[2];
if (!source) {
  console.error('Usage: node scripts/migrate-legacy-db.js "C:\\path\\to\\mutualelite.db"');
  process.exit(2);
}
const resolvedSource = path.resolve(source);
if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isFile()) {
  console.error('The source database file does not exist.');
  process.exit(2);
}
const base = process.platform === 'win32' ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
  : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
  : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
const destination = process.env.MUTUALELITE_DB_PATH || path.join(base, 'LastownUnifiedPOS', 'mutualelite.db');
fs.mkdirSync(path.dirname(destination), { recursive: true });
if (fs.existsSync(destination)) {
  console.error(`Destination already exists; refusing to overwrite: ${destination}`);
  process.exit(3);
}
fs.copyFileSync(resolvedSource, destination);
for (const suffix of ['-wal', '-shm']) {
  if (fs.existsSync(resolvedSource + suffix)) fs.copyFileSync(resolvedSource + suffix, destination + suffix);
}
console.log(`Database migrated to: ${destination}`);
console.log('Keep the original database and a separate backup until the new POS has been verified.');
