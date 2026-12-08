// Builds everything the desktop app consumes, using each project's own scripts:
//   1. Backend  -> Backend/dist            (npm run build)
//   2. Frontend -> Frontend/dist/...       (npm run build)
//   3. AiService -> AiService/dist         (npm run build)
//   4. Backend production node_modules     (staging/backend)
//   5. AiService production node_modules   (staging/aiservice, incl. the Copilot runtime package)
//      Report runner node_modules          (staging/report: @playwright/test for HTML reports)
//   6. Portable node.exe                   (resources/node)
//   7. Check the Python resources          (../python -> resources/python: install.bat, thoth_visual.py, ...)
// Packaging itself is done by electron-builder (see "pack"/"dist" scripts).
const fs = require('fs');
const path = require('path');
const { paths, run } = require('./lib');

function buildProject(dir) {
    if (!fs.existsSync(path.join(dir, 'node_modules'))) {
        run('npm', ['install', '--no-audit', '--no-fund'], dir);
    }
    run('npm', ['run', 'build'], dir);
}

buildProject(paths.backendDir);
buildProject(paths.frontendDir);
buildProject(paths.aiServiceDir);
run(process.execPath, [path.join(__dirname, 'prepare-backend.js')], paths.desktopDir);
run(process.execPath, [path.join(__dirname, 'prepare-ai.js')], paths.desktopDir);
run(process.execPath, [path.join(__dirname, 'prepare-report.js')], paths.desktopDir);
run(process.execPath, [path.join(__dirname, 'prepare-node.js')], paths.desktopDir);

const pythonDir = path.resolve(paths.desktopDir, '..', 'python');
const missing = ['install.bat', 'run-test.bat', 'requirements.txt', 'thoth_visual.py', 'thoth_report.py', 'thoth_conftest.py', 'thoth_pytest.ini', 'report/run-report.js', 'report/runner.js', 'report/mapping.js']
    .filter(name => !fs.existsSync(path.join(pythonDir, name)));
if (missing.length) {
    throw new Error(`Python resources missing in ${pythonDir}: ${missing.join(', ')}`);
}

console.log('\nAll desktop inputs are built.');
