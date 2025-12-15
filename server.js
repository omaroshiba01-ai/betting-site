const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_THIS_SECRET_KEY_IN_PRODUCTION_2025';

app.use(express.json());
app.use(cookieParser());
app.use(express.static('public'));

const dbPath = path.join(__dirname, 'betting.db');
const db = new sqlite3.Database(dbPath);

// إنشاء الجداول
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    points REAL NOT NULL DEFAULT 1000,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team1 TEXT NOT NULL,
    team2 TEXT NOT NULL,
    base_team1_odds REAL NOT NULL,
    base_team2_odds REAL NOT NULL,
    base_draw_odds REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'UPCOMING',
    result TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS bets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    match_id INTEGER NOT NULL,
    amount REAL NOT NULL,
    choice TEXT NOT NULL,
    locked_odds REAL NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    settled INTEGER NOT NULL DEFAULT 0,
    winnings REAL DEFAULT 0
  )`);

  // إضافة مباريات تجريبية
  db.get('SELECT COUNT(*) as count FROM matches', (err, row) => {
    if (row.count === 0) {
      db.run(`INSERT INTO matches (team1, team2, base_team1_odds, base_team2_odds, base_draw_odds) VALUES
        ('Barcelona', 'Real Madrid', 2.5, 2.8, 3.0),
        ('Manchester United', 'Liverpool', 2.2, 2.5, 3.2),
        ('Bayern Munich', 'Borussia Dortmund', 1.8, 3.5, 3.8)`);
    }
  });
});

function authRequired(req, res, next) {
  const token = req.cookies.token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

// تسجيل
app.post('/api/auth/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password || password.length < 6) {
    return res.status(400).json({ error: 'اسم المستخدم مطلوب وكلمة المرور (6 حروف على الأقل)' });
  }
  db.get('SELECT id FROM users WHERE username = ?', [username], async (err, row) => {
    if (row) return res.status(400).json({ error: 'اسم المستخدم مستخدم من قبل' });
    try {
      const hash = await bcrypt.hash(password, 12);
      db.run('INSERT INTO users (username, password_hash) VALUES (?, ?)', [username, hash], function(err2) {
        if (err2) return res.status(500).json({ error: 'خطأ في قاعدة البيانات' });
        const token = jwt.sign({ id: this.lastID, username }, JWT_SECRET, { expiresIn: '7d' });
        res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
        res.json({ message: 'تم التسجيل', user: { id: this.lastID, username, points: 1000 } });
      });
    } catch {
      res.status(500).json({ error: 'خطأ في التشفير' });
    }
  });
});

// تسجيل دخول
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
    if (!user) return res.status(400).json({ error: 'بيانات غير صحيحة' });
    try {
      const match = await bcrypt.compare(password, user.password_hash);
      if (!match) return res.status(400).json({ error: 'بيانات غير صحيحة' });
      const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
      res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
      res.json({ message: 'تم تسجيل الدخول', user: { id: user.id, username: user.username, points: user.points } });
    } catch {
      res.status(500).json({ error: 'خطأ في التحقق' });
    }
  });
});

// تسجيل خروج
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ message: 'تم تسجيل الخروج' });
});

// معلومات المستخدم الحالي
app.get('/api/auth/me', authRequired, (req, res) => {
  db.get('SELECT id, username, points FROM users WHERE id = ?', [req.user.id], (err, user) => {
    if (err || !user) return res.status(500).json({ error: 'خطأ' });
    res.json({ user });
  });
});

// المباريات
app.get('/api/matches', (req, res) => {
  db.all('SELECT * FROM matches ORDER BY id', [], (err, matches) => {
    if (err) return res.status(500).json({ error: 'خطأ' });
    res.json({ matches });
  });
});

// وضع رهان
app.post('/api/bets', authRequired, (req, res) => {
  const { match_id, amount, choice } = req.body;
  if (!match_id || !amount || !choice) return res.status(400).json({ error: 'البيانات ناقصة' });
  
  db.get('SELECT * FROM matches WHERE id = ?', [match_id], (err, match) => {
    if (err || !match) return res.status(400).json({ error: 'المباراة غير موجودة' });
    if (match.status === 'FINISHED') return res.status(400).json({ error: 'المباراة منتهية' });
    
    db.get('SELECT * FROM users WHERE id = ?', [req.user.id], (err2, user) => {
      if (err2 || !user) return res.status(500).json({ error: 'خطأ' });
      if (user.points < amount) return res.status(400).json({ error: 'رصيد غير كافٍ' });
      
      let odds = match.base_team1_odds;
      if (choice === 'TEAM2') odds = match.base_team2_odds;
      else if (choice === 'DRAW') odds = match.base_draw_odds;
      
      db.run('BEGIN TRANSACTION');
      db.run('UPDATE users SET points = points - ? WHERE id = ?', [amount, req.user.id], function(err3) {
        if (err3) {
          db.run('ROLLBACK');
          return res.status(500).json({ error: 'خطأ في تحديث الرصيد' });
        }
        db.run('INSERT INTO bets (user_id, match_id, amount, choice, locked_odds) VALUES (?, ?, ?, ?, ?)',
          [req.user.id, match_id, amount, choice, odds], function(err4) {
          if (err4) {
            db.run('ROLLBACK');
            return res.status(500).json({ error: 'خطأ في إنشاء الرهان' });
          }
          db.run('COMMIT');
          res.json({ message: 'تم إنشاء الرهان', betId: this.lastID, locked_odds: odds });
        });
      });
    });
  });
});

// رهانات المستخدم
app.get('/api/bets/my', authRequired, (req, res) => {
  db.all(`SELECT b.*, m.team1, m.team2 FROM bets b JOIN matches m ON b.match_id = m.id WHERE b.user_id = ? ORDER BY b.created_at DESC`,
    [req.user.id], (err, bets) => {
    if (err) return res.status(500).json({ error: 'خطأ' });
    res.json({ bets });
  });
});

// تسوية مباراة (للتجربة)
app.post('/api/admin/settle', (req, res) => {
  const { match_id, result } = req.body;
  if (!match_id || !result) return res.status(400).json({ error: 'البيانات ناقصة' });
  
  db.run('UPDATE matches SET status = "FINISHED", result = ? WHERE id = ?', [result, match_id], function(err) {
    if (err) return res.status(500).json({ error: 'خطأ' });
    
    db.all('SELECT * FROM bets WHERE match_id = ? AND settled = 0', [match_id], (err2, bets) => {
      if (err2) return res.status(500).json({ error: 'خطأ' });
      
      let completed = 0;
      if (bets.length === 0) return res.json({ message: 'تم التسوية، لا توجد رهانات' });
      
      bets.forEach(bet => {
        const win = bet.choice === result ? bet.amount * bet.locked_odds : 0;
        db.run('UPDATE bets SET settled = 1, winnings = ? WHERE id = ?', [win, bet.id], () => {
          if (win > 0) {
            db.run('UPDATE users SET points = points + ? WHERE id = ?', [win, bet.user_id]);
          }
          completed++;
          if (completed === bets.length) res.json({ message: 'تم تسوية المباراة والرهانات' });
        });
      });
    });
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});