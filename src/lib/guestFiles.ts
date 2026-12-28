import type { KernelHandle } from 'unkernel/web';

/**
 * 将本地 File 通过 vm.exec() 的二进制 stdin 安全写入 Linux 文件系统。
 * 路径以位置参数 $1 传入 shell，避免文件名包含空格/特殊字符时发生注入或解析错误。
 */
export async function uploadFileToGuest(
  vm: KernelHandle,
  file: File,
  destPath?: string,
): Promise<{ path: string; bytes: number }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const rawTarget = (destPath ?? `~/${file.name}`).trim();
  const res = await vm.exec(
    'sh',
    [
      '-c',
      'target="$1"; case "$target" in "~/"*) target="$HOME/${target#~/}";; "~") target="$HOME";; esac; mkdir -p "$(dirname "$target")" && cat > "$target" && printf "%s" "$target"',
      '_',
      rawTarget,
    ],
    {
      input: bytes,
      encoding: 'utf8',
    },
  );

  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `写入失败 (exit ${res.exitCode ?? 'signal'})`);
  }

  return {
    path: res.stdout || rawTarget,
    bytes: bytes.byteLength,
  };
}

/**
 * 通过 vm.exec() 以二进制 buffer 读取 Linux 内指定文件，并触发浏览器下载。
 */
export async function downloadFileFromGuest(
  vm: KernelHandle,
  remotePath: string,
): Promise<{ filename: string; bytes: number }> {
  const trimmed = remotePath.trim();
  if (!trimmed) {
    throw new Error('请输入有效的文件路径');
  }

  const res = await vm.exec(
    'sh',
    [
      '-c',
      'target="$1"; case "$target" in "~/"*) target="$HOME/${target#~/}";; esac; [ -e "$target" ] || { echo "文件不存在: $target" >&2; exit 2; }; [ -f "$target" ] || { echo "不是普通文件: $target" >&2; exit 3; }; cat "$target"',
      '_',
      trimmed,
    ],
    {
      encoding: 'buffer',
    },
  );

  if (res.exitCode !== 0) {
    const errText = new TextDecoder().decode(res.stderr).trim();
    throw new Error(errText || `读取失败 (exit ${res.exitCode ?? 'signal'})`);
  }

  const clean = trimmed.replace(/\/+$/, '');
  const filename = clean.split('/').pop() || 'download.bin';
  const copy = new Uint8Array(res.stdout.byteLength);
  copy.set(res.stdout);
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);

  return { filename, bytes: copy.byteLength };
}
