// backend/routes/admin/recommendations.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');

router.use(protect, adminAuth);

const config = {
  analytics: {
    refreshInterval: 5 * 60 * 1000,
    segmentationPeriods: {
      realtime: 15 * 60 * 1000,
      daily: 24 * 60 * 60 * 1000,
      weekly: 7 * 24 * 60 * 60 * 1000,
      monthly: 30 * 24 * 60 * 60 * 1000
    }
  },
  churnRisk: {
    weights: {
      lastActivity: 0.3,
      purchasePattern: 0.25,
      cartBehavior: 0.15,
      engagement: 0.2,
      searchBehavior: 0.1
    },
    thresholds: {
      high: 70,
      medium: 40,
      low: 20
    }
  }
};

class AnalyticsCache {
  constructor() {
    this.cache = new Map();
    this.lastUpdate = new Map();
  }

  get(key) {
    const cached = this.cache.get(key);
    const lastUpdate = this.lastUpdate.get(key) || 0;
    if (cached && Date.now() - lastUpdate < config.analytics.refreshInterval) {
      return cached;
    }
    return null;
  }

  set(key, data) {
    this.cache.set(key, data);
    this.lastUpdate.set(key, Date.now());
  }

  invalidate(pattern = null) {
    if (pattern) {
      for (const key of this.cache.keys()) {
        if (key.includes(pattern)) {
          this.cache.delete(key);
          this.lastUpdate.delete(key);
        }
      }
    } else {
      this.cache.clear();
      this.lastUpdate.clear();
    }
  }
}

const analyticsCache = new AnalyticsCache();

// Get comprehensive dashboard analytics
router.get('/dashboard', async (req, res) => {
  try {
    const cacheKey = 'dashboard_analytics';
    const cached = analyticsCache.get(cacheKey);
    if (cached) return res.json(cached);

    const now = new Date();
    const periods = {
      today: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      yesterday: new Date(Date.now() - 24 * 60 * 60 * 1000),
      weekAgo: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      monthAgo: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      thirtyDaysAgo: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    };

    const [
      userMetrics,
      productMetrics,
      behaviorMetrics,
      revenueMetrics,
      systemHealth,
      wishlistMetrics,
      totalGenerated,
      conversionRate,
      topPerformers
    ] = await Promise.all([
      getUserMetrics(periods),
      getProductMetrics(),
      getBehaviorMetrics(periods),
      getRevenueMetrics(periods),
      getSystemHealth(),
      getWishlistMetrics(periods),
      getRecommendationCount(),
      getRecommendationConversion(),
      getTopPerformingRecommendations()
    ]);

    const dashboard = {
      timestamp: new Date(),
      userMetrics,
      productMetrics,
      behaviorMetrics,
      revenueMetrics,
      systemHealth,
      wishlistMetrics,
      recommendations: {
        totalGenerated,
        conversionRate,
        topPerformers
      }
    };

    analyticsCache.set(cacheKey, dashboard);
    res.json(dashboard);
  } catch (error) {
    console.error('Dashboard analytics error:', error);
    res.status(500).json({
      message: error.message,
      fallback: getEmptyDashboard()
    });
  }
});

// Get real-time user segmentation
router.get('/segmentation', async (req, res) => {
  try {
    const segments = await getUserSegments();
    res.json(segments);
  } catch (error) {
    console.error('Segmentation error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get personalization effectiveness metrics
router.get('/personalization-metrics', async (req, res) => {
  try {
    const { period = 'weekly' } = req.query;
    const metrics = await getPersonalizationMetrics(period);
    res.json(metrics);
  } catch (error) {
    console.error('Personalization metrics error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Enhanced churn prediction
router.post('/predict-churn/advanced', async (req, res) => {
  try {
    const {
      includeRecommendations = true,
      segmentSize = 'all',
      riskLevel = 'all'
    } = req.body;

    const predictions = await advancedChurnPrediction({
      includeRecommendations,
      segmentSize,
      riskLevel
    });

    res.json(predictions);
  } catch (error) {
    console.error('Advanced churn prediction error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get recommendation performance by algorithm
router.get('/algorithm-performance', async (req, res) => {
  try {
    const { days = 30 } = req.query;
    const performance = await getAlgorithmPerformance(Number(days));
    res.json(performance);
  } catch (error) {
    console.error('Algorithm performance error:', error);
    res.status(500).json({ message: error.message });
  }
});

// A/B testing results
router.get('/ab-testing', async (req, res) => {
  try {
    res.json({
      tests: [
        {
          id: 'test_001',
          name: 'Collaborative vs Content-Based',
          status: 'completed',
          startDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
          endDate: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          variants: [
            {
              name: 'Collaborative',
              users: 500,
              conversions: 45,
              conversionRate: 9.0,
              avgOrderValue: 450000
            },
            {
              name: 'Content-Based',
              users: 500,
              conversions: 52,
              conversionRate: 10.4,
              avgOrderValue: 480000
            }
          ],
          winner: 'Content-Based',
          confidence: 95.2
        }
      ]
    });
  } catch (error) {
    console.error('A/B testing error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user journey analysis
router.get('/user-journey/:userId', async (req, res) => {
  try {
    const journey = await analyzeUserJourney(req.params.userId);
    res.json(journey);
  } catch (error) {
    console.error('User journey error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Export analytics data
router.get('/export/:type', async (req, res) => {
  try {
    const { type } = req.params;
    const { format = 'json', startDate, endDate } = req.query;

    const data = await exportAnalytics(type, { startDate, endDate });

    if (format === 'csv') {
      const csv = convertToCSV(data);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename=analytics-${type}-${Date.now()}.csv`
      );
      res.send('\uFEFF' + csv);
    } else {
      res.json(data);
    }
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ message: error.message });
  }
});

// ==================== HELPER FUNCTIONS ====================

async function getUserMetrics(periods) {
  const [totalUsers, newUsers, activeUsers, churnedUsers, segments, daily, weekly, monthly] =
    await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { createdAt: { gte: periods.monthAgo } } }),
      prisma.user.count({ where: { lastLoginDate: { gte: periods.weekAgo } } }),
      prisma.user.count({
        where: {
          lastLoginDate: { lt: periods.monthAgo },
          totalOrders: { gt: 0 }
        }
      }),
      getUserSegmentCounts(),
      calculateGrowthRate('daily'),
      calculateGrowthRate('weekly'),
      calculateGrowthRate('monthly')
    ]);

  return {
    total: totalUsers,
    new: newUsers,
    active: activeUsers,
    churned: churnedUsers,
    activeRate: totalUsers > 0 ? ((activeUsers / totalUsers) * 100).toFixed(2) : '0',
    churnRate: totalUsers > 0 ? ((churnedUsers / totalUsers) * 100).toFixed(2) : '0',
    segments,
    growth: { daily, weekly, monthly }
  };
}

async function getProductMetrics() {
  const products = await prisma.product.findMany({
    select: {
      id: true,
      name: true,
      category: true,
      viewCount: true,
      totalOrders: true,
      rating: true
    }
  });

  const topViewed = [...products]
    .sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0))
    .slice(0, 10)
    .map(p => ({ ...p, _id: p.id }));

  const topConverting = products
    .filter(p => (p.viewCount || 0) > 0 && (p.totalOrders || 0) > 0)
    .map(p => ({
      ...p,
      _id: p.id,
      conversionRate: (p.totalOrders / p.viewCount) * 100
    }))
    .sort((a, b) => b.conversionRate - a.conversionRate)
    .slice(0, 10);

  const catMap = new Map();
  products.forEach(p => {
    const cat = p.category || 'Other';
    const entry = catMap.get(cat) || {
      _id: cat,
      products: 0,
      totalViews: 0,
      totalOrders: 0,
      ratingSum: 0
    };
    entry.products += 1;
    entry.totalViews += p.viewCount || 0;
    entry.totalOrders += p.totalOrders || 0;
    entry.ratingSum += p.rating || 0;
    catMap.set(cat, entry);
  });

  const categoryPerformance = Array.from(catMap.values())
    .map(c => ({
      _id: c._id,
      products: c.products,
      totalViews: c.totalViews,
      totalOrders: c.totalOrders,
      avgRating: c.products > 0 ? c.ratingSum / c.products : 0
    }))
    .sort((a, b) => b.totalOrders - a.totalOrders);

  return { topViewed, topConverting, categoryPerformance };
}

async function getBehaviorMetrics(periods) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [views, searches, carts, dailyActivity] = await Promise.all([
    prisma.userViewHistory.findMany({ where: { viewedAt: { gte: periods.weekAgo } } }),
    prisma.userSearchHistory.findMany({ where: { searchedAt: { gte: periods.weekAgo } } }),
    prisma.userCartAddition.findMany({ where: { timestamp: { gte: periods.weekAgo } } }),
    getDailyActivity(thirtyDaysAgo)
  ]);

  const vpMap = new Map();
  views.forEach(v => {
    const d = new Date(v.viewedAt);
    const key = `${d.getHours()}_${d.getDay() + 1}`;
    const entry = vpMap.get(key) || {
      _id: { hour: d.getHours(), dayOfWeek: d.getDay() + 1 },
      count: 0
    };
    entry.count += 1;
    vpMap.set(key, entry);
  });

  const spMap = new Map();
  searches.forEach(s => {
    const entry = spMap.get(s.query) || { _id: s.query, count: 0 };
    entry.count += 1;
    spMap.set(s.query, entry);
  });

  const userCartMap = new Map();
  carts.forEach(c => {
    const entry = userCartMap.get(c.userId) || { adds: 0, removals: 0 };
    entry.adds += 1;
    if (c.removed) entry.removals += 1;
    userCartMap.set(c.userId, entry);
  });

  const totalCartUsers = userCartMap.size;
  const totalAdds = Array.from(userCartMap.values()).reduce((s, u) => s + u.adds, 0);
  const totalRemovals = Array.from(userCartMap.values()).reduce((s, u) => s + u.removals, 0);

  return {
    viewPatterns: Array.from(vpMap.values()).sort((a, b) => b.count - a.count),
    searchPatterns: Array.from(spMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
    cartPatterns:
      totalCartUsers > 0
        ? [
            {
              _id: null,
              avgAdditions: totalAdds / totalCartUsers,
              avgRemovals: totalRemovals / totalCartUsers,
              totalUsers: totalCartUsers
            }
          ]
        : [],
    dailyActivity
  };
}

async function getDailyActivity(startDate) {
  try {
    const [views, searches, cartAdds, purchases] = await Promise.all([
      prisma.userViewHistory.findMany({
        where: { viewedAt: { gte: startDate } },
        select: { viewedAt: true }
      }),
      prisma.userSearchHistory.findMany({
        where: { searchedAt: { gte: startDate } },
        select: { searchedAt: true }
      }),
      prisma.userCartAddition.findMany({
        where: { timestamp: { gte: startDate } },
        select: { timestamp: true }
      }),
      prisma.order.findMany({
        where: { createdAt: { gte: startDate } },
        select: { createdAt: true }
      })
    ]);

    const dailyMap = new Map();
    for (let d = new Date(startDate); d <= new Date(); d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      dailyMap.set(dateStr, {
        date: dateStr,
        views: 0,
        searches: 0,
        cartAdds: 0,
        purchases: 0
      });
    }

    views.forEach(item => {
      const k = new Date(item.viewedAt).toISOString().split('T')[0];
      if (dailyMap.has(k)) dailyMap.get(k).views += 1;
    });
    searches.forEach(item => {
      const k = new Date(item.searchedAt).toISOString().split('T')[0];
      if (dailyMap.has(k)) dailyMap.get(k).searches += 1;
    });
    cartAdds.forEach(item => {
      const k = new Date(item.timestamp).toISOString().split('T')[0];
      if (dailyMap.has(k)) dailyMap.get(k).cartAdds += 1;
    });
    purchases.forEach(item => {
      const k = new Date(item.createdAt).toISOString().split('T')[0];
      if (dailyMap.has(k)) dailyMap.get(k).purchases += 1;
    });

    return Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  } catch (error) {
    console.error('Error getting daily activity:', error);
    return [];
  }
}

async function getWishlistMetrics(periods) {
  try {
    const [totalWishlistItems, monthlyWishlistAdds, allWishlists] = await Promise.all([
      prisma.userWishlist.count(),
      prisma.userWishlist.count({ where: { addedAt: { gte: periods.monthAgo } } }),
      prisma.userWishlist.findMany({
        include: { product: { select: { id: true, name: true, category: true } } }
      })
    ]);

    const prodMap = new Map();
    allWishlists.forEach(w => {
      if (!w.product) return;
      const entry = prodMap.get(w.productId) || {
        _id: w.productId,
        name: w.product.name,
        category: w.product.category,
        wishlistCount: 0
      };
      entry.wishlistCount += 1;
      prodMap.set(w.productId, entry);
    });

    const topWishlistedProducts = Array.from(prodMap.values())
      .sort((a, b) => b.wishlistCount - a.wishlistCount)
      .slice(0, 10);

    return {
      totalWishlistItems,
      monthlyWishlistAdds,
      topWishlistedProducts
    };
  } catch (error) {
    console.error('Error getting wishlist metrics:', error);
    return { totalWishlistItems: 0, monthlyWishlistAdds: 0, topWishlistedProducts: [] };
  }
}

async function getRevenueMetrics(periods) {
  const orders = await prisma.order.findMany({
    where: { createdAt: { gte: periods.monthAgo } },
    include: {
      user: { select: { id: true, _count: { select: { viewHistory: true } } } }
    }
  });

  const summarize = list => {
    if (list.length === 0) return [];
    const rev = list.reduce((s, o) => s + o.totalAmount, 0);
    return [{ _id: null, revenue: rev, orders: list.length, avgOrderValue: rev / list.length }];
  };

  const dailyOrders = orders.filter(o => new Date(o.createdAt) >= periods.today);
  const weeklyOrders = orders.filter(o => new Date(o.createdAt) >= periods.weekAgo);

  const sourceMap = new Map();
  weeklyOrders.forEach(o => {
    const type = (o.user?._count?.viewHistory || 0) > 10 ? 'returning' : 'new';
    const entry = sourceMap.get(type) || { _id: type, revenue: 0, orders: 0 };
    entry.revenue += o.totalAmount;
    entry.orders += 1;
    sourceMap.set(type, entry);
  });

  return {
    daily: summarize(dailyOrders),
    weekly: summarize(weeklyOrders),
    monthly: summarize(orders),
    bySource: Array.from(sourceMap.values())
  };
}

async function getSystemHealth() {
  const health = {
    database: 'healthy',
    recommendations: 'healthy',
    tracking: 'healthy',
    performance: {}
  };

  try {
    const start = Date.now();
    await prisma.user.findFirst();
    health.performance.dbResponseTime = Date.now() - start;

    const recentRecommendations = await prisma.userViewHistory.count({
      where: {
        source: 'recommendation',
        viewedAt: { gte: new Date(Date.now() - 60 * 60 * 1000) }
      }
    });
    health.recommendations = recentRecommendations > 0 ? 'healthy' : 'warning';

    const recentTracking = await prisma.user.count({
      where: { lastLoginDate: { gte: new Date(Date.now() - 15 * 60 * 1000) } }
    });
    health.tracking = recentTracking > 0 ? 'healthy' : 'warning';

    health.overall =
      health.database === 'healthy' &&
      health.recommendations === 'healthy' &&
      health.tracking === 'healthy'
        ? 'healthy'
        : 'warning';
  } catch (error) {
    health.overall = 'error';
    health.error = error.message;
  }

  return health;
}

async function getUserSegments() {
  const users = await prisma.user.findMany({
    include: { _count: { select: { viewHistory: true } } }
  });

  const segMap = new Map();
  users.forEach(u => {
    let seg = 'New';
    if ((u.totalSpent || 0) >= 5000000) seg = 'VIP';
    else if ((u.totalOrders || 0) >= 10) seg = 'Loyal';
    else if ((u.totalOrders || 0) >= 3) seg = 'Regular';
    else if ((u.totalOrders || 0) >= 1) seg = 'Occasional';
    else if ((u._count?.viewHistory || 0) >= 5) seg = 'Browser';

    const entry = segMap.get(seg) || {
      _id: seg,
      count: 0,
      spentSum: 0,
      ordersSum: 0,
      users: []
    };
    entry.count += 1;
    entry.spentSum += u.totalSpent || 0;
    entry.ordersSum += u.totalOrders || 0;
    if (entry.users.length < 5) {
      entry.users.push({ _id: u.id, name: u.name, email: u.email });
    }
    segMap.set(seg, entry);
  });

  return Array.from(segMap.values())
    .map(s => ({
      _id: s._id,
      count: s.count,
      avgSpent: s.count > 0 ? s.spentSum / s.count : 0,
      avgOrders: s.count > 0 ? s.ordersSum / s.count : 0,
      users: s.users
    }))
    .sort((a, b) => b.avgSpent - a.avgSpent);
}

async function getUserSegmentCounts() {
  const segments = await getUserSegments();
  return segments.reduce((acc, seg) => {
    acc[seg._id] = seg.count;
    return acc;
  }, {});
}

async function calculateGrowthRate(period) {
  const now = new Date();
  let currentStart, previousStart, previousEnd;

  if (period === 'daily') {
    currentStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    previousEnd = new Date(currentStart);
    previousStart = new Date(previousEnd.getTime() - 24 * 60 * 60 * 1000);
  } else if (period === 'weekly') {
    currentStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    previousEnd = new Date(currentStart);
    previousStart = new Date(previousEnd.getTime() - 7 * 24 * 60 * 60 * 1000);
  } else {
    currentStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    previousEnd = new Date(currentStart);
    previousStart = new Date(previousEnd.getTime() - 30 * 24 * 60 * 60 * 1000);
  }

  const [current, previous] = await Promise.all([
    prisma.user.count({ where: { createdAt: { gte: currentStart } } }),
    prisma.user.count({ where: { createdAt: { gte: previousStart, lt: previousEnd } } })
  ]);

  if (previous === 0) return current > 0 ? 100 : 0;
  return (((current - previous) / previous) * 100).toFixed(2);
}

async function getRecommendationCount() {
  return prisma.userViewHistory.count({ where: { source: 'recommendation' } });
}

async function getRecommendationConversion() {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [recViews, orders] = await Promise.all([
    prisma.userViewHistory.findMany({
      where: { source: 'recommendation', viewedAt: { gte: thirtyDaysAgo } }
    }),
    prisma.order.findMany({
      where: { createdAt: { gte: thirtyDaysAgo } },
      include: { items: true }
    })
  ]);

  const viewSet = new Set(recViews.map(v => `${v.userId}_${v.productId}`));
  let purchases = 0;
  orders.forEach(o => {
    o.items.forEach(i => {
      if (viewSet.has(`${o.userId}_${i.productId}`)) purchases++;
    });
  });

  return recViews.length > 0 ? ((purchases / recViews.length) * 100).toFixed(2) : 0;
}

async function getTopPerformingRecommendations() {
  const recViews = await prisma.userViewHistory.findMany({
    where: { source: 'recommendation' },
    include: { product: { select: { id: true, name: true, category: true, totalOrders: true } } }
  });

  const prodMap = new Map();
  recViews.forEach(v => {
    if (!v.product) return;
    const entry = prodMap.get(v.productId) || {
      _id: v.productId,
      name: v.product.name,
      category: v.product.category,
      recommendationViews: 0,
      totalOrders: v.product.totalOrders || 0
    };
    entry.recommendationViews += 1;
    prodMap.set(v.productId, entry);
  });

  return Array.from(prodMap.values())
    .map(p => ({
      ...p,
      conversionRate:
        p.recommendationViews > 0 ? (p.totalOrders / p.recommendationViews) * 100 : 0
    }))
    .sort((a, b) => b.conversionRate - a.conversionRate)
    .slice(0, 10);
}

async function getPersonalizationMetrics(period) {
  const periodMs =
    config.analytics.segmentationPeriods[period] || config.analytics.segmentationPeriods.weekly;
  const startDate = new Date(Date.now() - periodMs);

  const views = await prisma.userViewHistory.findMany({
    where: { viewedAt: { gte: startDate } }
  });

  const personalizedUsers = new Set();
  const genericUsers = new Set();
  const sourceMap = new Map();

  views.forEach(v => {
    const src = v.source || 'direct';
    if (['content', 'collaborative'].includes(src)) personalizedUsers.add(v.userId);
    if (['trending', 'random'].includes(src)) genericUsers.add(v.userId);

    const entry = sourceMap.get(src) || { _id: src, durationSum: 0, count: 0 };
    entry.durationSum += v.duration || 0;
    entry.count += 1;
    sourceMap.set(src, entry);
  });

  const engagement = Array.from(sourceMap.values()).map(e => ({
    _id: e._id,
    avgDuration: e.count > 0 ? e.durationSum / e.count : 0,
    count: e.count
  }));

  const pEng = engagement.find(e => ['content', 'collaborative'].includes(e._id));
  const gEng = engagement.find(e => ['trending', 'random'].includes(e._id));
  const pScore = pEng?.avgDuration || 0;
  const gScore = gEng?.avgDuration || 0;

  let effectiveness = 0;
  if (personalizedUsers.size + genericUsers.size > 0) {
    effectiveness = gScore === 0 ? 100 : ((pScore / gScore - 1) * 100).toFixed(2);
  }

  return {
    personalized: personalizedUsers.size,
    generic: genericUsers.size,
    engagement,
    effectiveness
  };
}

async function advancedChurnPrediction(options) {
  const users = await prisma.user.findMany({
    include: {
      viewHistory: true,
      searchHistory: true,
      wishlist: true,
      cartAdditions: true,
      orders: {
        where: { orderStatus: { not: 'cancelled' } },
        orderBy: { createdAt: 'asc' }
      }
    }
  });

  const predictions = users.map(user => {
    const factors = [];
    let totalScore = 0;

    // 1. lastActivity
    let lastActivityScore = 100;
    if (user.lastLoginDate) {
      const daysSince = (Date.now() - new Date(user.lastLoginDate).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince <= 7) lastActivityScore = 0;
      else if (daysSince <= 14) lastActivityScore = 20;
      else if (daysSince <= 30) lastActivityScore = 40;
      else if (daysSince <= 60) lastActivityScore = 70;
    }

    // 2. purchasePattern
    let purchasePatternScore = 80;
    if (user.orders.length === 1) purchasePatternScore = 60;
    else if (user.orders.length > 1) {
      const intervals = [];
      for (let i = 1; i < user.orders.length; i++) {
        intervals.push(
          (new Date(user.orders[i].createdAt) - new Date(user.orders[i - 1].createdAt)) /
            (1000 * 60 * 60 * 24)
        );
      }
      const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const lastOrderDays =
        (Date.now() - new Date(user.orders[user.orders.length - 1].createdAt)) /
        (1000 * 60 * 60 * 24);
      if (lastOrderDays > avgInterval * 3) purchasePatternScore = 80;
      else if (lastOrderDays > avgInterval * 2) purchasePatternScore = 50;
      else if (lastOrderDays > avgInterval * 1.5) purchasePatternScore = 30;
      else purchasePatternScore = 10;
    }

    // 3. engagement
    const viewCount = user.viewHistory.length;
    const searchCount = user.searchHistory.length;
    const wishlistCount = user.wishlist.length;
    const recentViews = user.viewHistory.filter(
      v => new Date(v.viewedAt) > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    ).length;

    let engagementScore = 90;
    if (viewCount > 0 || searchCount > 0) {
      if (recentViews === 0 && viewCount > 10) engagementScore = 70;
      else if (recentViews < 3) engagementScore = 40;
      else {
        engagementScore = Math.min(
          100,
          Math.max(
            0,
            100 - (viewCount * 0.5 + searchCount * 0.3 + wishlistCount * 2 + recentViews * 5)
          )
        );
      }
    }

    // 4. cartBehavior
    const recentCarts = user.cartAdditions.filter(
      c => new Date(c.timestamp) > new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    );
    const abandonmentRate =
      recentCarts.filter(c => c.removed).length / (recentCarts.length || 1);
    const cartBehaviorScore =
      abandonmentRate > 0.8 ? 80 : abandonmentRate > 0.6 ? 60 : abandonmentRate > 0.4 ? 40 : 20;

    // 5. searchBehavior
    const recentSearches = user.searchHistory.filter(
      s => new Date(s.searchedAt) > new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)
    );
    const searchBehaviorScore =
      searchCount > 20 && recentSearches.length === 0
        ? 60
        : searchCount > 10 && recentSearches.length < 2
        ? 40
        : 20;

    const scores = {
      lastActivity: lastActivityScore,
      purchasePattern: purchasePatternScore,
      engagement: engagementScore,
      cartBehavior: cartBehaviorScore,
      searchBehavior: searchBehaviorScore
    };

    for (const [factor, score] of Object.entries(scores)) {
      const weight = config.churnRisk.weights[factor] || 0.1;
      const weightedScore = score * weight;
      totalScore += weightedScore;
      factors.push({ factor, score, weight, weightedScore });
    }

    const riskLevel =
      totalScore >= config.churnRisk.thresholds.high
        ? 'High'
        : totalScore >= config.churnRisk.thresholds.medium
        ? 'Medium'
        : 'Low';

    const result = {
      userId: user.id,
      name: user.name,
      email: user.email,
      riskScore: Math.min(100, Math.round(totalScore)),
      riskLevel,
      factors,
      lastActivity: user.lastLoginDate
    };

    if (options.includeRecommendations) {
      result.recommendations = generateRetentionRecommendations(factors, riskLevel);
    }

    return result;
  });

  let filtered = predictions;
  if (options.riskLevel !== 'all') {
    filtered = predictions.filter(
      p => p.riskLevel.toLowerCase() === options.riskLevel.toLowerCase()
    );
  }

  return filtered.sort((a, b) => b.riskScore - a.riskScore);
}

function generateRetentionRecommendations(factors, riskLevel) {
  const recommendations = [];
  if (riskLevel === 'High') {
    recommendations.push({
      action: 'immediate_engagement',
      priority: 'critical',
      tactics: [
        'Gửi email cá nhân hóa với ưu đãi đặc biệt',
        'Liên hệ trực tiếp qua điện thoại',
        'Tạo mã giảm giá độc quyền 20-30%'
      ]
    });
  }
  factors.forEach(factor => {
    if (factor.score > 60) {
      if (factor.factor === 'lastActivity') {
        recommendations.push({
          action: 'reactivation_campaign',
          priority: 'high',
          tactics: [
            'Email "Chúng tôi nhớ bạn" với sản phẩm mới',
            'Push notification về ưu đãi thời gian giới hạn',
            'SMS nhắc nhở với link trực tiếp'
          ]
        });
      } else if (factor.factor === 'purchasePattern') {
        recommendations.push({
          action: 'purchase_incentive',
          priority: 'high',
          tactics: [
            'Gợi ý sản phẩm bổ sung cho đơn hàng trước',
            'Chương trình điểm thưởng x2',
            'Free shipping cho đơn hàng tiếp theo'
          ]
        });
      } else if (factor.factor === 'cartBehavior') {
        recommendations.push({
          action: 'cart_recovery',
          priority: 'medium',
          tactics: [
            'Email nhắc nhở giỏ hàng sau 2 giờ',
            'Giảm giá 10% cho sản phẩm trong giỏ',
            'Chat support chủ động'
          ]
        });
      }
    }
  });
  return recommendations;
}

async function getAlgorithmPerformance(days) {
  const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const [views, orders] = await Promise.all([
    prisma.userViewHistory.findMany({ where: { viewedAt: { gte: startDate } } }),
    prisma.order.findMany({
      where: { createdAt: { gte: startDate } },
      include: { items: true }
    })
  ]);

  const userProductSource = new Set();
  const sourceStats = new Map();

  views.forEach(v => {
    const src = v.source || 'direct';
    userProductSource.add(`${v.userId}_${v.productId}_${src}`);
    const entry = sourceStats.get(src) || {
      algorithm: src,
      totalViews: 0,
      durationSum: 0,
      users: new Set(),
      conversions: 0
    };
    entry.totalViews += 1;
    entry.durationSum += v.duration || 0;
    entry.users.add(v.userId);
    sourceStats.set(src, entry);
  });

  orders.forEach(o => {
    o.items.forEach(item => {
      for (const [src, entry] of sourceStats.entries()) {
        if (userProductSource.has(`${o.userId}_${item.productId}_${src}`)) {
          entry.conversions += 1;
        }
      }
    });
  });

  return Array.from(sourceStats.values())
    .map(e => ({
      _id: e.algorithm,
      algorithm: e.algorithm,
      totalViews: e.totalViews,
      avgDuration: e.totalViews > 0 ? Number((e.durationSum / e.totalViews).toFixed(2)) : 0,
      uniqueUsers: e.users.size,
      conversions: e.conversions,
      conversionRate: e.totalViews > 0 ? (e.conversions / e.totalViews) * 100 : 0
    }))
    .sort((a, b) => b.conversionRate - a.conversionRate);
}

async function analyzeUserJourney(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      viewHistory: { include: { product: { select: { category: true } } } },
      searchHistory: true,
      wishlist: true,
      cartAdditions: true,
      orders: { include: { items: true }, orderBy: { createdAt: 'asc' } }
    }
  });

  if (!user) throw new Error('User not found');

  const timeline = [{ type: 'registration', date: user.createdAt, details: {} }];

  user.viewHistory.forEach(v =>
    timeline.push({
      type: 'view',
      date: v.viewedAt,
      details: { productId: v.productId, duration: v.duration, source: v.source }
    })
  );
  user.searchHistory.forEach(s =>
    timeline.push({
      type: 'search',
      date: s.searchedAt,
      details: { query: s.query, resultsCount: s.resultsCount }
    })
  );
  user.cartAdditions.forEach(c =>
    timeline.push({
      type: c.removed ? 'cart_remove' : 'cart_add',
      date: c.timestamp,
      details: { productId: c.productId }
    })
  );
  user.wishlist.forEach(w =>
    timeline.push({
      type: 'wishlist',
      date: w.addedAt,
      details: { productId: w.productId }
    })
  );
  user.orders.forEach(o =>
    timeline.push({
      type: 'purchase',
      date: o.createdAt,
      details: { orderId: o.id, totalAmount: o.totalAmount, items: o.items.length }
    })
  );

  timeline.sort((a, b) => new Date(a.date) - new Date(b.date));

  const purchases = timeline.filter(e => e.type === 'purchase');
  const timeToFirstPurchase =
    purchases.length > 0
      ? Math.round((new Date(purchases[0].date) - new Date(user.createdAt)) / (1000 * 60 * 60 * 24))
      : null;

  let avgBetween = null;
  if (purchases.length >= 2) {
    let sumDays = 0;
    for (let i = 1; i < purchases.length; i++) {
      sumDays +=
        (new Date(purchases[i].date) - new Date(purchases[i - 1].date)) / (1000 * 60 * 60 * 24);
    }
    avgBetween = Math.round(sumDays / (purchases.length - 1));
  }

  const catCount = {};
  user.viewHistory.forEach(v => {
    const cat = v.product?.category;
    if (cat) catCount[cat] = (catCount[cat] || 0) + 1;
  });
  const mostViewedCategory =
    Object.entries(catCount).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

  const viewsCnt = user.viewHistory.length;
  const searchesCnt = user.searchHistory.length;
  const cartAddsCnt = user.cartAdditions.length;
  const purchasesCnt = user.orders.length;

  const totalSpent = user.totalSpent || 0;
  const orderCount = purchasesCnt;
  const lastOrderDays =
    orderCount > 0
      ? (Date.now() - new Date(user.orders[orderCount - 1].createdAt)) / (1000 * 60 * 60 * 24)
      : 999;

  let segment = 'Prospect';
  if (totalSpent > 10000000 && orderCount > 20) segment = 'Champion';
  else if (totalSpent > 5000000 && orderCount > 10) segment = 'Loyal Customer';
  else if (orderCount > 5 && lastOrderDays < 30) segment = 'Potential Loyalist';
  else if (orderCount === 1 && lastOrderDays < 30) segment = 'New Customer';
  else if (orderCount > 3 && lastOrderDays > 90) segment = 'At Risk';
  else if (orderCount > 0 && lastOrderDays > 180) segment = 'Lost';

  return {
    user: {
      _id: user.id,
      name: user.name,
      email: user.email,
      registrationDate: user.createdAt
    },
    timeline: timeline.slice(-100),
    metrics: {
      totalEvents: timeline.length,
      timeToFirstPurchase,
      averageTimeBetweenPurchases: avgBetween,
      mostViewedCategory,
      purchaseFunnel: {
        views: viewsCnt,
        searches: searchesCnt,
        cartAdds: cartAddsCnt,
        purchases: purchasesCnt,
        viewToCart: viewsCnt > 0 ? ((cartAddsCnt / viewsCnt) * 100).toFixed(2) : 0,
        cartToPurchase: cartAddsCnt > 0 ? ((purchasesCnt / cartAddsCnt) * 100).toFixed(2) : 0,
        overallConversion: viewsCnt > 0 ? ((purchasesCnt / viewsCnt) * 100).toFixed(2) : 0
      },
      customerLifetimeValue: totalSpent
    },
    segment
  };
}

async function exportAnalytics(type, options) {
  const { startDate, endDate } = options;
  const dateFilter = {};
  if (startDate) dateFilter.gte = new Date(startDate);
  if (endDate) dateFilter.lte = new Date(endDate);
  const hasDate = Boolean(startDate || endDate);

  switch (type) {
    case 'users': {
      const users = await prisma.user.findMany({
        where: hasDate ? { createdAt: dateFilter } : {},
        include: { _count: { select: { viewHistory: true, searchHistory: true, wishlist: true } } }
      });
      return users.map(u => ({
        name: u.name,
        email: u.email,
        registrationDate: u.createdAt,
        totalSpent: u.totalSpent || 0,
        totalOrders: u.totalOrders || 0,
        viewCount: u._count.viewHistory,
        searchCount: u._count.searchHistory,
        wishlistCount: u._count.wishlist,
        lastActivity: u.lastLoginDate
      }));
    }
    case 'products': {
      const products = await prisma.product.findMany();
      return products.map(p => ({
        name: p.name,
        category: p.category,
        brand: p.brand,
        price: p.price,
        viewCount: p.viewCount || 0,
        totalOrders: p.totalOrders || 0,
        conversionRate: p.viewCount > 0 ? ((p.totalOrders / p.viewCount) * 100).toFixed(2) : 0,
        rating: p.rating || 0,
        createdAt: p.createdAt
      }));
    }
    case 'recommendations': {
      const views = await prisma.userViewHistory.findMany({
        where: hasDate ? { viewedAt: dateFilter } : {}
      });
      const map = new Map();
      views.forEach(v => {
        const d = new Date(v.viewedAt).toISOString().split('T')[0];
        const src = v.source || 'direct';
        const key = `${d}_${src}`;
        const entry = map.get(key) || {
          date: d,
          algorithm: src,
          views: 0,
          durSum: 0,
          users: new Set()
        };
        entry.views += 1;
        entry.durSum += v.duration || 0;
        entry.users.add(v.userId);
        map.set(key, entry);
      });
      return Array.from(map.values()).map(e => ({
        date: e.date,
        algorithm: e.algorithm,
        views: e.views,
        avgDuration: e.views > 0 ? Number((e.durSum / e.views).toFixed(2)) : 0,
        uniqueUsers: e.users.size
      }));
    }
    case 'revenue': {
      const orders = await prisma.order.findMany({
        where: hasDate ? { createdAt: dateFilter } : {}
      });
      const map = new Map();
      orders.forEach(o => {
        const d = new Date(o.createdAt).toISOString().split('T')[0];
        const entry = map.get(d) || { date: d, orders: 0, revenue: 0, customers: new Set() };
        entry.orders += 1;
        entry.revenue += o.totalAmount;
        entry.customers.add(o.userId);
        map.set(d, entry);
      });
      return Array.from(map.values()).map(e => ({
        date: e.date,
        orders: e.orders,
        revenue: e.revenue,
        avgOrderValue: e.orders > 0 ? Math.round(e.revenue / e.orders) : 0,
        uniqueCustomers: e.customers.size
      }));
    }
    case 'churn': {
      const predictions = await advancedChurnPrediction({
        includeRecommendations: false,
        segmentSize: 'all',
        riskLevel: 'all'
      });
      return predictions.map(p => ({
        name: p.name,
        email: p.email,
        riskScore: p.riskScore,
        riskLevel: p.riskLevel,
        lastActivity: p.lastActivity,
        topFactor: p.factors[0]?.factor || 'N/A',
        topFactorScore: p.factors[0]?.score || 0
      }));
    }
    default:
      throw new Error('Invalid export type');
  }
}

function convertToCSV(data) {
  if (!data || data.length === 0) return '';
  const headers = Object.keys(data[0]);
  const csvRows = data.map(row =>
    headers
      .map(header => {
        const value = row[header];
        if (value === null || value === undefined) return '';
        if (typeof value === 'object') return JSON.stringify(value);
        if (typeof value === 'string' && value.includes(',')) return `"${value}"`;
        return value;
      })
      .join(',')
  );
  return [headers.join(','), ...csvRows].join('\n');
}

function getEmptyDashboard() {
  return {
    userMetrics: {
      total: 0,
      new: 0,
      active: 0,
      churned: 0,
      activeRate: '0',
      churnRate: '0',
      segments: {},
      growth: { daily: 0, weekly: 0, monthly: 0 }
    },
    productMetrics: { topViewed: [], topConverting: [], categoryPerformance: [] },
    behaviorMetrics: { viewPatterns: [], searchPatterns: [], cartPatterns: [], dailyActivity: [] },
    revenueMetrics: { daily: [], weekly: [], monthly: [], bySource: [] },
    systemHealth: {
      overall: 'unknown',
      database: 'unknown',
      recommendations: 'unknown',
      tracking: 'unknown'
    },
    recommendations: { totalGenerated: 0, conversionRate: 0, topPerformers: [] },
    wishlistMetrics: { totalWishlistItems: 0, monthlyWishlistAdds: 0, topWishlistedProducts: [] }
  };
}

setInterval(() => {
  analyticsCache.invalidate();
}, config.analytics.refreshInterval);

module.exports = router;