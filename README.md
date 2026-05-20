# bt-zip-deploy

[![npm version](https://img.shields.io/npm/v/bt-zip-deploy.svg)](https://www.npmjs.com/package/bt-zip-deploy)
[![npm downloads](https://img.shields.io/npm/dm/bt-zip-deploy.svg)](https://www.npmjs.com/package/bt-zip-deploy)
[![license](https://img.shields.io/npm/l/bt-zip-deploy.svg)](https://github.com/yourusername/bt-zip-deploy/blob/main/LICENSE)
[![node version](https://img.shields.io/node/v/bt-zip-deploy.svg)](https://www.npmjs.com/package/bt-zip-deploy)

通过宝塔面板 API 部署本地目录：先打包成 zip，上传到远端目录，再解压覆盖。

## 安装

作为开发者依赖安装到项目中：

```bash
npm install --save-dev bt-zip-deploy
# 或
yarn add --dev bt-zip-deploy
# 或
pnpm add -D bt-zip-deploy
```

也可以全局安装：

```bash
npm install -g bt-zip-deploy
```

## 用法

### 命令行直接使用

```bash
export BT_KEY="你的宝塔 API 密钥"

bt-zip-deploy ./site-demo \
  --panel http://43.153.184.11:8888 \
  --remote /www/wwwroot/example.com
```

### 在 package.json scripts 中使用

在项目的 `package.json` 中添加脚本：

```json
{
  "scripts": {
    "deploy": "bt-zip-deploy ./dist --panel http://你的宝塔地址:8888 --remote /www/wwwroot/example.com"
  }
}
```

然后运行：

```bash
BT_KEY="你的密钥" npm run deploy
```

## 功能说明

脚本会执行：

1. 本地压缩指定目录的内容（不包含外层目录名）
2. 上传 `.bt-zip-deploy-时间戳.zip` 到远端目录
3. 调用宝塔 `/files?action=UnZip` 解压到远端目录，已有同名文件由宝塔解压逻辑直接覆盖
4. 删除远端临时 zip 包

## Dry Run（预演）

只查看计划，不连接宝塔、不上传、不解压：

```bash
bt-zip-deploy ./site-demo \
  --panel http://43.153.184.11:8888 \
  --remote /www/wwwroot/example.com \
  --dry-run
```

`--dry-run` 会显示本次 zip 中包含的文件、原始大小、压缩后大小和目标目录。

## 过程报告

脚本默认输出每一步报告，包括：

- 打包了多少文件
- 本地来源和远端目标
- 上传的远端 zip 路径
- 是否完成解压
- 是否删除远端临时 zip
- 是否删除本地临时 zip

过程报告默认使用中文输出；在终端里会自动给不同状态加颜色。设置 `NO_COLOR=1` 或传 `--color never` 可以关闭颜色。

如果想在真实部署时也列出所有文件，加 `--report-files`：

```bash
bt-zip-deploy ./site-demo \
  --panel http://43.153.184.11:8888 \
  --remote /www/wwwroot/example.com \
  --report-files
```

注意：宝塔的 `UnZip` 接口不会返回逐文件覆盖结果，所以脚本能报告"zip 中包含哪些文件"和"解压接口是否成功"，不能报告宝塔内部逐个覆盖了哪些远端文件。

## 参数

| 参数 | 说明 |
|------|------|
| `source` | 本地待上传目录（位置参数） |
| `--panel` | 宝塔面板地址，例如 `http://1.2.3.4:8888` |
| `--remote` | 远端站点目录，必须是绝对路径，例如 `/www/wwwroot/example.com` |
| `--key-env` | 读取密钥的环境变量名，默认 `BT_KEY` |
| `--key` | 直接传密钥，不推荐写进 shell 历史 |
| `--timeout` | HTTP 请求超时时间，默认 120 秒 |
| `--keep-zip` | 保留远端 zip 包 |
| `--keep-local-zip` | 保留本地生成的 zip 包 |
| `--no-create-dir` | 不预先调用 `CreateDir` |
| `--dry-run` | 只显示计划，不调用宝塔 API |
| `--report-files` | 真实部署时也列出 zip 中的所有文件 |
| `--color` | 控制过程报告颜色，可选 `auto`/`always`/`never`，默认 `auto` |

## 默认忽略目录/文件

默认忽略：`.git`、`node_modules`、`.DS_Store`、`.idea`、`.vscode`、`__pycache__`。

## 许可证

MIT
