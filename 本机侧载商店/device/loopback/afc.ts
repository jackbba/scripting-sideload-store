// AFC（设备文件访问）脚本实现（移植自回环脚本 client/afc.ts）。
//
// 只在宿主没有原生 AFC（借道通道走不到 DeviceServices.openAFC）时使用：
// 按块上传原始文件字节，不做任何 ZIP/LZFSE 转换。
//
// 读（download）按 AFC 的 FILE_OPEN(RDONLY) / FILE_READ / FILE_CLOSE 实现：
// 设备逐块回 data 包，读到 EOF 时回一个 status 包。

export interface UploadOptions {
  localPath: string;
  remotePath: string;
  onProgress?: (progress: { bytesTransferred: number; totalBytes: number }) => void;
}

export interface DownloadOptions {
  remotePath: string;
  localPath: string;
  onProgress?: (progress: { bytesTransferred: number; totalBytes: number }) => void;
}

export interface UploadClient {
  readDirectory(path: string): Promise<string[]>;
  makeDirectory(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  upload(options: UploadOptions): {
    result: Promise<{ bytesTransferred: number }>;
    cancel(): void;
  };
  download(options: DownloadOptions): {
    result: Promise<{ bytesTransferred: number }>;
    cancel(): void;
  };
  close(): Promise<void>;
}

export interface ServiceIO {
  readExact(size: number): Promise<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  timed<T>(job: () => Promise<T>, timeout: number): Promise<T>;
}

const encoder = new TextEncoder();
const magic = encoder.encode("CFA6LPAA");
const headerSize = 40;
const op = {
  status: 1,
  data: 2,
  list: 3,
  remove: 8,
  mkdir: 9,
  open: 13,
  handle: 14,
  // AFC_OP_FILE_READ = 0x0F（15）；0x16 / 0x04 都不是读。
  read: 15,
  write: 16,
  close: 20,
};

/** 读请求里的 size 字段（单次最多读 256 KiB）。 */
const READ_CHUNK_SIZE = 256 * 1024;
/** AFC_E_END_OF_DATA：读到文件尾。 */
const AFC_END_OF_DATA = 14;
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

function pathBytes(path: string): Uint8Array {
  if (!path || path.includes("\0")) throw new Error("AFC_INVALID_PATH");
  return encoder.encode(path + "\0");
}

/** 把 8 字节 little-endian 句柄转成数字。 */
function handleToNumber(handle: Uint8Array): number {
  if (handle.length !== 8) throw new Error("AFC_INVALID_HANDLE");
  const view64 = new DataView(handle.buffer, handle.byteOffset, handle.byteLength);
  return Number(view64.getBigUint64(0, true));
}

export function uploadClient(io: ServiceIO, timeout: number): UploadClient {
  let sequence = 0;

  /** 发一个 AFC 请求并取回回包（不做 status / 类型校验，交给调用方判断）。 */
  async function exchange(
    code: number,
    args: Uint8Array,
    body?: Uint8Array
  ): Promise<{ kind: number; data: Uint8Array }> {
    return io.timed(async () => {
      const packet = new Uint8Array(headerSize + args.length);
      packet.set(magic);
      packet.set(args, headerSize);
      const header = view(packet);
      const id = ++sequence;
      header.setUint32(8, packet.length + (body?.length ?? 0), true);
      header.setUint32(16, packet.length, true);
      header.setUint32(24, id, true);
      header.setUint32(32, code, true);
      await io.write(packet);
      if (body) await io.write(body);
      const response = await io.readExact(headerSize);
      const fields = view(response);
      const length = fields.getUint32(8, true);
      const split = fields.getUint32(16, true);
      const kind = fields.getUint32(32, true);
      if (
        !magic.every((byte, i) => response[i] === byte) ||
        fields.getUint32(24, true) !== id ||
        [12, 20, 28, 36].some((offset) => fields.getUint32(offset, true)) ||
        split < headerSize ||
        split > length ||
        length > 4 * 1024 * 1024
      ) {
        throw new Error("AFC_INVALID_HEADER");
      }
      const data = await io.readExact(length - headerSize);
      return { kind, data };
    }, timeout);
  }

  function request(
    code: number,
    args: Uint8Array,
    expected = op.status,
    body?: Uint8Array
  ): Promise<Uint8Array> {
    return exchange(code, args, body).then(({ kind, data }) => {
      if (kind === op.status) {
        if (data.length !== 8 || view(data).getUint32(4, true)) throw new Error("AFC_INVALID_STATUS");
        const status = view(data).getUint32(0, true);
        if (status) throw new Error(`AFC_${status}`);
      }
      if (kind !== expected) throw new Error("AFC_UNEXPECTED_REPLY");
      return data;
    });
  }

  async function upload(options: UploadOptions, cancelled: () => boolean) {
    const stat = await FileManager.stat(options.localPath);
    if (!Number.isSafeInteger(stat.size) || stat.size <= 0) throw new Error("AFC_EMPTY_FILE");
    if (cancelled()) throw new Error("AFC_CANCELLED");
    const path = pathBytes(options.remotePath);
    const args = new Uint8Array(8 + path.length);
    args[0] = 3; // AFC_FOPEN_WRONLY
    args.set(path, 8);
    const handle = await request(op.open, args, op.handle);
    if (handle.length !== 8) throw new Error("AFC_INVALID_HANDLE");
    const file = FileEntity.openForReading(options.localPath);
    let sent = 0;
    let last = 0;
    try {
      while (sent < stat.size) {
        if (cancelled()) throw new Error("AFC_CANCELLED");
        const chunk = file.read(Math.min(128 * 1024, stat.size - sent)).toUint8Array();
        if (!chunk?.length) throw new Error("AFC_FILE_CHANGED");
        await request(op.write, handle, op.status, chunk);
        sent += chunk.length;
        if (sent === stat.size || Date.now() - last >= 250) {
          options.onProgress?.({ bytesTransferred: sent, totalBytes: stat.size });
          last = Date.now();
        }
      }
    } finally {
      file.close();
    }
    await request(op.close, handle);
    const after = await FileManager.stat(options.localPath);
    if (after.size !== sent || after.modificationDate !== stat.modificationDate) {
      throw new Error("AFC_FILE_CHANGED");
    }
    return { bytesTransferred: sent };
  }

  async function download(options: DownloadOptions, cancelled: () => boolean) {
    const path = pathBytes(options.remotePath);
    const args = new Uint8Array(8 + path.length);
    args[0] = 1; // AFC_FOPEN_RDONLY
    args.set(path, 8);
    const handle = await request(op.open, args, op.handle);
    if (handle.length !== 8) throw new Error("AFC_INVALID_HANDLE");

    const chunks: Uint8Array[] = [];
    let total = 0;
    let rounds = 0;
    try {
      while (true) {
        if (cancelled()) throw new Error("AFC_CANCELLED");
        // 硬上限：防止设备返回异常分包时死循环。
        if (++rounds > 8192) throw new Error("AFC_TOO_MANY_CHUNKS");
        if (total > 256 * 1024 * 1024) throw new Error("AFC_FILE_TOO_LARGE");

        // AfcFreadRequest: handle(u64) + size(u64)
        const request = new Uint8Array(16);
        const requestView = new DataView(request.buffer);
        requestView.setBigUint64(0, BigInt(handleToNumber(handle)), true);
        requestView.setBigUint64(8, BigInt(READ_CHUNK_SIZE), true);

        const { kind, data } = await exchange(op.read, request);
        if (kind === op.status) {
          // 读完了：设备回一个成功 status（14 = END_OF_DATA）。
          const status = data.length >= 8 ? view(data).getUint32(0, true) : 0;
          if (status === 0 || status === AFC_END_OF_DATA) break;
          throw new Error(`AFC_${status}`);
        }
        if (kind !== op.data) throw new Error("AFC_UNEXPECTED_REPLY");
        if (!data.length) break;
        chunks.push(data);
        total += data.length;
        options.onProgress?.({ bytesTransferred: total, totalBytes: total });
      }
    } finally {
      await request(op.close, handle).catch(() => undefined);
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    await FileManager.writeAsBytes(options.localPath, out);
    return { bytesTransferred: total };
  }

  return {
    async readDirectory(path) {
      const bytes = await request(op.list, pathBytes(path), op.data);
      return new TextDecoder().decode(bytes).split("\0").filter(Boolean);
    },
    async makeDirectory(path) {
      await request(op.mkdir, pathBytes(path));
    },
    async remove(path) {
      await request(op.remove, pathBytes(path));
    },
    upload(options) {
      let cancelled = false;
      return {
        result: upload(options, () => cancelled),
        cancel() {
          cancelled = true;
          void io.close().catch(() => undefined);
        },
      };
    },
    download(options) {
      let cancelled = false;
      return {
        result: download(options, () => cancelled),
        cancel() {
          cancelled = true;
          void io.close().catch(() => undefined);
        },
      };
    },
    close: () => io.close(),
  };
}
