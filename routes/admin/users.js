// backend/routes/admin/users.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');
const { formatUser, formatProduct, safeParseJson } = require('../../utils/prismaFormatters');

router.use(protect, adminAuth);

// Helper function to calculate user analytics - ONLY FOR DELIVERED ORDERS
const calculateUserAnalytics = async (userId) => {
  const orders = await prisma.order.findMany({
    where: { userId, orderStatus: 'delivered' },
    orderBy: { createdAt: 'desc' }
  });

  const totalOrders = orders.length;
  const totalSpent = orders.reduce((sum, order) => sum + order.totalAmount, 0);
  const averageOrderValue = totalOrders > 0 ? totalSpent / totalOrders : 0;
  const lastPurchaseDate = orders.length > 0 ? orders[0].createdAt : null;

  return {
    totalSpent,
    totalOrders,
    averageOrderValue,
    lastPurchaseDate
  };
};

// Get all users with pagination and analytics
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || '';

    const where = {
      email: { not: 'admin@gmail.com' },
      ...(search
        ? {
            OR: [
              { name: { contains: search } },
              { email: { contains: search } }
            ]
          }
        : {})
    };

    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit
      })
    ]);

    const usersWithAnalytics = await Promise.all(
      users.map(async user => {
        const analytics = await calculateUserAnalytics(user.id);
        const formatted = formatUser(user);
        return {
          ...formatted,
          analytics: {
            ...formatted.analytics,
            ...analytics
          }
        };
      })
    );

    res.json({
      users: usersWithAnalytics,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching users:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user analytics summary
router.get('/analytics/summary', async (req, res) => {
  try {
    const [totalUsers, deliveredOrders] = await Promise.all([
      prisma.user.count({ where: { email: { not: 'admin@gmail.com' } } }),
      prisma.order.findMany({
        where: { orderStatus: 'delivered' },
        select: { totalAmount: true }
      })
    ]);

    const totalOrders = deliveredOrders.length;
    const totalRevenue = deliveredOrders.reduce((s, o) => s + o.totalAmount, 0);
    const avgOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;

    res.json({
      totalUsers,
      totalOrders,
      totalRevenue,
      avgOrderValue
    });
  } catch (error) {
    console.error('Error fetching analytics summary:', error);
    res.status(500).json({ message: error.message });
  }
});

// Ping endpoint to update user activity
router.post('/ping', async (req, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastLoginDate: new Date() }
    });
    res.json({ success: true });
  } catch (error) {
    console.error('Ping error:', error);
    res.json({ success: false });
  }
});

// Get user details with orders and analytics
router.get('/:id', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const rawOrders = await prisma.order.findMany({
      where: { userId: user.id },
      include: {
        items: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const orders = rawOrders.map(o => ({
      ...o,
      _id: o.id,
      shippingAddress: safeParseJson(o.shippingAddress, o.shippingAddress),
      items: o.items.map(item => ({
        ...item,
        _id: item.id,
        product: item.product ? formatProduct(item.product) : item.productId
      }))
    }));

    const analytics = await calculateUserAnalytics(user.id);
    const formatted = formatUser(user);

    res.json({
      user: {
        ...formatted,
        analytics: { ...formatted.analytics, ...analytics }
      },
      orders
    });
  } catch (error) {
    console.error('Error fetching user details:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update user
router.put('/:id', async (req, res) => {
  try {
    const { name, email, phone, address } = req.body;

    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (email && email !== user.email) {
      const existingUser = await prisma.user.findFirst({
        where: { email, id: { not: user.id } }
      });
      if (existingUser) {
        return res.status(400).json({ message: 'Email already exists' });
      }
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        name: name || user.name,
        email: email || user.email,
        phone: phone !== undefined ? phone : user.phone,
        address:
          address !== undefined
            ? typeof address === 'object'
              ? JSON.stringify(address)
              : address
            : user.address
      }
    });

    const analytics = await calculateUserAnalytics(user.id);
    const formatted = formatUser(updated);

    res.json({
      ...formatted,
      analytics: { ...formatted.analytics, ...analytics }
    });
  } catch (error) {
    console.error('Error updating user:', error);
    if (error.code === 'P2002') {
      return res.status(400).json({ message: 'Email already exists' });
    }
    res.status(500).json({ message: error.message });
  }
});

// Delete user
router.delete('/:id', async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const orderCount = await prisma.order.count({ where: { userId: user.id } });
    if (orderCount > 0) {
      return res.status(400).json({
        message: 'Không thể xóa khách hàng có đơn hàng'
      });
    }

    await prisma.user.delete({ where: { id: user.id } });
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;