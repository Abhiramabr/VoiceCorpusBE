const express = require("express");
const router = express.Router();
const multer = require("multer");
const fs = require("fs");
const https = require("https");

const cloudinary = require("../config/cloudinary");
const Voice = require("../models/Voice");

const requireAdmin = (req, res, next) => {
  const adminCode = process.env.ADMIN_ACCESS_CODE || "admin";

  if (req.headers["x-admin-code"] !== adminCode) {
    return res.status(401).json({ error: "Admin access required" });
  }

  next();
};

const toCsvValue = (value) => {
  if (value === undefined || value === null) return "";
  return `"${String(value).replace(/"/g, '""')}"`;
};

const getWavUrl = (voice) => {
  if (voice.audioPublicId) {
    return cloudinary.url(voice.audioPublicId, {
      resource_type: "video",
      secure: true,
      format: "wav"
    });
  }

  return voice.audioUrl
    .replace("/upload/", "/upload/f_wav/")
    .replace(/\.[^/.?]+(\?.*)?$/, ".wav$1");
};

const toMlRecord = (voice, index) => ({
  id: voice._id,
  filename: `voice_${index + 1}.wav`,
  name: voice.name,
  age: voice.age,
  text: voice.text,
  audioUrl: getWavUrl(voice),
  originalAudioUrl: voice.audioUrl,
  createdAt: voice.createdAt
});

const getCsv = (records) => {
  const headers = ["id", "filename", "name", "age", "text", "audioUrl", "originalAudioUrl", "createdAt"];
  const rows = records.map((record) => headers.map((header) => toCsvValue(record[header])).join(","));
  return [headers.join(","), ...rows].join("\n");
};

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;

  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }

  return value >>> 0;
});

const getCrc32 = (buffer) => {
  let crc = 0xffffffff;

  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }

  return (crc ^ 0xffffffff) >>> 0;
};

const downloadFile = (url) => new Promise((resolve, reject) => {
  https.get(url, (response) => {
    if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      downloadFile(response.headers.location).then(resolve).catch(reject);
      return;
    }

    if (response.statusCode !== 200) {
      reject(new Error(`Failed to download ${url}. Status: ${response.statusCode}`));
      return;
    }

    const chunks = [];

    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve(Buffer.concat(chunks)));
  }).on("error", reject);
});

const createZip = (files) => {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  files.forEach((file) => {
    const nameBuffer = Buffer.from(file.name);
    const contentBuffer = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
    const crc = getCrc32(contentBuffer);
    const localHeader = Buffer.alloc(30);

    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(contentBuffer.length, 18);
    localHeader.writeUInt32LE(contentBuffer.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuffer, contentBuffer);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(contentBuffer.length, 20);
    centralHeader.writeUInt32LE(contentBuffer.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuffer);
    offset += localHeader.length + nameBuffer.length + contentBuffer.length;
  });

  const centralDirectory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);

  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endRecord]);
};

// Multer setup
const storage = multer.diskStorage({
  destination: "uploads/",
  filename: (req, file, cb) => {
    cb(null, Date.now() + ".webm");
  }
});

const upload = multer({ storage });

// POST /api/upload
router.post("/upload", upload.single("audio"), async (req, res) => {
  try {
    const { name, age, text } = req.body;

    // Upload to Cloudinary
    const result = await cloudinary.uploader.upload(req.file.path, {
      resource_type: "video"
    });

    // Save to DB
    const newVoice = new Voice({
      name,
      age,
      text,
      audioUrl: result.secure_url,
      audioPublicId: result.public_id
    });

    await newVoice.save();

    // Delete local file
    fs.unlinkSync(req.file.path);

    res.json({ message: "Uploaded successfully" });

  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Upload failed" });
  }
});

// GET /api/voices
router.get("/voices", async (req, res) => {
  try {
    const voices = await Voice.find().sort({ createdAt: -1 });
    res.json(voices);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Failed to fetch voices" });
  }
});

// DELETE /api/voices
router.delete("/voices", requireAdmin, async (req, res) => {
  try {
    const voices = await Voice.find();
    const publicIds = voices
      .map((voice) => voice.audioPublicId)
      .filter(Boolean);

    const cloudinaryResults = await Promise.allSettled(
      publicIds.map((publicId) =>
        cloudinary.uploader.destroy(publicId, {
          resource_type: "video"
        })
      )
    );

    const failedDeletes = cloudinaryResults.filter(
      (result) => result.status === "rejected"
    );

    if (failedDeletes.length > 0) {
      console.log(failedDeletes);
      return res.status(500).json({
        error: "Some Cloudinary files could not be deleted"
      });
    }

    const deleteResult = await Voice.deleteMany({});

    res.json({
      message: "All voice data deleted successfully",
      deletedRecords: deleteResult.deletedCount,
      deletedCloudinaryFiles: publicIds.length
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Failed to delete voice data" });
  }
});

// GET /api/export/json
router.get("/export/json", requireAdmin, async (req, res) => {
  try {
    const voices = await Voice.find().sort({ createdAt: 1 });
    const records = voices.map(toMlRecord);

    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", "attachment; filename=voice-dataset.json");
    res.json(records);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Export failed" });
  }
});

// GET /api/export/csv
router.get("/export/csv", requireAdmin, async (req, res) => {
  try {
    const voices = await Voice.find().sort({ createdAt: 1 });
    const records = voices.map(toMlRecord);

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=voice-dataset.csv");
    res.send(getCsv(records));
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Export failed" });
  }
});

// GET /api/export/dataset
router.get("/export/dataset", requireAdmin, async (req, res) => {
  try {
    const voices = await Voice.find().sort({ createdAt: 1 });
    const records = voices.map(toMlRecord);
    const files = [
      {
        name: "metadata.csv",
        content: getCsv(records)
      },
      {
        name: "metadata.json",
        content: JSON.stringify(records, null, 2)
      }
    ];

    for (const record of records) {
      const audio = await downloadFile(record.audioUrl);
      files.push({
        name: `audio/${record.filename}`,
        content: audio
      });
    }

    const zip = createZip(files);

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", "attachment; filename=voice-dataset.zip");
    res.send(zip);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Dataset export failed" });
  }
});

module.exports = router;
