import axios from "axios";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { exec } from "child_process";
import { promisify } from "util";
import { Module } from "../lib/plugins.js";
import { ytStreamer } from "../lib/ytdl.js";

const execAsync = promisify(exec);

// RABBIT API — two ways, tried in order:
//  1) GET /api/play?q=<song name>      (song name directly, same as the old API)
//  2) GET /api/v2/yt-dl?url=<youtube>  (documented on rabbitapi.zone.id, needs a YouTube link)
const RABBIT_API_BASE = "https://rabbitapi.zone.id";

function tmpFile(ext) {
  return path.join(os.tmpdir(), `${crypto.randomBytes(6).toString("hex")}.${ext}`);
}

let FFMPEG_PATH = "ffmpeg";
let resolved = false;
async function resolveFfmpeg() {
  if (resolved) return;
  try {
    const installer = await import("@ffmpeg-installer/ffmpeg");
    const p = installer.default?.path || installer.path;
    if (p) FFMPEG_PATH = p;
  } catch (e) {}
  resolved = true;
}

function describeError(err) {
  if (err?.response) {
    return `API responded ${err.response.status}`;
  }
  if (err?.code === "ECONNABORTED") return "API timed out";
  if (err?.code === "ENOTFOUND" || err?.code === "EAI_AGAIN") return "API domain not reachable";
  if (err?.code === "ECONNREFUSED") return "API connection refused";
  return err?.message || String(err);
}

async function searchSong(query) {
  const yts = (await import("yt-search")).default;
  const r = await yts(query);
  if (!r.videos?.length) throw new Error("Song not found");
  return r.videos[0]; // { url, title, ... }
}

// Song name straight to the API: returns { title, buffer }
async function rabbitPlayByName(query) {
  const apiRes = await axios.get(
    `${RABBIT_API_BASE}/api/play?q=${encodeURIComponent(query)}`,
    { timeout: 20000 }
  );
  const json = apiRes.data;
  if (!json?.status || !json?.result?.url) {
    throw new Error("no result: " + JSON.stringify(json)?.slice(0, 150));
  }
  const audioRes = await axios.get(json.result.url, {
    responseType: "arraybuffer",
    timeout: 120000,
    maxRedirects: 10,
  });
  return { title: json.result.title || query, buffer: Buffer.from(audioRes.data) };
}

async function rabbitDownload(ytUrl) {
  const res = await axios.get(
    `${RABBIT_API_BASE}/api/v2/yt-dl?url=${encodeURIComponent(ytUrl)}`,
    { timeout: 35000, responseType: "arraybuffer" }
  );
  const ct = res.headers["content-type"] || "";

  if (ct.startsWith("audio/") || ct.includes("octet-stream")) {
    return Buffer.from(res.data);
  }

  if (ct.includes("application/json")) {
    const data = JSON.parse(Buffer.from(res.data).toString("utf8"));
    const url =
      data.url || data.download_url || data.audio_url || data.link ||
      data.data?.url || data.data?.download_url || data.data?.audio_url ||
      data.result?.url;
    if (!url) throw new Error("Rabbit JSON no URL: " + JSON.stringify(data).slice(0, 150));

    const audioRes = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 120000,
      maxRedirects: 10,
    });
    return Buffer.from(audioRes.data);
  }
  throw new Error("Rabbit unknown content-type: " + ct);
}

// Converts to a WhatsApp voice note. Throws if the download is not real audio
// (error page, JSON, broken file), so getAudio moves on to the next source.
async function withOgg({ title, buffer }) {
  const inFile = tmpFile("bin");
  const outFile = tmpFile("ogg");
  try {
    fs.writeFileSync(inFile, buffer);
    await execAsync(
      `"${FFMPEG_PATH}" -v error -y -i "${inFile}" -vn -c:a libopus -b:a 64k -vbr on -application voip -ar 48000 -ac 1 "${outFile}"`
    );
    const ogg = fs.readFileSync(outFile);
    if (ogg.length < 4096) throw new Error("audio is empty");
    return { title, ogg };
  } catch (e) {
    const why = e?.stderr?.trim().split("\n").pop() || e?.message || String(e);
    console.warn(`[song] bad audio (${buffer.length} bytes): ${why}`);
    throw new Error("bad audio file");
  } finally {
    for (const f of [inFile, outFile]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
    }
  }
}

// Order: 1) RABBIT by song name  2) yt-search + RABBIT yt-dl  3) ytStreamer fallback
async function getAudio(query) {
  const errors = [];
  try {
    return await withOgg(await rabbitPlayByName(query));
  } catch (e) {
    errors.push("play: " + describeError(e));
  }
  try {
    const video = await searchSong(query);
    return await withOgg({ title: video.title || query, buffer: await rabbitDownload(video.url) });
  } catch (e) {
    errors.push("yt-dl: " + describeError(e));
  }
  try {
    const r = await ytStreamer(query);
    if (!r?.audio) throw new Error("no audio link");
    const audioRes = await axios.get(r.audio, {
      responseType: "arraybuffer",
      timeout: 120000,
      maxRedirects: 10,
    });
    return await withOgg({ title: r.title || query, buffer: Buffer.from(audioRes.data) });
  } catch (e) {
    errors.push("fallback: " + describeError(e));
  }
  throw new Error(errors.join(" | "));
}

async function handlePlay(message, query) {
  const sock = message.conn || message.sock;
  await resolveFfmpeg();
  const { title, ogg } = await getAudio(query);

  await message.react("🍂");
  await message.send(`𝙰𝙽𝙹𝙰𝙽 𝙳𝙷𝙰𝚁 ʬ 合\n> ${title}`);
  await sock.sendMessage(
    message.from,
    { audio: ogg, mimetype: "audio/ogg; codecs=opus", ptt: true },
    { quoted: message.raw || message.mek }
  );
}

Module({
  command: "play",
  package: "downloader",
  description: "Download a song via RABBIT API",
})(async (message, match) => {
  const q = (match || "").trim();
  if (!q) return message.send("Example: .play Fasle");
  try {
    await message.react("🎐");
    await handlePlay(message, q);
    await message.react("💥");
  } catch (err) {
    console.error("[PLUGIN PLAY] Error:", err?.message || err);
    await message.react("❌");
    return message.send(`❌ song not found.\nReason: ${err?.message || err}`);
  }
});

Module({
  command: "song",
  package: "downloader",
  description: "Download audio via RABBIT API",
})(async (message, match) => {
  const q = (match || "").trim();
  if (!q) return message.send("_need a song name_");
  try {
    await message.react("🎐");
    await handlePlay(message, q);
    await message.react("💥");
  } catch (err) {
    console.error("[PLUGIN SONG] Error:", err?.message || err);
    await message.react("❌");
    await message.send(`⚠️ Song download failed.\nReason: ${err?.message || err}`);
  }
});
