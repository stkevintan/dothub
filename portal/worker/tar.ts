/** Minimal ustar writer: regular files only, enough for `tar -x`. */
const enc = new TextEncoder();

function header(path: string, size: number, mtime: number): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).slice(0, len), off);
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  let name = path;
  let prefix = "";
  if (enc.encode(path).length > 100) {
    const i = path.lastIndexOf("/", 155);
    if (i <= 0 || enc.encode(path.slice(i + 1)).length > 100) throw new Error(`path too long for tar: ${path}`);
    prefix = path.slice(0, i);
    name = path.slice(i + 1);
  }
  put(name, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  put("        ", 148, 8); // checksum placeholder
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

export function tar(files: { path: string; content: string }[], mtime = Date.now()): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const f of files) {
    const data = enc.encode(f.content);
    parts.push(header(f.path, data.length, mtime), data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
