// Official HBuilderX CLI: installable Android app, safe mode, personal or account cloud certificate.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const projectIndex = process.argv.indexOf('--project');
if (projectIndex >= 0 && !process.argv[projectIndex + 1]) throw new Error('--project 缺少项目目录');
const project = projectIndex >= 0 ? path.resolve(process.argv[projectIndex + 1]) : path.resolve(__dirname, '..');
const cloudCertificate = process.argv.includes('--safe-cloud-cert');
const customBase = process.argv.includes('--custom-base');
const packageIndex = process.argv.indexOf('--package-name');
const packageOverride = packageIndex >= 0 ? process.argv[packageIndex + 1] : undefined;
if (packageIndex >= 0 && (!customBase || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(packageOverride || ''))) throw new Error('--package-name 仅用于自定义基座且必须是合法包名');
const signingPath = path.join(project, '.android-signing.local.json');
const cli = process.env.HBUILDERX_CLI || '/Applications/HBuilderX.app/Contents/MacOS/cli';
let temporary;
let nativeConfigRestore;
let secrets = [];
const redact = value => {
  let output = (value || '').replace(/([?&]token=)[^\s&"<>)]*/gi, '$1[REDACTED]');
  for (const secret of secrets) output = output.split(secret).join('[REDACTED]');
  return output;
};

function restoreNativeConfig() {
  if (!nativeConfigRestore) return;
  const { file, original, staged } = nativeConfigRestore;
  const current = fs.readFileSync(file, 'utf8');
  if (current === staged) fs.writeFileSync(file, original);
  else if (current !== original) console.error('原生依赖配置在打包期间被修改，已保留当前内容，请手动核对 EasyFloat 依赖。');
  nativeConfigRestore = undefined;
}

async function main() {
try {
  if (!fs.existsSync(cli)) throw new Error('找不到 HBuilderX CLI，请用 HBUILDERX_CLI 指定路径。');
  let signing, certfile;
  if (!cloudCertificate) {
    if (!fs.existsSync(signingPath)) throw new Error('请先在 .android-signing.local.json 配置个人证书。');
    signing = JSON.parse(fs.readFileSync(signingPath, 'utf8'));
    secrets = [signing.certpassword, signing.storepassword].filter(value => typeof value === 'string' && value.length);
    for (const field of ['certfile', 'certalias', 'certpassword', 'storepassword']) {
      if (typeof signing[field] !== 'string' || !signing[field].length) {
        throw new Error(`请在 .android-signing.local.json 填写 ${field}。`);
      }
    }
    certfile = path.resolve(project, signing.certfile);
    if (!fs.statSync(certfile).isFile()) throw new Error('个人证书路径不是文件。');
  }
  const manifest = fs.readFileSync(path.join(project, 'src/manifest.json'), 'utf8');
  // HBuilderX validates icon paths from the CLI project root before compiling src/.
  const iconSource = path.join(project, 'src/static/app-icons');
  if (fs.existsSync(iconSource)) fs.cpSync(iconSource, path.join(project, 'static/app-icons'), { recursive: true });
  const sourcePackage = manifest.match(/"packagename"\s*:\s*"([^"]+)"/)?.[1];
  const packagename = packageOverride || sourcePackage;
  if (!packagename) throw new Error('manifest.json 未配置 Android 包名。');
  const config = {
    project, platform: 'android', iscustom: customBase, safemode: !customBase,
    isconfusion: false, splashads: false, rpads: false, unimpads: false,
    android: cloudCertificate ? { packagename, androidpacktype: '3' } : {
      packagename, androidpacktype: '0', certfile,
      certalias: signing.certalias,
      certpassword: signing.certpassword,
      storepassword: signing.storepassword,
    },
  };
  // Local UTS compilation needs this verified AAR. Never upload it together with the same Maven dependency.
  const nativeConfig = path.join(project, 'src/uni_modules/portable-pet-overlay/utssdk/app-android/config.json');
  const nativeAar = path.join(path.dirname(nativeConfig), 'libs/EasyFloat-2.0.4.aar');
  if (fs.existsSync(nativeAar)) {
    const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(nativeAar)).digest('hex');
    if (digest !== 'ca3f8612ec64081cad9d637f7604c221e958be3d4d7f3b0b831220025a512602') throw new Error('EasyFloat 本机 AAR 摘要不一致，拒绝打包');
    const original = fs.readFileSync(nativeConfig, 'utf8');
    const value = JSON.parse(original);
    const dependency = 'com.github.princekin-f:EasyFloat:2.0.4';
    if (value.dependencies?.includes(dependency)) {
      value.dependencies = value.dependencies.filter(item => item !== dependency);
      const staged = JSON.stringify(value, null, 2) + '\n';
      nativeConfigRestore = { file: nativeConfig, original, staged };
      fs.writeFileSync(nativeConfig, staged);
      console.log('本次使用校验后的本机 EasyFloat AAR，已排除重复 Maven 依赖；结束后恢复配置。');
    }
  }
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'callphone-safe-pack-'));
  const configPath = path.join(temporary, 'configure.json');
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  console.log(`开始 Android ${customBase ? '自定义调试基座普通打包' : '安装包安心打包'}，使用${cloudCertificate ? '账号云端证书' : '个人证书'}。`);
  const child = spawn(cli, ['pack', '--config', configPath], { cwd: project, stdio: ['ignore', 'pipe', 'pipe'] });
  let incomplete = false;
  let success = false;
  const readers = [];
  for (const stream of [child.stdout, child.stderr]) {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    reader.on('line', line => {
      console.log(redact(line));
      if (/已成功提交到云端/.test(line)) restoreNativeConfig();
      incomplete ||= /请稍后重试|请安装后再试|打包失败|编译失败|未登录|请先登录|打包参数校验失败|正在安装|下载失败|不能为空|转为.*(普通|传统)|不支持安心/.test(line);
      success ||= /打包成功(?!后)|打包完成|(?:下载地址|下载链接|下载连接)\s*[:：]\s*https?:\/\//.test(line);
    });
    readers.push(reader);
  }
  const stop = () => child.kill('SIGTERM');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let status;
  try {
    status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    for (const reader of readers) reader.close();
  }
  process.exitCode = status === 0 && success && !incomplete ? 0 : 1;
  if (process.exitCode) console.error(`未确认${cloudCertificate ? '云端证书' : '个人证书'}安心打包成功，请处理上述提示后重试。`);
} catch (error) {
  console.error(redact(error.message));
  process.exitCode = 1;
} finally {
  restoreNativeConfig();
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
}
}
main();
