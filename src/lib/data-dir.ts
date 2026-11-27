import fs from "node:fs";
import path from "node:path";

export type DbConfig = { url: string; authToken?: string };

// Өгөгдлийн сангийн холболт.
// TURSO_DATABASE_URL тохируулсан бол бүх өгөгдөл (дэлгүүр, чатын түүх, мэдлэгийн сан) Turso-ийн нэг алсын санд хадгалагдана:
// Vercel-ийн бүх instance нэг өгөгдөл харж, сервер дахин асахад өгөгдөл үлдэнэ.
// Үгүй бол локал SQLite файл ашиглана (Vercel дээр /tmp: түр зуурынх, instance бүр тусдаа).
export function dbConfig(file: string): DbConfig {
  // DATA_DIR заасан үед (eval) жинхэнэ өгөгдлийг хөндөхгүйн тулд үргэлж локал файл ашиглана.
  const turso = process.env.DATA_DIR ? undefined : process.env.TURSO_DATABASE_URL;
  if (turso) return { url: turso, authToken: process.env.TURSO_AUTH_TOKEN };
  if (process.env.VERCEL) return { url: `file:/tmp/${file}` };
  const dir = process.env.DATA_DIR || "data";
  fs.mkdirSync(path.join(/*turbopackIgnore: true*/ process.cwd(), dir), { recursive: true });
  return { url: `file:./${dir}/${file}` };
}
