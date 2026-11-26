// backend/routes/admin/notifications.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');

router.use(protect, adminAuth);

let notificationsStore = [];

// Get notifications
router.get('/', async (req, res) => {
  try {
    const notifications = [];
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);

    const recentOrders = await prisma.order.findMany({
      where: {
        createdAt: { gte: yesterday },
        orderStatus: { in: ['pending', 'cancelled'] }
      },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10
    });

    recentOrders.forEach(order => {
      const isNew = order.orderStatus === 'pending';
      notifications.push({
        _id: `order_${order.id}`,
        type: 'new_order',
        title: isNew ? 'Đơn hàng mới' : 'Đơn hàng bị hủy',
        message: `Đơn hàng #${order.id.slice(-8)} từ ${order.user?.name || 'Khách hàng'} ${isNew ? '' : '(Đã hủy)'}`,
        read: notificationsStore.includes(`order_${order.id}`),
        createdAt: order.createdAt,
        data: {
          orderId: order.id,
          orderStatus: order.orderStatus
        }
      });
    });

    const adminUser = await prisma.user.findUnique({ where: { email: 'admin@gmail.com' } });
    if (adminUser) {
      const unreadMessages = await prisma.message.findMany({
        where: {
          receiverId: adminUser.id,
          status: { not: 'read' }
        },
        include: { sender: { select: { name: true } } },
        orderBy: { timestamp: 'desc' },
        take: 5
      });

      const messagesByConversation = {};
      unreadMessages.forEach(msg => {
        if (!messagesByConversation[msg.conversationId]) {
          messagesByConversation[msg.conversationId] = {
            count: 1,
            lastMessage: msg,
            senderName: msg.sender?.name || 'Khách hàng'
          };
        } else {
          messagesByConversation[msg.conversationId].count++;
        }
      });

      Object.entries(messagesByConversation).forEach(([conversationId, data]) => {
        notifications.push({
          _id: `msg_${conversationId}`,
          type: 'new_message',
          title: 'Tin nhắn mới',
          message: `${data.count} tin nhắn mới từ ${data.senderName}`,
          read: notificationsStore.includes(`msg_${conversationId}`),
          createdAt: data.lastMessage.timestamp,
          data: { conversationId }
        });
      });
    }

    notifications.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json(notifications);
  } catch (error) {
    console.error('Error fetching notifications:', error);
    res.status(500).json({ message: error.message });
  }
});

// Mark notification as read
router.patch('/:id/read', async (req, res) => {
  try {
    const { id } = req.params;
    if (!notificationsStore.includes(id)) {
      notificationsStore.push(id);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Mark all as read
router.patch('/mark-all-read', async (req, res) => {
  try {
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;