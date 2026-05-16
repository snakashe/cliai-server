const express = require('express');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3001;
const SERVER_URL = process.env.SERVER_URL || `http://localhost:${PORT}`;

app.use(cors({ origin: '*' }));
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://postgres.wpltvzzuribvgsxuglti:CliAI2025!@aws-0-ap-south-1.pooler.supabase.com:6543/postgres',
  ssl: { rejectUnauthorized: false },
});

const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_TYPES = [
  'image/jpeg', 'image/png', 'image/jpg', 'image/webp', 'application/pdf',
];
const MAX_SIZE = 20 * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const userId = req.headers['x-user-id'];
    if (!userId) return cb(new Error('Missing x-user-id header'), null);
    const userDir = path.join(UPLOADS_DIR, userId);
    fs.mkdirSync(userDir, { recursive: true });
    cb(null, userDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const unique = `${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`;
    cb(null, unique);
  },
});

const fileFilter = (req, file, cb) => {
  if (ALLOWED_TYPES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('File type not allowed. Use JPEG, PNG, WEBP, or PDF.'), false);
  }
};

const upload = multer({ storage, fileFilter, limits: { fileSize: MAX_SIZE } });

function sanitizeFilename(name) {
  return name.replace(/[./\\]/g, '_');
}

app.get('/', (req, res) => {
  res.json({ status: 'CliAI Server running', version: '1.0.0' });
});

app.post('/upload', upload.single('file'), async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(400).json({ success: false, error: 'Missing user ID' });

    const { title, type, tag, doctor, date, notes } = req.body;
    if (!title) return res.status(400).json({ success: false, error: 'Title is required' });

    let fileUrl = null;
    let filePath = null;
    let fileType = null;
    let fileSize = null;

    if (req.file) {
      const safeFilename = sanitizeFilename(req.file.filename);
      fileUrl = `${SERVER_URL}/files/${userId}/${safeFilename}`;
      filePath = req.file.path;
      fileType = req.file.mimetype;
      fileSize = req.file.size;
    }

    const result = await pool.query(
      `INSERT INTO records (user_id, title, type, tag, doctor, date, file_url, file_path, file_type, file_size, notes, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())
       RETURNING *`,
      [userId, title, type || 'Other', tag || 'Other', doctor || null, date || null,
       fileUrl, filePath, fileType, fileSize, notes || null],
    );

    res.json({ success: true, record: result.rows[0], fileUrl });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/files/:userId/:filename', (req, res) => {
  const { userId, filename } = req.params;

  if (filename.includes('..') || filename.includes('/') || userId.includes('..')) {
    return res.status(400).json({ error: 'Invalid path' });
  }

  const filePath = path.join(UPLOADS_DIR, userId, filename);
  res.sendFile(filePath, (err) => {
    if (err) res.status(404).json({ error: 'File not found' });
  });
});

app.delete('/files/:recordId', async (req, res) => {
  try {
    const { recordId } = req.params;
    const userId = req.headers['x-user-id'];
    if (!userId) return res.status(400).json({ error: 'Missing user ID' });

    const result = await pool.query(
      'SELECT * FROM records WHERE id = $1 AND user_id = $2',
      [recordId, userId],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Record not found' });
    }

    const record = result.rows[0];

    if (record.file_path && fs.existsSync(record.file_path)) {
      fs.unlinkSync(record.file_path);
    }

    await pool.query('DELETE FROM records WHERE id = $1 AND user_id = $2', [recordId, userId]);

    res.json({ success: true });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/records/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const authUserId = req.headers['x-user-id'];
    if (authUserId !== userId) return res.status(403).json({ error: 'Forbidden' });

    const result = await pool.query(
      'SELECT * FROM records WHERE user_id = $1 ORDER BY created_at DESC',
      [userId],
    );

    res.json({ records: result.rows });
  } catch (err) {
    console.error('Records list error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/storage/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const authUserId = req.headers['x-user-id'];
    if (authUserId !== userId) return res.status(403).json({ error: 'Forbidden' });

    const userDir = path.join(UPLOADS_DIR, userId);
    let totalBytes = 0;
    let totalFiles = 0;

    try {
      const files = await fs.promises.readdir(userDir);
      totalFiles = files.length;
      const stats = await Promise.all(files.map((f) => fs.promises.stat(path.join(userDir, f))));
      totalBytes = stats.reduce((sum, s) => sum + s.size, 0);
    } catch {
      // directory doesn't exist yet — counts stay 0
    }

    res.json({
      total_mb: parseFloat((totalBytes / (1024 * 1024)).toFixed(2)),
      total_files: totalFiles,
    });
  } catch (err) {
    console.error('Storage error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, error: 'File too large. Maximum size is 20MB.' });
    }
  }
  console.error('Server error:', err);
  res.status(500).json({ success: false, error: err.message });
});

app.listen(PORT, () => {
  console.log(`CliAI File Server running on http://localhost:${PORT}`);
});
