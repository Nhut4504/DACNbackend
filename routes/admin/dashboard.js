// backend/routes/admin/dashboard.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');
const { safeParseJson } = require('../../utils/prismaFormatters');

router.use(protect, adminAuth);

// Get dashboard statistics
router.get('/stats', async (req, res) => {
  try {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const twelveMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 11, 1);
    const sevenDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);

    const [
      allOrders,
      totalCustomers,
      newCustomersThisMonth,
      lastMonthCustomers,
      allProducts,
      recentOrdersRaw,
      carts
    ] = await Promise.all([
      prisma.order.findMany({
        include: {
          items: { include: { product: true } }
        }
      }),
      prisma.user.count({ where: { role: { not: 'admin' } } }),
      prisma.user.count({
        where: { role: { not: 'admin' }, createdAt: { gte: startOfMonth } }
      }),
      prisma.user.count({
        where: {
          role: { not: 'admin' },
          createdAt: { gte: startOfLastMonth, lt: startOfMonth }
        }
      }),
      prisma.product.findMany({ include: { stock: true } }),
      prisma.order.findMany({
        include: { user: { select: { name: true, email: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10
      }),
      prisma.cart.findMany({
        where: { updatedAt: { lt: thirtyDaysAgo } },
        include: { items: true }
      })
    ]);

    const deliveredOrdersList = allOrders.filter(o => o.orderStatus === 'delivered');

    // Revenue metrics (ONLY delivered orders)
    const totalRevenue = deliveredOrdersList.reduce((sum, o) => sum + o.totalAmount, 0);
    const todayRevenue = deliveredOrdersList
      .filter(o => o.deliveredAt && new Date(o.deliveredAt) >= startOfToday)
      .reduce((sum, o) => sum + o.totalAmount, 0);

    // Order counts
    const totalOrders = allOrders.length;
    const pendingOrders = allOrders.filter(o => o.orderStatus === 'pending').length;
    const processingOrders = allOrders.filter(o => o.orderStatus === 'processing').length;
    const shippedOrders = allOrders.filter(o => o.orderStatus === 'shipped').length;
    const deliveredOrders = deliveredOrdersList.length;
    const cancelledOrders = allOrders.filter(o => o.orderStatus === 'cancelled').length;
    const todayOrders = allOrders.filter(o => new Date(o.createdAt) >= startOfToday).length;

    // Active users (distinct users with orders in last 30 days)
    const activeUserSet = new Set(
      allOrders
        .filter(o => new Date(o.createdAt) >= thirtyDaysAgo)
        .map(o => o.userId)
    );

    // Low stock products
    const totalProducts = allProducts.length;
    const lowStockCount = allProducts.filter(p => {
      const totalStock = p.stock.reduce((sum, s) => sum + s.quantity, 0);
      return totalStock < 10;
    }).length;

    // Top selling products (delivered orders)
    const topProductMap = new Map();
    deliveredOrdersList.forEach(order => {
      order.items.forEach(item => {
        if (!item.product) return;
        const pid = item.productId;
        const entry = topProductMap.get(pid) || {
          _id: pid,
          totalSold: 0,
          revenue: 0,
          product: {
            _id: item.product.id,
            name: item.product.name,
            price: item.product.price,
            images: safeParseJson(item.product.images, []),
            category: item.product.category,
            brand: item.product.brand,
            rating: item.product.rating
          }
        };
        entry.totalSold += item.quantity;
        entry.revenue += item.quantity * item.price;
        topProductMap.set(pid, entry);
      });
    });

    const topProducts = Array.from(topProductMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    // Monthly revenue (last 12 months)
    const completeMonthlyRevenue = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const year = d.getFullYear();
      const month = d.getMonth() + 1;

      const matched = deliveredOrdersList.filter(o => {
        const refDate = o.deliveredAt ? new Date(o.deliveredAt) : new Date(o.createdAt);
        return (
          refDate >= twelveMonthsAgo &&
          refDate.getFullYear() === year &&
          refDate.getMonth() + 1 === month
        );
      });

      const rev = matched.reduce((s, o) => s + o.totalAmount, 0);
      completeMonthlyRevenue.push({
        _id: { year, month },
        revenue: rev,
        orders: matched.length,
        avgOrderValue: matched.length > 0 ? rev / matched.length : 0
      });
    }

    // Weekly revenue (last 7 days)
    const weeklyMap = new Map();
    deliveredOrdersList
      .filter(o => o.deliveredAt && new Date(o.deliveredAt) >= sevenDaysAgo)
      .forEach(o => {
        const d = new Date(o.deliveredAt);
        const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
        const entry = weeklyMap.get(key) || {
          _id: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
          revenue: 0,
          orders: 0
        };
        entry.revenue += o.totalAmount;
        entry.orders += 1;
        weeklyMap.set(key, entry);
      });

    const weeklyRevenue = Array.from(weeklyMap.values()).sort(
      (a, b) =>
        new Date(a._id.year, a._id.month - 1, a._id.day) -
        new Date(b._id.year, b._id.month - 1, b._id.day)
    );

    // Growth calculations
    const lastMonthTotal =
      deliveredOrdersList
        .filter(
          o =>
            o.deliveredAt &&
            new Date(o.deliveredAt) >= startOfLastMonth &&
            new Date(o.deliveredAt) < startOfMonth
        )
        .reduce((s, o) => s + o.totalAmount, 0) || 1;

    const thisMonthTotal = deliveredOrdersList
      .filter(o => o.deliveredAt && new Date(o.deliveredAt) >= startOfMonth)
      .reduce((s, o) => s + o.totalAmount, 0);

    const revenueGrowth = ((thisMonthTotal - lastMonthTotal) / lastMonthTotal) * 100;

    const lastMonthOrdersCount = allOrders.filter(
      o => new Date(o.createdAt) >= startOfLastMonth && new Date(o.createdAt) < startOfMonth
    ).length;
    const thisMonthOrdersCount = allOrders.filter(
      o => new Date(o.createdAt) >= startOfMonth
    ).length;
    const orderGrowth =
      lastMonthOrdersCount > 0
        ? ((thisMonthOrdersCount - lastMonthOrdersCount) / lastMonthOrdersCount) * 100
        : 0;

    const customerGrowth =
      lastMonthCustomers > 0
        ? ((newCustomersThisMonth - lastMonthCustomers) / lastMonthCustomers) * 100
        : 0;

    const avgOrderValue = deliveredOrders > 0 ? Math.round(totalRevenue / deliveredOrders) : 0;

    // Recent orders
    const formattedRecentOrders = recentOrdersRaw.map(order => ({
      orderNumber: `ORD${order.id.slice(-8).toUpperCase()}`,
      customerName: order.user?.name || 'Unknown',
      customerEmail: order.user?.email || '',
      totalAmount: order.totalAmount,
      status: order.orderStatus,
      paymentMethod: order.paymentMethod,
      createdAt: order.createdAt
    }));

    // Category performance (delivered orders)
    const catMap = new Map();
    deliveredOrdersList.forEach(order => {
      order.items.forEach(item => {
        const cat = item.product?.category || 'Other';
        const entry = catMap.get(cat) || { _id: cat, revenue: 0, orders: 0, quantity: 0 };
        entry.revenue += item.quantity * item.price;
        entry.orders += 1;
        entry.quantity += item.quantity;
        catMap.set(cat, entry);
      });
    });

    const categoryPerformance = Array.from(catMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    // Payment method stats
    const pmMap = new Map();
    allOrders.forEach(order => {
      const pm = order.paymentMethod || 'unknown';
      const entry = pmMap.get(pm) || { _id: pm, count: 0, revenue: 0 };
      entry.count += 1;
      if (order.orderStatus === 'delivered') {
        entry.revenue += order.totalAmount;
      }
      pmMap.set(pm, entry);
    });
    const paymentMethodStats = Array.from(pmMap.values()).sort((a, b) => b.count - a.count);

    // Abandoned carts
    const abandonedCarts = carts.filter(c => c.items && c.items.length > 0).length;

    res.json({
      totalRevenue,
      todayRevenue,
      revenueGrowth: Math.round(revenueGrowth * 100) / 100,
      avgOrderValue,
      totalOrders,
      pendingOrders,
      processingOrders,
      shippedOrders,
      deliveredOrders,
      cancelledOrders,
      todayOrders,
      orderGrowth: Math.round(orderGrowth * 100) / 100,
      totalCustomers,
      newCustomersThisMonth,
      activeUsers: activeUserSet.size,
      customerGrowth: Math.round(customerGrowth * 100) / 100,
      totalProducts,
      lowStockCount,
      topProducts,
      monthlyRevenue: completeMonthlyRevenue,
      weeklyRevenue,
      recentOrders: formattedRecentOrders,
      categoryPerformance,
      paymentMethodStats,
      abandonedCarts
    });
  } catch (error) {
    console.error('Dashboard stats error:', error);
    res.status(500).json({
      message: 'Error fetching dashboard statistics',
      error: error.message
    });
  }
});

// Get real-time stats
router.get('/stats/realtime', async (req, res) => {
  try {
    const now = new Date();
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);

    const [recentOrders, recentUsers, recentViews] = await Promise.all([
      prisma.order.count({ where: { createdAt: { gte: fiveMinutesAgo } } }),
      prisma.user.count({
        where: { lastLoginDate: { gte: fiveMinutesAgo }, role: { not: 'admin' } }
      }),
      prisma.userViewHistory.count({ where: { viewedAt: { gte: fiveMinutesAgo } } })
    ]);

    res.json({
      recentOrders,
      recentUsers,
      recentViews,
      timestamp: now
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get hourly stats for today
router.get('/stats/hourly', async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const orders = await prisma.order.findMany({
      where: {
        deliveredAt: { gte: today },
        orderStatus: 'delivered'
      },
      select: { deliveredAt: true, totalAmount: true }
    });

    const hourMap = new Map();
    orders.forEach(o => {
      const hour = new Date(o.deliveredAt).getHours();
      const entry = hourMap.get(hour) || { revenue: 0, orders: 0 };
      entry.revenue += o.totalAmount;
      entry.orders += 1;
      hourMap.set(hour, entry);
    });

    const completeHourlyData = [];
    for (let hour = 0; hour < 24; hour++) {
      const hourData = hourMap.get(hour);
      completeHourlyData.push({
        label: `${hour}:00`,
        revenue: hourData?.revenue || 0,
        orders: hourData?.orders || 0
      });
    }

    res.json(completeHourlyData);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get detailed order analytics
router.get('/analytics/orders', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const where = {};
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }

    const orders = await prisma.order.findMany({ where });

    const hourMap = new Map();
    const dowMap = new Map();
    const processingDaysList = [];

    orders.forEach(o => {
      const created = new Date(o.createdAt);
      const hour = created.getHours();
      const dow = created.getDay() + 1;
      const rev = o.orderStatus === 'delivered' ? o.totalAmount : 0;

      const hEntry = hourMap.get(hour) || { _id: hour, count: 0, revenue: 0 };
      hEntry.count += 1;
      hEntry.revenue += rev;
      hourMap.set(hour, hEntry);

      const dEntry = dowMap.get(dow) || { _id: dow, count: 0, revenue: 0 };
      dEntry.count += 1;
      dEntry.revenue += rev;
      dowMap.set(dow, dEntry);

      if (o.orderStatus === 'delivered' && o.deliveredAt) {
        const days = (new Date(o.deliveredAt) - created) / (1000 * 60 * 60 * 24);
        processingDaysList.push(days);
      }
    });

    const processingTime =
      processingDaysList.length > 0
        ? [
            {
              _id: null,
              avgProcessingDays:
                processingDaysList.reduce((a, b) => a + b, 0) / processingDaysList.length,
              minProcessingDays: Math.min(...processingDaysList),
              maxProcessingDays: Math.max(...processingDaysList)
            }
          ]
        : [];

    res.json({
      hourlyDistribution: Array.from(hourMap.values()).sort((a, b) => a._id - b._id),
      dayOfWeekDistribution: Array.from(dowMap.values()).sort((a, b) => a._id - b._id),
      processingTime
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get customer analytics
router.get('/analytics/customers', async (req, res) => {
  try {
    const customers = await prisma.user.findMany({
      where: { role: { not: 'admin' } },
      select: {
        name: true,
        email: true,
        totalSpent: true,
        totalOrders: true,
        averageOrderValue: true,
        lastPurchaseDate: true,
        createdAt: true
      }
    });

    const boundaries = [0, 1000000, 5000000, 10000000, 50000000, 100000000];
    const buckets = new Map();

    customers.forEach(c => {
      const spent = c.totalSpent || 0;
      let bucketKey = 'Other';
      for (let i = 0; i < boundaries.length - 1; i++) {
        if (spent >= boundaries[i] && spent < boundaries[i + 1]) {
          bucketKey = boundaries[i];
          break;
        }
      }
      const entry = buckets.get(bucketKey) || { _id: bucketKey, count: 0, totalOrdersSum: 0 };
      entry.count += 1;
      entry.totalOrdersSum += c.totalOrders || 0;
      buckets.set(bucketKey, entry);
    });

    const lifetimeValue = Array.from(buckets.values()).map(b => ({
      _id: b._id,
      count: b.count,
      avgOrders: b.count > 0 ? b.totalOrdersSum / b.count : 0
    }));

    const topCustomers = [...customers]
      .sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0))
      .slice(0, 10)
      .map(c => ({
        name: c.name,
        email: c.email,
        totalSpent: c.totalSpent || 0,
        totalOrders: c.totalOrders || 0,
        avgOrderValue: c.averageOrderValue || 0,
        lastPurchase: c.lastPurchaseDate
      }));

    const regMap = new Map();
    customers.forEach(c => {
      const d = new Date(c.createdAt);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
      const entry = regMap.get(key) || {
        _id: { year: d.getFullYear(), month: d.getMonth() + 1 },
        count: 0
      };
      entry.count += 1;
      regMap.set(key, entry);
    });

    const registrationTrend = Array.from(regMap.values())
      .sort((a, b) => a._id.year - b._id.year || a._id.month - b._id.month)
      .slice(0, 12);

    res.json({
      lifetimeValue,
      topCustomers,
      registrationTrend
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;