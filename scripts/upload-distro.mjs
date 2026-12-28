#!/usr/bin/env node
/**
 * 将 .erofs / .ext4 镜像上传到你的 Private Vercel Blob Store (unkernel_wasm)
 *
 * 用法：
 *   1. 先在 Vercel 把 Blob Store 关联到项目，然后本地执行：
 *      vercel link && vercel env pull .env.local
 *   2. 上传官方预编译镜像（自动下载并上传）：
 *      pnpm upload:distro alpine
 *      pnpm upload:distro debian
 *   3. 或上传本地文件：
 *      pnpm upload:distro ./path/to/alpine.erofs
 */
import fs from 'node:fs';
import path from 'node:path';
import { put } from '@vercel/blob';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function getUnkernelVersion() {
  const pkgPath = path.resolve('node_modules/unkernel/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main() {
  loadEnvFile(path.resolve('.env.local'));
  loadEnvFile(path.resolve('.env'));

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    console.error('错误：未找到 BLOB_READ_WRITE_TOKEN 环境变量。');
    console.error('请先在 Vercel 点击 "Connect to Project"，然后在项目目录运行：');
    console.error('  vercel link && vercel env pull .env.local');
    process.exit(1);
  }

  const target = process.argv[2];
  if (!target) {
    console.error('用法：pnpm upload:distro <alpine|debian|本地镜像路径>');
    process.exit(1);
  }

  let body;
  let remotePath;
  let totalBytes = 0;

  if (/^[a-z0-9]+$/i.test(target) && !fs.existsSync(target)) {
    // 按名称从对应版本的官方 Release 下载
    const version = getUnkernelVersion();
    const fileName = `${target}.erofs`;
    const downloadUrl = `https://github.com/pithings/unkernel/releases/download/v${version}/${fileName}`;
    console.log(`正在从官方 Release 下载 ${fileName} (v${version})...`);
    console.log(`  URL: ${downloadUrl}`);

    const res = await fetch(downloadUrl);
    if (!res.ok) {
      throw new Error(`下载失败: HTTP ${res.status} ${res.statusText}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    body = Buffer.from(arrayBuffer);
    totalBytes = body.byteLength;
    remotePath = `distros/${fileName}`;
    console.log(`下载完成: ${formatMiB(totalBytes)}`);
  } else {
    // 上传本地镜像文件
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) {
      throw new Error(`未找到本地文件: ${resolved}`);
    }
    const fileName = path.basename(resolved);
    if (!/\.(erofs|ext4)$/i.test(fileName)) {
      throw new Error(`仅支持 .erofs 或 .ext4 文件，收到: ${fileName}`);
    }
    body = fs.readFileSync(resolved);
    totalBytes = body.byteLength;
    remotePath = `distros/${fileName}`;
    console.log(`读取本地文件: ${resolved} (${formatMiB(totalBytes)})`);
  }

  console.log(`正在上传至 Private Vercel Blob: ${remotePath} ...`);
  const blob = await put(remotePath, body, {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    multipart: totalBytes > 5 * 1024 * 1024,
    contentType: 'application/octet-stream',
  });

  console.log('上传成功!');
  console.log(`  pathname: ${blob.pathname}`);
  console.log(`  size:     ${formatMiB(totalBytes)}`);
  console.log(`  url:      ${blob.url}`);
}

main().catch((err) => {
  console.error('上传失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
