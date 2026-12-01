const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const projectRoot = path.resolve(__dirname, '..');
const script = path.join(projectRoot, 'scripts/pack-android-release.cjs');
const aar = path.join(projectRoot, 'src/uni_modules/portable-pet-overlay/utssdk/app-android/libs/EasyFloat-2.0.4.aar');
for (const fail of [false, true]) test(`pack stages one native dependency and restores original config after ${fail ? 'failure' : 'success'}`, { skip: !fs.existsSync(aar) }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-native-'));
  try {
    const configFile = path.join(root, 'src/uni_modules/portable-pet-overlay/utssdk/app-android/config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.mkdirSync(path.join(path.dirname(configFile), 'libs'));
    fs.copyFileSync(aar, path.join(path.dirname(configFile), 'libs/EasyFloat-2.0.4.aar'));
    fs.writeFileSync(path.join(root, 'src/manifest.json'), JSON.stringify({ packagename: 'test.mobile' }));
    const original = '{"dependencies":["com.github.princekin-f:EasyFloat:2.0.4","other:dependency:1"]}\n';
    fs.writeFileSync(configFile, original);
    const fake = path.join(root, 'cli.cjs');
    fs.writeFileSync(fake, `#!/usr/bin/env node\nconst fs=require('node:fs'),path=require('node:path');const c=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--config')+1],'utf8'));const n=JSON.parse(fs.readFileSync(path.join(c.project,'src/uni_modules/portable-pet-overlay/utssdk/app-android/config.json'),'utf8'));fs.writeFileSync(path.join(c.project,'observed.json'),JSON.stringify({custom:c.iscustom,safe:c.safemode,package:c.android.packagename,deps:n.dependencies}));console.log(${JSON.stringify(fail ? '打包失败' : '打包成功')});process.exit(${fail ? 1 : 0});\n`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [script, '--safe-cloud-cert', '--custom-base', '--package-name', 'test.mobile.controltest', '--project', root], { env: { ...process.env, HBUILDERX_CLI: fake }, encoding: 'utf8' });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'observed.json'), 'utf8')), { custom: true, safe: false, package: 'test.mobile.controltest', deps: ['other:dependency:1'] });
    assert.equal(fs.readFileSync(configFile, 'utf8'), original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
