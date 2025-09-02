require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { MongoClient, ObjectId } = require('mongodb');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true }
});
app.use(express.json());
app.use(cookieParser());
app.use(cors({ origin: true, credentials: true }));

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/shop';
const dbName = process.env.MONGODB_DB || 'kanban_db';
let db;

async function initDb() {
  const client = new MongoClient(uri);
  await client.connect();
  db = client.db(dbName);
  const masked = (() => {
    try {
      const u = new URL(uri);
      return `${u.protocol}//${u.hostname}:${u.port || ''}`;
    } catch {
      return 'mongodb-uri';
    }
  })();
  console.log(`[DB] Connected to MongoDB → ${dbName} @ ${masked}`);
}

// Boards
app.get('/boards', async (req, res) => {
  try {
    const boards = await db.collection('boards').find({}).toArray();
    const normalized = boards.map(b => ({
      ...b,
      _id: String(b._id),
    }));
    res.json({ boards: normalized });
  } catch (e) {
    console.error('[GET /boards] Error:', e?.message || e);
    res.status(500).json({ error: 'Failed to fetch boards' });
  }
});

app.post('/boards/seed', async (req, res) => {
  const existing = await db.collection('boards').findOne({});
  if (existing) return res.json({ boardId: existing._id, created: false });
  const columns = [
    { id: 'todo', title: 'To Do' },
    { id: 'inprogress', title: 'In Progress' },
    { id: 'done', title: 'Done' },
  ];
  const result = await db.collection('boards').insertOne({
    title: 'Team Board', columns, createdAt: new Date(), updatedAt: new Date()
  });
  res.status(201).json({ boardId: result.insertedId, created: true });
  try { io.emit('boards:seeded', { boardId: String(result.insertedId) }); } catch {}
});

// Tasks
app.get('/tasks', async (req, res) => {
  try {
    const { boardId } = req.query;
    const filter = boardId ? { boardId: new ObjectId(String(boardId)) } : {};
    const tasks = await db.collection('tasks').find(filter).toArray();
    const normalized = tasks.map(t => ({ ...t, _id: String(t._id), boardId: String(t.boardId) }));
    res.json({ tasks: normalized });
  } catch (e) {
    console.error('[GET /tasks] Error:', e?.message || e);
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

app.post('/tasks', async (req, res) => {
  try {
    const payload = req.body;
    const result = await db.collection('tasks').insertOne({
      boardId: new ObjectId(String(payload.boardId)),
      title: payload.title,
      description: payload.description || '',
      columnId: payload.columnId,
      position: payload.position ?? 0,
      assignees: payload.assignees || [],
      priority: payload.priority || 'medium',
      tags: payload.tags || [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const task = await db.collection('tasks').findOne({ _id: result.insertedId });
    const normalized = { ...task, _id: String(task._id), boardId: String(task.boardId) };
    res.status(201).json({ _id: String(result.insertedId) });
    try { io.emit('tasks:created', normalized); } catch {}
  } catch (e) {
    console.error('[POST /tasks] Error:', e?.message || e);
    res.status(500).json({ error: 'Failed to create task' });
  }
});

app.put('/tasks', async (req, res) => {
  try {
    const { _id, ...rest } = req.body;
    await db.collection('tasks').updateOne({ _id: new ObjectId(String(_id)) }, { $set: { ...rest, updatedAt: new Date() } });
    res.json({ ok: true });
    try { io.emit('tasks:updated', { _id: String(_id), ...rest }); } catch {}
  } catch (e) {
    console.error('[PUT /tasks] Error:', e?.message || e);
    res.status(500).json({ error: 'Failed to update task' });
  }
});

app.put('/tasks/reorder', async (req, res) => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates)) return res.status(400).json({ error: 'No updates provided' });
    const bulk = db.collection('tasks').initializeUnorderedBulkOp();
    for (const u of updates) {
      bulk.find({ _id: new ObjectId(String(u._id)) }).updateOne({ $set: { columnId: u.columnId, position: u.position, updatedAt: new Date() } });
    }
    await bulk.execute();
    res.json({ ok: true });
    try { io.emit('tasks:reordered', updates.map(u => ({ ...u, _id: String(u._id) }))); } catch {}
  } catch (e) {
    console.error('[PUT /tasks/reorder] Error:', e?.message || e);
    res.status(500).json({ error: 'Failed to reorder tasks' });
  }
});

// Cart
const CART_COOKIE = 'cartId';
app.get('/cart', async (req, res) => {
  const cartId = req.cookies[CART_COOKIE];
  if (!cartId) return res.json({ items: [] });
  const cart = await db.collection('carts').findOne({ _id: cartId });
  res.json({ items: cart?.items || [] });
});

app.put('/cart', async (req, res) => {
  const cartId = req.cookies[CART_COOKIE] || new ObjectId().toString();
  const { items } = req.body || {};
  await db.collection('carts').updateOne(
    { _id: cartId },
    { $set: { items: Array.isArray(items) ? items : [], updatedAt: new Date() } },
    { upsert: true }
  );
  res.cookie(CART_COOKIE, cartId, { httpOnly: true, sameSite: 'lax' });
  res.json({ ok: true });
});

const port = process.env.PORT || 3001;
io.on('connection', (socket) => {
  console.log('[RT] client connected', socket.id);
  socket.on('disconnect', () => console.log('[RT] client disconnected', socket.id));
});

initDb().then(() => {
  server.listen(port, () => console.log(`[Server] Listening on http://localhost:${port}`));
}).catch(err => {
  console.error('[DB] Initialization failed:', err?.message || err);
  process.exit(1);
});

