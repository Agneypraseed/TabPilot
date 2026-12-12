import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// The ledger serializes profile updates. Replace each compact snapshot atomically.
export class FileUsageStorage {
    constructor(directory) { this.directory = directory; }
    file(key) {
        if (!/^usage\.v1\.[a-f\d-]{36}$/i.test(key)) throw new Error("Invalid usage profile.");
        return join(this.directory, key + ".json");
    }
    async get(key) {
        try { return { [key]: JSON.parse(await readFile(this.file(key), "utf8")) }; }
        catch (error) { if (error.code === "ENOENT") return {}; throw error; }
    }
    async set(entries) {
        const [[key, value]] = Object.entries(entries);
        const path = this.file(key), temporary = path + "." + randomUUID() + ".tmp";
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        try {
            await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
            await rename(temporary, path);
        } finally { await unlink(temporary).catch(() => {}); }
    }
}
