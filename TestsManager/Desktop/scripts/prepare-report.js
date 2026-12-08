// Stages the production dependencies of the Playwright HTML report runner
// (TestsManager/python/report: @playwright/test) so the installed app writes reports
// without npm on the user's machine. Packaged as resources/python/report/node_modules.
const fs = require('fs');
const path = require('path');
const { paths, run } = require('./lib');

const staging = paths.reportStaging;
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(staging, { recursive: true });

for (const file of ['package.json', 'package-lock.json']) {
    const src = path.join(paths.reportRunnerDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(staging, file));
}

run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], staging);
if (!fs.existsSync(path.join(staging, 'node_modules', '@playwright', 'test', 'package.json'))) {
    throw new Error(`@playwright/test was not installed into ${staging}.`);
}
console.log(`\nHTML report runner dependencies staged in ${staging}`);
