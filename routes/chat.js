// backend/routes/chat.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');

const uploadDir = path.join(__dirname, '..', 'uploads', 'chat');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = /jpeg|jpg|png|gif/;
  const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
  const mimetype = allowedTypes.test(file.mimetype);

  if (mimetype && extname) {
    return cb(null, true);
  }
  cb(new Error('Only image files are allowed'));
};

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter
});

function createConversationId(userId1, userId2) {
  const ids = [String(userId1), String(userId2)].sort();
  return `${ids[0]}_${ids[1]}`;
}

function formatMessage(msg) {
  if (!msg) return null;
  return {
    ...msg,
    _id: msg.id,
    sender: msg.sender
      ? { _id: msg.sender.id, name: msg.sender.name, email: msg.sender.email }
      : msg.senderId,
    receiver: msg.receiver
      ? { _id: msg.receiver.id, name: msg.receiver.name, email: msg.receiver.email }
      : msg.receiverId,
    replyTo: msg.replyTo
      ? {
          _id: msg.replyTo.id,
          text: msg.replyTo.text,
          sender: msg.replyTo.senderId
        }
      : null
  };
}

router.use(protect);

// Upload image
router.post('/upload-image', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file provided' });
    }
    const imageUrl = `/uploads/chat/${req.file.filename}`;
    res.json({ imageUrl });
  } catch (error) {
    console.error('Error uploading image:', error);
    res.status(500).json({ error: error.message });
  }
});

// Lấy danh sách conversations (chỉ dành cho admin)
router.get('/conversations', async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ admin mới có quyền xem danh sách conversations' });
    }

    const adminUser =
      (await prisma.user.findUnique({ where: { email: 'admin@gmail.com' } })) || req.user;

    const allMessages = await prisma.message.findMany({
      where: {
        OR: [{ senderId: adminUser.id }, { receiverId: adminUser.id }]
      },
      include: {
        sender: { select: { id: true, name: true, email: true } },
        receiver: { select: { id: true, name: true, email: true } }
      },
      orderBy: { timestamp: 'desc' }
    });

    const convMap = new Map();

    for (const msg of allMessages) {
      const cid = msg.conversationId;
      if (!convMap.has(cid)) {
        const clientUser =
          msg.sender?.email === 'admin@gmail.com' ? msg.receiver : msg.sender;

        convMap.set(cid, {
          _id: cid,
          conversationId: cid,
          lastMessage: formatMessage(msg),
          unreadCount: 0,
          clientInfo: clientUser
            ? {
                _id: clientUser.id,
                name: clientUser.name,
                email: clientUser.email
              }
            : null
        });
      }

      if (msg.receiverId === adminUser.id && msg.status !== 'read') {
        convMap.get(cid).unreadCount += 1;
      }
    }

    const conversations = Array.from(convMap.values()).sort(
      (a, b) => new Date(b.lastMessage.timestamp) - new Date(a.lastMessage.timestamp)
    );

    res.json(conversations);
  } catch (error) {
    console.error('Error fetching conversations:', error);
    res.status(500).json({ error: error.message });
  }
});

// Lấy tin nhắn - Route chung
router.get('/messages', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const page = parseInt(req.query.page) || 1;
    const skip = (page - 1) * limit;

    let where = {};

    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      const adminUser = await prisma.user.findUnique({ where: { email: 'admin@gmail.com' } });
      if (!adminUser) {
        return res.status(404).json({ error: 'Admin user not found' });
      }
      where.conversationId = createConversationId(req.user.id, adminUser.id);
    }

    const [messages, totalMessages] = await Promise.all([
      prisma.message.findMany({
        where,
        include: {
          sender: { select: { id: true, name: true, email: true } },
          receiver: { select: { id: true, name: true, email: true } },
          replyTo: { select: { id: true, text: true, senderId: true } }
        },
        orderBy: { timestamp: 'asc' },
        skip,
        take: limit
      }),
      prisma.message.count({ where })
    ]);

    res.json({
      messages: messages.map(formatMessage),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalMessages / limit),
        totalMessages,
        hasMore: skip + messages.length < totalMessages
      }
    });
  } catch (error) {
    console.error('Error fetching messages:', error);
    res.status(500).json({ error: error.message });
  }
});

// Lấy tin nhắn theo conversationId - Route riêng cho admin
router.get('/messages/conversation/:conversationId', async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Không có quyền xem conversation này' });
    }

    const { conversationId } = req.params;
    const limit = parseInt(req.query.limit) || 50;
    const page = parseInt(req.query.page) || 1;
    const skip = (page - 1) * limit;

    const [messages, totalMessages] = await Promise.all([
      prisma.message.findMany({
        where: { conversationId },
        include: {
          sender: { select: { id: true, name: true, email: true } },
          receiver: { select: { id: true, name: true, email: true } },
          replyTo: { select: { id: true, text: true, senderId: true } }
        },
        orderBy: { timestamp: 'asc' },
        skip,
        take: limit
      }),
      prisma.message.count({ where: { conversationId } })
    ]);

    res.json({
      messages: messages.map(formatMessage),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalMessages / limit),
        totalMessages,
        hasMore: skip + messages.length < totalMessages
      }
    });
  } catch (error) {
    console.error('Error fetching messages:', error);
    res.status(500).json({ error: error.message });
  }
});

// Đánh dấu tin nhắn trong conversation đã đọc
router.post('/messages/mark-conversation-read/:conversationId', async (req, res) => {
  try {
    const { conversationId } = req.params;

    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ admin mới có quyền đánh dấu tin nhắn đã đọc' });
    }

    const result = await prisma.message.updateMany({
      where: {
        conversationId,
        receiverId: req.user.id,
        status: { not: 'read' }
      },
      data: {
        status: 'read'
      }
    });

    if (req.io) {
      req.io.to('admin-room').emit('messagesMarkedAsRead', {
        conversationId,
        count: result.count
      });
      req.io.to(`conversation-${conversationId}`).emit('messagesMarkedAsRead', {
        conversationId,
        count: result.count
      });
    }

    res.json({
      message: `Đã đánh dấu ${result.count} tin nhắn là đã đọc`,
      count: result.count,
      conversationId
    });
  } catch (error) {
    console.error('Error marking conversation messages as read:', error);
    res.status(500).json({ error: error.message });
  }
});

// Gửi tin nhắn mới
router.post('/messages', async (req, res) => {
  try {
    const { text, image, replyTo, receiverId } = req.body;

    if (!text && !image) {
      return res.status(400).json({ error: 'Tin nhắn hoặc ảnh không thể trống' });
    }

    let receiver;
    const isAdmin = req.user.email === 'admin@gmail.com' || req.user.role === 'admin';

    if (isAdmin) {
      if (!receiverId) {
        return res.status(400).json({ error: 'receiverId is required for admin' });
      }
      receiver = await prisma.user.findUnique({ where: { id: String(receiverId) } });
    } else {
      receiver = await prisma.user.findUnique({ where: { email: 'admin@gmail.com' } });
    }

    if (!receiver) {
      return res.status(404).json({ error: 'Receiver not found' });
    }

    const conversationId = createConversationId(req.user.id, receiver.id);
    const senderRole = isAdmin ? 'admin' : 'client';

    const created = await prisma.message.create({
      data: {
        text: text?.trim() || '',
        image: image || null,
        senderId: req.user.id,
        receiverId: receiver.id,
        conversationId,
        senderRole,
        timestamp: new Date(),
        status: 'sent',
        replyToId: replyTo ? String(replyTo) : null
      },
      include: {
        sender: { select: { id: true, name: true, email: true } },
        receiver: { select: { id: true, name: true, email: true } },
        replyTo: { select: { id: true, text: true, senderId: true } }
      }
    });

    const savedMessage = formatMessage(created);

    if (req.io) {
      req.io.to(`conversation-${conversationId}`).emit('newMessage', savedMessage);
      req.io.to(`user-${req.user.id}`).emit('newMessage', savedMessage);
      req.io.to(`user-${receiver.id}`).emit('newMessage', savedMessage);

      if (senderRole === 'client') {
        req.io.to('admin-room').emit('newClientMessage', {
          message: savedMessage,
          sender: req.user,
          conversationId
        });
      }

      req.io.emit('newMessage', savedMessage);
    }

    res.status(201).json(savedMessage);
  } catch (error) {
    console.error('Error sending message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Sửa tin nhắn
router.put('/messages/:messageId', async (req, res) => {
  try {
    const { messageId } = req.params;
    const { text } = req.body;

    if (!text?.trim()) {
      return res.status(400).json({ error: 'Nội dung tin nhắn không thể trống' });
    }

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message) {
      return res.status(404).json({ error: 'Tin nhắn không tìm thấy' });
    }

    if (message.senderId !== req.user.id) {
      return res.status(403).json({ error: 'Không có quyền sửa tin nhắn này' });
    }

    const updated = await prisma.message.update({
      where: { id: messageId },
      data: {
        text: text.trim(),
        edited: true,
        editedAt: new Date()
      },
      include: {
        sender: { select: { id: true, name: true, email: true } },
        receiver: { select: { id: true, name: true, email: true } }
      }
    });

    const formatted = formatMessage(updated);

    if (req.io) {
      req.io.to(`conversation-${message.conversationId}`).emit('messageUpdated', formatted);
      req.io.to(`user-${message.senderId}`).emit('messageUpdated', formatted);
      req.io.to(`user-${message.receiverId}`).emit('messageUpdated', formatted);
    }

    res.json(formatted);
  } catch (error) {
    console.error('Error updating message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Xóa tin nhắn
router.delete('/messages/:messageId', async (req, res) => {
  try {
    const { messageId } = req.params;
    const message = await prisma.message.findUnique({ where: { id: messageId } });

    if (!message) {
      return res.status(404).json({ error: 'Tin nhắn không tìm thấy' });
    }

    if (message.senderId !== req.user.id) {
      return res.status(403).json({ error: 'Không có quyền xóa tin nhắn này' });
    }

    const { conversationId, senderId, receiverId } = message;

    await prisma.message.delete({ where: { id: messageId } });

    if (req.io) {
      req.io.to(`conversation-${conversationId}`).emit('messageDeleted', { messageId });
      req.io.to(`user-${senderId}`).emit('messageDeleted', { messageId });
      req.io.to(`user-${receiverId}`).emit('messageDeleted', { messageId });
      if (req.user.email === 'admin@gmail.com' || req.user.role === 'admin') {
        req.io.to('admin-room').emit('messageDeleted', { messageId });
      }
      req.io.emit('messageDeleted', { messageId });
    }

    res.json({
      message: 'Tin nhắn đã được xóa',
      messageId
    });
  } catch (error) {
    console.error('Error deleting message:', error);
    res.status(500).json({ error: error.message });
  }
});

// Lấy thống kê tin nhắn (chỉ admin)
router.get('/stats', async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ admin mới có quyền xem thống kê' });
    }

    const [grouped, totalMessages, distinctSenders] = await Promise.all([
      prisma.message.groupBy({
        by: ['senderRole'],
        _count: { id: true },
        _max: { timestamp: true }
      }),
      prisma.message.count(),
      prisma.message.findMany({
        distinct: ['senderId'],
        select: { senderId: true }
      })
    ]);

    const stats = grouped.map(g => ({
      _id: g.senderRole,
      count: g._count.id,
      lastMessage: g._max.timestamp
    }));

    res.json({
      totalMessages,
      totalUsers: distinctSenders.length,
      messagesByRole: stats,
      timestamp: new Date()
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ error: error.message });
  }
});

// Đánh dấu tất cả tin nhắn là đã đọc
router.post('/messages/mark-all-read', async (req, res) => {
  try {
    const result = await prisma.message.updateMany({
      where: {
        receiverId: req.user.id,
        status: { not: 'read' }
      },
      data: {
        status: 'read'
      }
    });

    if (req.io) {
      req.io.to(`user-${req.user.id}`).emit('allMessagesRead', {
        userId: req.user.id,
        count: result.count
      });
    }

    res.json({
      message: `Đã đánh dấu ${result.count} tin nhắn là đã đọc`,
      count: result.count
    });
  } catch (error) {
    console.error('Error marking messages as read:', error);
    res.status(500).json({ error: error.message });
  }
});

// Đánh dấu tin nhắn đã đọc cho client
router.post('/messages/mark-read', async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      const adminUser = await prisma.user.findUnique({ where: { email: 'admin@gmail.com' } });
      if (!adminUser) {
        return res.status(404).json({ error: 'Admin user not found' });
      }

      const result = await prisma.message.updateMany({
        where: {
          senderId: adminUser.id,
          receiverId: req.user.id,
          status: { not: 'read' }
        },
        data: {
          status: 'read'
        }
      });

      if (req.io) {
        req.io.to('admin-room').emit('clientReadMessages', {
          clientId: req.user.id,
          count: result.count
        });
        req.io.to(`user-${req.user.id}`).emit('messagesMarkedAsRead', {
          count: result.count
        });
      }

      res.json({
        message: `Đã đánh dấu ${result.count} tin nhắn là đã đọc`,
        count: result.count
      });
    } else {
      res.status(400).json({ error: 'Admin should use mark-conversation-read route' });
    }
  } catch (error) {
    console.error('Error marking messages as read:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;