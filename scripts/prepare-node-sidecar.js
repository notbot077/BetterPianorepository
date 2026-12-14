const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

let targetTriple = '';
try {
  const rustcInfo = execSync('rustc -vV', { encoding: 'utf8' });
  const match = rustcInfo.match(/host:\s*(\S+)/);
  if (match && match[1]) {
    targetTriple = match[1];
  }
} catch (err) {
  console.error('Błąd: Nie znaleziono komendy rustc. Upewnij się, że Rust jest zainstalowany.');
  process.exit(1);
}

const ext = process.platform === 'win32' ? '.exe' : '';
const destDir = path.join(__dirname, '..', 'src-tauri', 'binaries');
const destFile = path.join(destDir, `node-${targetTriple}${ext}`);

fs.mkdirSync(destDir, { recursive: true });

if (fs.existsSync(destFile)) {
  console.log(`Node sidecar już istnieje: ${destFile}`);
} else {
  fs.copyFileSync(process.execPath, destFile);
  console.log(`Skopiowano Node sidecar do: ${destFile}`);
}
