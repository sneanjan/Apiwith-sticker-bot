import axios from "axios";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { exec } from "child_process";
import { promisify } from "util";
import { Module } from "../lib/plugins.js";

const execAsync = promisify(exec);
const RABBIT_API_BASE = "https://rabbitapi.zone.id";

const CLIP_SECONDS = 15;
const SEND_AUDIO_SEPARATELY = false;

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

async function searchSong(query) {
  try {
    const yts = (await import("yt-search")).default;
    const r = await yts(query);
    if (r.videos?.length) return r.videos[0].url;
  } catch (e) {}
  throw new Error("Song not found");
}

async function rabbitDownload(ytUrl) {
  const res = await axios.get(
    `${RABBIT_API_BASE}/api/v2/yt-dl?url=${encodeURIComponent(ytUrl)}`,
    { timeout: 35000, responseType: "arraybuffer" }
  );
  const ct = res.headers["content-type"] || "";

  if (ct.startsWith("audio/") || ct.includes("octet-stream")) {
    return { audioBuffer: Buffer.from(res.data), title: ytUrl };
  }

  if (ct.includes("application/json")) {
    const data = JSON.parse(Buffer.from(res.data).toString("utf8"));
    const url =
      data.url || data.download_url || data.audio_url || data.link ||
      data.data?.url || data.data?.download_url || data.data?.audio_url ||
      data.result?.url;
    if (!url) throw new Error("Rabbit JSON no URL");

    const audioRes = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 120000,
      maxRedirects: 10,
    });
    return { audioBuffer: Buffer.from(audioRes.data), title: data.title || ytUrl };
  }
  throw new Error("Rabbit unknown content-type: " + ct);
}

async function getAudioFile(query) {
  try {
    const apiRes = await axios.get(
      `${RABBIT_API_BASE}/api/play?q=${encodeURIComponent(query)}`,
      { timeout: 20000 }
    );
    const json = apiRes.data;
    if (json?.status && json?.result?.url) {
      const audioRes = await axios.get(json.result.url, {
        responseType: "arraybuffer",
        timeout: 120000,
        maxRedirects: 10,
      });
      const file = tmpFile("mp3");
      fs.writeFileSync(file, Buffer.from(audioRes.data));
      return { file, title: json.result.title || query };
    }
  } catch (e) {
    console.warn("[soundsticker] /api/play failed, trying yt-dl:", e?.message);
  }

  const ytUrl = await searchSong(query);
  const { audioBuffer, title } = await rabbitDownload(ytUrl);
  const file = tmpFile("mp3");
  fs.writeFileSync(file, audioBuffer);
  return { file, title };
}

Module({
  command: "sound",
  package: "voicefx",
  description: "Reply to a sticker: .sound <song name> → sticker with a short song clip",
})(async (message, match) => {
  const sock = message.conn || message.sock;
  if (!sock) return;

  const q = (match || "").trim();
  const quoted = message.quoted;
  if (!q || !quoted || quoted.type !== "stickerMessage") {
    return message.send("_Sticker-e reply kore likho: .sound <gaaner naam>_");
  }

  let songFile, audioFile, stickerFile;
  try {
    await resolveFfmpeg();
    await message.react("⬇️");

    const stickerBuf = await quoted.download();
    if (!stickerBuf) throw new Error("Sticker download failed");
    stickerFile = tmpFile("webp");
    fs.writeFileSync(stickerFile, stickerBuf);

    const { file: f, title } = await getAudioFile(q);
    songFile = f;

    audioFile = tmpFile("ogg");
    await execAsync(
      `"${FFMPEG_PATH}" -y -i "${songFile}" -t ${CLIP_SECONDS} -ar 48000 -c:a libopus -ac 1 -b:a 32k "${audioFile}"`
    );

    await message.react("🎵");

    await sock.sendMessage(message.from, {
      sticker: { url: stickerFile },
      sound: { url: audioFile },
    });

    if (SEND_AUDIO_SEPARATELY) {
      await sock.sendMessage(message.from, {
        audio: fs.readFileSync(audioFile),
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      });
    }

    await message.react("✅");
    await message.send(`_Sound sticker: ${title}_`);
  } catch (err) {
    console.error("[soundsticker]", err?.message || err);
    await message.react("❌");
    await message.send("⚠️ Failed: " + (err?.message || "unknown"));
  } finally {
    for (const f of [songFile, audioFile, stickerFile]) {
      try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
    }
  }
});
