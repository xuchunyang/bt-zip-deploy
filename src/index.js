#!/usr/bin/env node
import yazl from 'yazl';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import os from 'os';

const DEFAULT_IGNORES = new Set([
  '.DS_Store',
  '.git',
  '.idea',
  '.vscode',
  '__pycache__',
  'node_modules',
]);

const COLORS = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

const STATUS_COLOR_MAP = {
  计划: 'cyan',
  文件: 'gray',
  成功: 'green',
  跳过: 'yellow',
  信息: 'blue',
  预演: 'magenta',
  错误: 'red',
};

class BtZipDeployError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BtZipDeployError';
  }
}

function colorize(text, color, enabled = true) {
  if (!enabled) return text;
  return `${COLORS[color]}${text}${COLORS.reset}`;
}

class Report {
  constructor(color = true) {
    this.color = color;
  }

  add(status, message) {
    const label = `[${status}]`;
    const colorName = STATUS_COLOR_MAP[status] || 'white';
    const coloredLabel = this.color ? colorize(label, colorName) : label;
    console.log(`${coloredLabel} ${message}`);
  }
}

class BtPanelClient {
  constructor(panelUrl, apiKey, timeout = 120000) {
    this.panelUrl = panelUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeout = timeout;
  }

  _sign() {
    const requestTime = String(Math.floor(Date.now() / 1000));
    const keyMd5 = crypto.createHash('md5').update(this.apiKey).digest('hex');
    const requestToken = crypto.createHash('md5').update(requestTime + keyMd5).digest('hex');
    return {
      request_time: requestTime,
      request_token: requestToken,
    };
  }

  async postForm(pathname, fields) {
    const data = { ...this._sign(), ...fields };
    const body = new URLSearchParams(data).toString();

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(this.panelUrl + pathname, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new BtZipDeployError(`HTTP ${response.status}: ${await response.text()}`);
      }

      return await response.json();
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new BtZipDeployError('Request timeout');
      }
      throw new BtZipDeployError(`Request failed: ${error.message}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async postMultipart(pathname, fields, fileField, filePath) {
    const data = { ...this._sign(), ...fields };
    const boundary = '----BtZipDeploy' + crypto.randomBytes(16).toString('hex');
    const chunks = [];

    for (const [name, value] of Object.entries(data)) {
      chunks.push(`--${boundary}\r\n`);
      chunks.push(`Content-Disposition: form-data; name="${name}"\r\n\r\n`);
      chunks.push(String(value));
      chunks.push('\r\n');
    }

    const fileName = path.basename(filePath);
    const fileContent = await fsp.readFile(filePath);
    chunks.push(`--${boundary}\r\n`);
    chunks.push(`Content-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\n`);
    chunks.push('Content-Type: application/octet-stream\r\n\r\n');
    chunks.push(fileContent);
    chunks.push('\r\n');
    chunks.push(`--${boundary}--\r\n`);

    const body = Buffer.concat(chunks.map(c => typeof c === 'string' ? Buffer.from(c) : c));

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(this.panelUrl + pathname, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new BtZipDeployError(`HTTP ${response.status}: ${await response.text()}`);
      }

      return await response.json();
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new BtZipDeployError('Request timeout');
      }
      throw new BtZipDeployError(`Request failed: ${error.message}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function shouldSkip(parts) {
  return parts.some((part) => DEFAULT_IGNORES.has(part));
}

function formatBytes(size) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = size;
  for (const unit of units) {
    if (value < 1024 || unit === units.at(-1)) {
      if (unit === 'B') {
        return `${Math.floor(value)} ${unit}`;
      }
      return `${value.toFixed(1)} ${unit}`;
    }
    value /= 1024;
  }
}

async function collectFiles(sourceDir) {
  const sourceDirAbs = path.resolve(sourceDir);

  try {
    const stat = await fsp.stat(sourceDirAbs);
    if (!stat.isDirectory()) {
      throw new BtZipDeployError(`Local source is not a directory: ${sourceDirAbs}`);
    }
  } catch {
    throw new BtZipDeployError(`Local source is not a directory: ${sourceDirAbs}`);
  }

  const files = [];

  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(sourceDirAbs, fullPath);
      const parts = relativePath.split(path.sep);

      if (shouldSkip(parts)) {
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fsp.stat(fullPath);
        files.push([fullPath, relativePath.split(path.sep).join('/'), stat.size]);
      }
    }
  }

  await walk(sourceDirAbs);

  if (files.length === 0) {
    throw new BtZipDeployError(`No files to deploy in: ${sourceDirAbs}`);
  }

  return [sourceDirAbs, files];
}

async function makeTempFile(prefix, postfix) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const filePath = path.join(tmpDir, `temp${postfix}`);
  return {
    path: filePath,
    cleanup: async () => {
      try {
        await fsp.unlink(filePath);
        await fsp.rmdir(tmpDir);
      } catch {}
    }
  };
}

async function makeZip(sourceDir) {
  const [sourceDirAbs, files] = await collectFiles(sourceDir);
  const tmpFile = await makeTempFile('bt-zip-deploy-', '.zip');

  const zipFile = new yazl.ZipFile();
  const stream = fs.createWriteStream(tmpFile.path);

  zipFile.outputStream.pipe(stream);

  for (const [filePath, archiveName] of files) {
    zipFile.addFile(filePath, archiveName);
  }

  zipFile.end();

  await new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  return [tmpFile, files];
}

function ensureOk(result, action) {
  if (typeof result === 'object' && result !== null && result.status === false) {
    throw new BtZipDeployError(`${action} failed: ${result.msg || JSON.stringify(result)}`);
  }
  return result;
}

function useColor(mode) {
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  if (process.env.NO_COLOR) return false;
  return process.stdout.isTTY;
}

function parseArgs(argv) {
  const args = {
    _: [],
    panel: null,
    remote: null,
    key: null,
    keyEnv: 'BT_KEY',
    timeout: 120,
    keepZip: false,
    keepLocalZip: false,
    noCreateDir: false,
    dryRun: false,
    reportFiles: false,
    color: 'auto',
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--version') {
      console.log('1.0.0');
      process.exit(0);
    } else if (arg === '--panel') {
      args.panel = argv[++i];
    } else if (arg === '--remote') {
      args.remote = argv[++i];
    } else if (arg === '--key') {
      args.key = argv[++i];
    } else if (arg === '--key-env') {
      args.keyEnv = argv[++i];
    } else if (arg === '--timeout') {
      args.timeout = parseInt(argv[++i], 10);
    } else if (arg === '--keep-zip') {
      args.keepZip = true;
    } else if (arg === '--keep-local-zip') {
      args.keepLocalZip = true;
    } else if (arg === '--no-create-dir') {
      args.noCreateDir = true;
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--report-files') {
      args.reportFiles = true;
    } else if (arg === '--color') {
      args.color = argv[++i];
    } else if (!arg.startsWith('-')) {
      args._.push(arg);
    }
  }

  args.source = args._[0];
  return args;
}

function showHelp() {
  console.log(`
bt-zip-deploy <source> [options]

通过宝塔 API 部署本地目录：先打包成 zip，上传到远端目录，再解压覆盖。

参数:
  source                  要部署的本地目录

选项:
  --panel <url>           宝塔面板地址，例如 http://1.2.3.4:8888 (必需)
  --remote <path>         远端目标目录，例如 /www/wwwroot/example.com (必需)
  --key <api-key>         宝塔 API 密钥；更推荐使用 --key-env 从环境变量读取
  --key-env <name>        保存宝塔 API 密钥的环境变量名，默认 BT_KEY
  --timeout <seconds>     HTTP 请求超时时间，默认 120 秒
  --keep-zip              保留远端上传后的临时 zip 包
  --keep-local-zip        保留本地生成的临时 zip 包
  --no-create-dir         上传前不调用 CreateDir 创建远端目录
  --dry-run               只显示部署计划，不连接宝塔、不上传、不解压
  --report-files          真实部署时也列出 zip 中包含的所有文件
  --color <mode>          输出颜色模式：auto 自动、always 总是启用、never 禁用，默认 auto
  -h, --help              显示此帮助信息
  --version               显示版本号

示例:
  bt-zip-deploy ./site-demo --panel http://1.2.3.4:8888 --remote /www/wwwroot/example.com --dry-run
  BT_KEY=your-api-key bt-zip-deploy ./site-demo --panel http://1.2.3.4:8888 --remote /www/wwwroot/example.com --report-files
`);
}

async function deploy(args) {
  const colorEnabled = useColor(args.color);
  const report = new Report(colorEnabled);

  const apiKey = args.key || process.env[args.keyEnv];
  if (!apiKey && !args.dryRun) {
    throw new BtZipDeployError(`缺少宝塔 API 密钥。请设置环境变量 ${args.keyEnv}，或传入 --key。`);
  }

  const remoteDir = args.remote.replace(/\/+$/, '');
  if (!remoteDir.startsWith('/')) {
    throw new BtZipDeployError('远端目录必须是绝对路径，例如 /www/wwwroot/example.com');
  }

  const [archivePath, files] = await makeZip(args.source);
  const archiveName = `.bt-zip-deploy-${Math.floor(Date.now() / 1000)}.zip`;
  const remoteZip = `${remoteDir}/${archiveName}`;
  const client = !args.dryRun ? new BtPanelClient(args.panel, apiKey, args.timeout * 1000) : null;
  const totalSize = files.reduce((sum, [_path, _name, size]) => sum + size, 0);
  const archiveSize = (await fsp.stat(archivePath.path)).size;

  try {
    report.add(
      '计划',
      `${args.dryRun ? '预演部署' : '准备部署'} ${files.length} 个文件` +
        `（压缩前 ${formatBytes(totalSize)}，压缩后 ${formatBytes(archiveSize)}）`
    );
    report.add('计划', `本地目录：${path.resolve(args.source)}`);
    report.add('计划', `远端目录：${remoteDir}`);
    report.add('计划', '远端同名文件会被宝塔解压逻辑直接覆盖');

    if (args.reportFiles || args.dryRun) {
      for (const [_path, archiveNameInZip, size] of files) {
        report.add('文件', `${archiveNameInZip}（${formatBytes(size)}）`);
      }
    }

    if (args.dryRun) {
      report.add('预演', '已跳过创建目录、上传、解压和远端临时压缩包清理');
      return;
    }

    if (!args.noCreateDir) {
      const result = await client.postForm('/files?action=CreateDir', { path: remoteDir });
      if (typeof result === 'object' && result !== null && result.status === false) {
        const msg = String(result.msg || '');
        if (!msg.includes('存在') && !msg.toLowerCase().includes('exist')) {
          throw new BtZipDeployError(`创建远端目录失败：${msg || JSON.stringify(result)}`);
        }
      }
      report.add('成功', `已确认远端目录存在：${remoteDir}`);
    } else {
      report.add('跳过', '已跳过远端目录创建');
    }

    const uploadFields = {
      f_path: remoteDir,
      f_name: archiveName,
      f_size: String(archiveSize),
      f_start: '0',
    };
    const uploadResult = await client.postMultipart('/files?action=upload', uploadFields, 'blob', archivePath.path);
    ensureOk(uploadResult, 'Upload');
    report.add('成功', `已上传压缩包：${remoteZip}`);

    const unzipFields = {
      sfile: remoteZip,
      dfile: remoteDir,
      type: 'zip',
      password: 'undefined',
      coding: 'UTF-8',
    };
    const unzipResult = await client.postForm('/files?action=UnZip', unzipFields);
    ensureOk(unzipResult, 'UnZip');
    report.add('成功', `已解压到远端目录：${remoteDir}`);
    report.add('信息', '宝塔 UnZip 接口不返回逐文件覆盖明细');

    if (!args.keepZip) {
      const deleteResult = await client.postForm('/files?action=DeleteFile', { path: remoteZip });
      ensureOk(deleteResult, 'Delete archive');
      report.add('成功', '已删除远端临时压缩包');
    } else {
      report.add('跳过', `已保留远端压缩包：${remoteZip}`);
    }
  } finally {
    if (args.keepLocalZip) {
      report.add('跳过', `已保留本地临时压缩包：${archivePath.path}`);
    } else {
      await archivePath.cleanup();
      report.add('成功', '已删除本地临时压缩包');
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    showHelp();
    process.exit(0);
  }

  if (!args.source) {
    console.error('错误：缺少 source 参数');
    showHelp();
    process.exit(1);
  }

  if (!args.panel) {
    console.error('错误：缺少 --panel 参数');
    showHelp();
    process.exit(1);
  }

  if (!args.remote) {
    console.error('错误：缺少 --remote 参数');
    showHelp();
    process.exit(1);
  }

  try {
    await deploy(args);
  } catch (error) {
    const colorEnabled = useColor(args.color || 'auto');
    const label = colorEnabled ? colorize('[错误]', 'red') : '[错误]';
    console.error(`${label} ${error.message}`);
    process.exit(1);
  }
}

main();