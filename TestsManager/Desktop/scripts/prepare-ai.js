// Stages a production-only copy of the AI service's node_modules for packaging,
// without touching AiService/node_modules (which keeps its dev dependencies).
// npm installs only this platform's optional Copilot runtime package
// (@microsoft/copilot-sdk-win32-x64 on Windows x64), so nothing is downloaded at runtime.
const fs = require('fs');
const path = require('path');
const { paths, run } = require('./lib');

const staging = paths.aiStaging;
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

for (const file of ['package.json', 'package-lock.json']) {
    const src = path.join(paths.aiServiceDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(staging, file));
}

run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], staging);

const runtimePackage = `@microsoft/copilot-sdk-${process.platform}-${process.arch}`;
if (!fs.existsSync(path.join(staging, 'node_modules', ...runtimePackage.split('/'), 'package.json'))) {
    throw new Error(`The Copilot runtime package ${runtimePackage} was not installed into ${staging}.`);
}
console.log(`\nAI service production dependencies (incl. ${runtimePackage}) staged in ${staging}`);
