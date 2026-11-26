// backend/routes/recommendations.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');
const {
  getActiveFlashSales,
  formatProduct,
  formatUser,
  safeParseJson
} = require('../utils/prismaFormatters');

// ==================== CONFIGURATION ====================
const config = {
  cache: {
    duration: 30 * 1000,
    personalizedDuration: 15 * 1000,
    maxSize: 500
  },
  limits: {
    defaultRecommendations: 20,
    maxRecommendations: 50,
    viewHistoryLimit: 100,
    searchHistoryLimit: 50,
    recentActivityWindow: 60 * 60 * 1000
  },
  weights: {
    purchase: 5,
    view: 1,
    search: 0.5,
    wishlist: 2,
    cart: 3,
    recentBoost: 2
  },
  timeDecay: {
    purchaseDecayDays: 90,
    viewDecayDays: 3,
    searchDecayDays: 14
  },
  tracking: {
    minViewDuration: 1,
    viewCountThreshold: 3
  }
};

// ==================== CACHE MANAGEMENT ====================
class RecommendationCache {
  constructor() {
    this.cache = new Map();
    this.userActivity = new Map();
    this.stats = { hits: 0, misses: 0, evictions: 0, invalidations: 0 };
  }

  get(key, isPersonalized = false) {
    const item = this.cache.get(key);
    if (!item) {
      this.stats.misses++;
      return null;
    }
    const duration = isPersonalized ? config.cache.personalizedDuration : config.cache.duration;
    if (Date.now() - item.timestamp > duration) {
      this.cache.delete(key);
      this.stats.evictions++;
      return null;
    }
    this.stats.hits++;
    return item.data;
  }

  set(key, data, isPersonalized = false) {
    if (this.cache.size >= config.cache.maxSize) {
      let oldestKey = null;
      let oldestTime = Date.now();
      for (const [k, v] of this.cache) {
        if (v.timestamp < oldestTime) {
          oldestTime = v.timestamp;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        this.cache.delete(oldestKey);
        this.stats.evictions++;
      }
    }
    this.cache.set(key, { data, timestamp: Date.now(), isPersonalized });
  }

  invalidateUser(userId) {
    let count = 0;
    const userIdStr = String(userId);
    for (const [key] of this.cache) {
      if (key.includes(userIdStr)) {
        this.cache.delete(key);
        count++;
      }
    }
    this.stats.invalidations += count;
    return count;
  }

  invalidatePattern(pattern) {
    let count = 0;
    for (const [key] of this.cache) {
      if (key.includes(pattern)) {
        this.cache.delete(key);
        count++;
      }
    }
    this.stats.invalidations += count;
    return count;
  }

  trackUserActivity(userId) {
    const now = Date.now();
    const lastActivity = this.userActivity.get(userId) || 0;
    this.userActivity.set(userId, now);
    if (now - lastActivity < 5000) {
      this.invalidateUser(userId);
    }
  }

  clear() {
    const size = this.cache.size;
    this.cache.clear();
    this.userActivity.clear();
    return size;
  }

  getStats() {
    return {
      ...this.stats,
      size: this.cache.size,
      hitRate: this.stats.hits / (this.stats.hits + this.stats.misses) || 0,
      activeUsers: this.userActivity.size
    };
  }
}

const recommendationCache = new RecommendationCache();

// ==================== MIDDLEWARE ====================
const optionalAuth = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key123456');
      const userId = decoded.id || decoded.userId;
      if (userId) {
        const user = await prisma.user.findUnique({ where: { id: String(userId) } });
        if (user) {
          req.user = formatUser(user);
          req.userId = user.id;
          recommendationCache.trackUserActivity(user.id);
        }
      }
    } catch (error) {}
  }
  next();
};

// ==================== HELPERS ====================
const calculateTimeDecay = (date, decayDays) => {
  if (!date) return 0.1;
  const hoursSince = (Date.now() - new Date(date).getTime()) / (1000 * 60 * 60);
  if (hoursSince < 1) return 2.0;
  if (hoursSince < 24) return 1.5;
  const daysSince = hoursSince / 24;
  return Math.max(0.1, Math.exp(-daysSince / decayDays));
};

async function applyFlashSaleInfo(products) {
  if (!products || products.length === 0) return [];
  try {
    const activeSales = await getActiveFlashSales();
    return products.map(product => {
      const formatted = formatProduct(product, activeSales);
      return {
        ...formatted,
        recommendationType: product.recommendationType,
        reason: product.reason,
        confidence: product.confidence,
        recommendationScore: product.recommendationScore,
        recommendedByUsers: product.recommendedByUsers,
        contentScore: product.contentScore,
        trendingScore: product.trendingScore,
        trendingUsers: product.trendingUsers,
        trendingOrders: product.trendingOrders,
        complementScore: product.complementScore,
        boughtTogether: product.boughtTogether
      };
    });
  } catch (error) {
    console.error('Error applying flash sale info:', error);
    return products.map(p => formatProduct(p, []));
  }
}

const getDynamicDistribution = async (userId, limit) => {
  try {
    const oneHourAgo = new Date(Date.now() - config.limits.recentActivityWindow);
    const [recentViews, recentSearches, user] = await Promise.all([
      prisma.userViewHistory.count({ where: { userId, viewedAt: { gte: oneHourAgo } } }),
      prisma.userSearchHistory.count({ where: { userId, searchedAt: { gte: oneHourAgo } } }),
      prisma.user.findUnique({ where: { id: userId }, select: { totalOrders: true } })
    ]);

    const totalOrders = user?.totalOrders || 0;

    if (recentViews > 10 || recentSearches > 5) {
      return {
        content: Math.floor(limit * 0.6),
        collaborative: Math.floor(limit * 0.2),
        trending: Math.floor(limit * 0.1),
        new: Math.ceil(limit * 0.1)
      };
    } else if (recentViews > 5 || totalOrders > 0) {
      return {
        content: Math.floor(limit * 0.5),
        collaborative: Math.floor(limit * 0.25),
        trending: Math.floor(limit * 0.15),
        new: Math.ceil(limit * 0.1)
      };
    }
    return {
      content: Math.floor(limit * 0.3),
      collaborative: Math.floor(limit * 0.2),
      trending: Math.floor(limit * 0.3),
      new: Math.ceil(limit * 0.2)
    };
  } catch (error) {
    return {
      content: Math.floor(limit * 0.4),
      collaborative: Math.floor(limit * 0.3),
      trending: Math.floor(limit * 0.2),
      new: Math.ceil(limit * 0.1)
    };
  }
};

// ==================== RECOMMENDATION STRATEGIES ====================

// 1. Random Products Fallback
async function getRandomProducts(limit = 20, excludeIds = []) {
  try {
    const products = await prisma.product.findMany({
      where: {
        ...(excludeIds.length > 0 ? { id: { notIn: excludeIds.map(String) } } : {}),
        stock: { some: {} }
      },
      include: { stock: true, secondaryImages: true },
      take: limit * 3
    });

    const scored = products.map(p => ({
      product: p,
      popularity: (p.viewCount || 0) * 0.1 + (p.totalOrders || 0) * 1 + (p.rating || 0) * 2
    }));
    scored.sort((a, b) => b.popularity - a.popularity);

    const pool = scored.slice(0, limit * 2).map(s => s.product);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, limit);
  } catch (error) {
    console.error('Random products error:', error);
    return [];
  }
}

// 2. Collaborative Filtering
async function getCollaborativeRecommendations(userId, limit = 20) {
  if (!userId) return [];
  const cacheKey = `collab_${userId}_${limit}`;
  const cached = recommendationCache.get(cacheKey, true);
  if (cached) return cached;

  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [userOrders, recentViews, wishlistItems] = await Promise.all([
      prisma.order.findMany({
        where: { userId, orderStatus: { not: 'cancelled' } },
        include: { items: true },
        orderBy: { createdAt: 'desc' },
        take: 50
      }),
      prisma.userViewHistory.findMany({
        where: { userId, viewedAt: { gte: sevenDaysAgo } }
      }),
      prisma.userWishlist.findMany({
        where: { userId }
      })
    ]);

    const userProducts = new Map();

    userOrders.forEach(order => {
      const weight = calculateTimeDecay(order.createdAt, config.timeDecay.purchaseDecayDays);
      order.items.forEach(item => {
        if (item.productId) {
          userProducts.set(
            item.productId,
            (userProducts.get(item.productId) || 0) +
              weight * config.weights.purchase * (item.quantity || 1)
          );
        }
      });
    });

    recentViews.forEach(view => {
      const weight = calculateTimeDecay(view.viewedAt, config.timeDecay.viewDecayDays);
      userProducts.set(
        view.productId,
        (userProducts.get(view.productId) || 0) + weight * config.weights.view
      );
    });

    wishlistItems.forEach(w => {
      userProducts.set(w.productId, (userProducts.get(w.productId) || 0) + config.weights.wishlist);
    });

    if (userProducts.size === 0) return [];

    const productIds = Array.from(userProducts.keys());
    const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);

    const otherOrders = await prisma.order.findMany({
      where: {
        userId: { not: userId },
        orderStatus: { not: 'cancelled' },
        createdAt: { gte: sixMonthsAgo },
        items: { some: { productId: { in: productIds } } }
      },
      include: { items: true }
    });

    if (otherOrders.length === 0) return [];

    const userSimMap = new Map();
    otherOrders.forEach(order => {
      if (!userSimMap.has(order.userId)) {
        userSimMap.set(order.userId, { common: new Set(), totalQty: 0 });
      }
      const entry = userSimMap.get(order.userId);
      order.items.forEach(item => {
        if (userProducts.has(item.productId)) {
          entry.common.add(item.productId);
          entry.totalQty += item.quantity || 1;
        }
      });
    });

    const similarUserIds = Array.from(userSimMap.entries())
      .map(([uid, data]) => ({
        uid,
        similarity: data.common.size * 2 + data.totalQty * 0.1
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 50)
      .map(u => u.uid);

    if (similarUserIds.length === 0) return [];

    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const candidateOrders = await prisma.order.findMany({
      where: {
        userId: { in: similarUserIds },
        orderStatus: { not: 'cancelled' },
        createdAt: { gte: ninetyDaysAgo }
      },
      include: { items: true }
    });

    const candidateScores = new Map();
    candidateOrders.forEach(order => {
      const recencyMult = new Date(order.createdAt) >= thirtyDaysAgo ? 2 : 1;
      order.items.forEach(item => {
        if (!userProducts.has(item.productId)) {
          if (!candidateScores.has(item.productId)) {
            candidateScores.set(item.productId, { score: 0, users: new Set() });
          }
          const entry = candidateScores.get(item.productId);
          entry.score += (item.quantity || 1) * recencyMult;
          entry.users.add(order.userId);
        }
      });
    });

    const rankedIds = Array.from(candidateScores.entries())
      .map(([pid, data]) => ({
        pid,
        finalScore: data.score + data.users.size * 2,
        userCount: data.users.size
      }))
      .sort((a, b) => b.finalScore - a.finalScore)
      .slice(0, limit * 2);

    if (rankedIds.length === 0) return [];

    const products = await prisma.product.findMany({
      where: {
        id: { in: rankedIds.map(r => r.pid) },
        stock: { some: {} }
      },
      include: { stock: true, secondaryImages: true }
    });

    const productMap = new Map(products.map(p => [p.id, p]));
    const recommendations = rankedIds
      .map(r => {
        const prod = productMap.get(r.pid);
        if (!prod) return null;
        return {
          ...prod,
          recommendationScore: r.finalScore,
          recommendedByUsers: r.userCount
        };
      })
      .filter(Boolean)
      .slice(0, limit);

    recommendationCache.set(cacheKey, recommendations, true);
    return recommendations;
  } catch (error) {
    console.error('Collaborative filtering error:', error);
    return [];
  }
}

// 3. Content-Based Filtering
async function getContentBasedRecommendations(userId, limit = 20) {
  if (!userId) return [];
  const cacheKey = `content_${userId}_${limit}`;
  const cached = recommendationCache.get(cacheKey, true);
  if (cached) return cached;

  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

    const [user, recentViews, recentSearches, orders, wishlistRows] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId } }),
      prisma.userViewHistory.findMany({
        where: { userId, viewedAt: { gte: sevenDaysAgo } },
        include: { product: true },
        orderBy: { viewedAt: 'desc' },
        take: 30
      }),
      prisma.userSearchHistory.findMany({
        where: { userId, searchedAt: { gte: fourteenDaysAgo } },
        orderBy: { searchedAt: 'desc' },
        take: 20
      }),
      prisma.order.findMany({
        where: { userId, orderStatus: { not: 'cancelled' } },
        include: { items: { include: { product: true } } },
        orderBy: { createdAt: 'desc' },
        take: 30
      }),
      prisma.userWishlist.findMany({
        where: { userId },
        include: { product: true }
      })
    ]);

    if (!user) return [];

    const preferences = {
      categories: new Map(),
      brands: new Map(),
      priceRange: { min: 0, max: 10000000 },
      tags: new Map(),
      colors: new Map(),
      sizes: new Map(),
      recentProducts: recentViews.slice(0, 10).map(v => v.productId)
    };

    recentViews.forEach((v, index) => {
      const product = v.product;
      if (!product) return;
      const recencyWeight = 1 + 1 / (index + 1);
      const baseWeight = config.weights.view * recencyWeight;

      if (product.category) {
        preferences.categories.set(
          product.category,
          (preferences.categories.get(product.category) || 0) + baseWeight
        );
      }
      if (product.brand) {
        preferences.brands.set(
          product.brand,
          (preferences.brands.get(product.brand) || 0) + baseWeight
        );
      }
      safeParseJson(product.colors, []).forEach(c =>
        preferences.colors.set(c, (preferences.colors.get(c) || 0) + baseWeight * 0.5)
      );
      safeParseJson(product.sizes, []).forEach(s =>
        preferences.sizes.set(s, (preferences.sizes.get(s) || 0) + baseWeight * 0.5)
      );
      safeParseJson(product.tags, []).forEach(t =>
        preferences.tags.set(t, (preferences.tags.get(t) || 0) + baseWeight * 0.7)
      );
    });

    recentSearches.forEach((search, index) => {
      const weight = config.weights.search * (1 + 1 / (index + 1));
      search.query
        .toLowerCase()
        .split(/\s+/)
        .forEach(word => {
          if (word.length > 2) {
            preferences.tags.set(word, (preferences.tags.get(word) || 0) + weight);
          }
        });
    });

    const prices = [];
    orders.forEach((order, orderIndex) => {
      const orderWeight =
        calculateTimeDecay(order.createdAt, config.timeDecay.purchaseDecayDays) *
        config.weights.purchase *
        (1 + 1 / (orderIndex + 1));

      order.items.forEach(item => {
        if (item.product) {
          if (item.product.category) {
            preferences.categories.set(
              item.product.category,
              (preferences.categories.get(item.product.category) || 0) + orderWeight
            );
          }
          if (item.product.brand) {
            preferences.brands.set(
              item.product.brand,
              (preferences.brands.get(item.product.brand) || 0) + orderWeight
            );
          }
          if (item.product.price) prices.push(item.product.price);
          safeParseJson(item.product.tags, []).forEach(t =>
            preferences.tags.set(t, (preferences.tags.get(t) || 0) + orderWeight * 0.8)
          );
          if (item.color) {
            preferences.colors.set(
              item.color,
              (preferences.colors.get(item.color) || 0) + orderWeight * 1.5
            );
          }
          if (item.size) {
            preferences.sizes.set(
              item.size,
              (preferences.sizes.get(item.size) || 0) + orderWeight * 1.5
            );
          }
        }
      });
    });

    wishlistRows.forEach(w => {
      if (!w.product) return;
      if (w.product.category) {
        preferences.categories.set(
          w.product.category,
          (preferences.categories.get(w.product.category) || 0) + config.weights.wishlist
        );
      }
      if (w.product.brand) {
        preferences.brands.set(
          w.product.brand,
          (preferences.brands.get(w.product.brand) || 0) + config.weights.wishlist
        );
      }
      prices.push(w.product.price);
    });

    if (prices.length > 0) {
      prices.sort((a, b) => a - b);
      const q1 = prices[Math.floor(prices.length * 0.25)];
      const q3 = prices[Math.floor(prices.length * 0.75)];
      const iqr = q3 - q1;
      preferences.priceRange = {
        min: Math.max(0, q1 - iqr * 0.5),
        max: q3 + iqr * 0.5
      };
    } else {
      preferences.priceRange = {
        min: user.prefPriceMin ?? 0,
        max: user.prefPriceMax ?? 10000000
      };
    }

    const topCategories = Array.from(preferences.categories.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([cat]) => cat);

    const topBrands = Array.from(preferences.brands.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([brand]) => brand);

    const orConditions = [];
    if (topCategories.length > 0) orConditions.push({ category: { in: topCategories } });
    if (topBrands.length > 0) orConditions.push({ brand: { in: topBrands } });

    const products = await prisma.product.findMany({
      where: {
        stock: { some: {} },
        ...(preferences.recentProducts.length > 0
          ? { id: { notIn: preferences.recentProducts } }
          : {}),
        ...(orConditions.length > 0 ? { OR: orConditions } : {}),
        price: {
          gte: preferences.priceRange.min * 0.7,
          lte: preferences.priceRange.max * 1.3
        }
      },
      include: { stock: true, secondaryImages: true },
      take: limit * 3
    });

    const scoredProducts = products.map(product => {
      let score = 0;
      score += (preferences.categories.get(product.category) || 0) * 3;
      if (product.brand) {
        score += (preferences.brands.get(product.brand) || 0) * 2;
      }

      let tagScore = 0;
      safeParseJson(product.tags, []).forEach(t => {
        tagScore += preferences.tags.get(t) || 0;
      });
      score += tagScore * 1.5;

      let colorScore = 0;
      safeParseJson(product.colors, []).forEach(c => {
        colorScore += preferences.colors.get(c) || 0;
      });
      score += colorScore;

      let sizeScore = 0;
      safeParseJson(product.sizes, []).forEach(s => {
        sizeScore += preferences.sizes.get(s) || 0;
      });
      score += sizeScore * 0.5;

      score += (product.rating || 0) * 3;
      score += Math.log(Math.max(1, product.totalReviews || 0)) * 0.5;
      score += Math.log(Math.max(1, product.totalOrders || 0)) * 0.3;

      if (recentViews.length < 10) {
        score += Math.log(Math.max(1, product.viewCount || 0)) * 0.5;
      }

      const daysSinceCreated =
        (Date.now() - new Date(product.createdAt).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSinceCreated < 30) {
        score += ((30 - daysSinceCreated) / 30) * 2;
      }

      if (
        product.price >= preferences.priceRange.min &&
        product.price <= preferences.priceRange.max
      ) {
        score += 2;
      }

      return { product, score };
    });

    const recommendations = scoredProducts
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(item => ({
        ...item.product,
        contentScore: item.score
      }));

    recommendationCache.set(cacheKey, recommendations, true);
    return recommendations;
  } catch (error) {
    console.error('Content-based filtering error:', error);
    return [];
  }
}

// 4. Real-time Trending Products
async function getTrendingProducts(limit = 20) {
  const cacheKey = `trending_${limit}`;
  const cached = recommendationCache.get(cacheKey);
  if (cached) return cached;

  try {
    const now = new Date();
    const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
    const threeDaysAgo = new Date(now - 3 * 24 * 60 * 60 * 1000);
    const oneWeekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [recentOrders, recentViews, recentWishlists, recentCarts] = await Promise.all([
      prisma.order.findMany({
        where: { createdAt: { gte: oneWeekAgo }, orderStatus: { not: 'cancelled' } },
        include: { items: true }
      }),
      prisma.userViewHistory.findMany({
        where: { viewedAt: { gte: threeDaysAgo } }
      }),
      prisma.userWishlist.findMany({
        where: { addedAt: { gte: oneWeekAgo } }
      }),
      prisma.userCartAddition.findMany({
        where: { timestamp: { gte: threeDaysAgo }, removed: false }
      })
    ]);

    const orderMap = new Map();
    recentOrders.forEach(order => {
      const created = new Date(order.createdAt);
      const weight = created >= oneDayAgo ? 3 : created >= threeDaysAgo ? 2 : 1;
      order.items.forEach(item => {
        if (!orderMap.has(item.productId)) {
          orderMap.set(item.productId, {
            buyers: new Set(),
            recentOrders: 0,
            totalRevenue: 0
          });
        }
        const entry = orderMap.get(item.productId);
        entry.buyers.add(order.userId);
        entry.recentOrders += weight;
        entry.totalRevenue += item.price * item.quantity;
      });
    });

    const viewMap = new Map();
    recentViews.forEach(v => {
      if (!viewMap.has(v.productId)) {
        viewMap.set(v.productId, {
          viewers: new Set(),
          recentViews: 0,
          durations: []
        });
      }
      const entry = viewMap.get(v.productId);
      entry.viewers.add(v.userId);
      entry.recentViews += new Date(v.viewedAt) >= oneDayAgo ? 2 : 1;
      if (v.duration) entry.durations.push(v.duration);
    });

    const wishlistMap = new Map();
    recentWishlists.forEach(w => {
      if (!wishlistMap.has(w.productId)) wishlistMap.set(w.productId, new Set());
      wishlistMap.get(w.productId).add(w.userId);
    });

    const cartMap = new Map();
    recentCarts.forEach(c => {
      if (!cartMap.has(c.productId)) cartMap.set(c.productId, new Set());
      cartMap.get(c.productId).add(c.userId);
    });

    const allProductIds = new Set([
      ...orderMap.keys(),
      ...viewMap.keys(),
      ...wishlistMap.keys(),
      ...cartMap.keys()
    ]);

    const trendingScores = [];
    for (const productId of allProductIds) {
      if (!productId) continue;
      const o = orderMap.get(productId) || { buyers: new Set(), recentOrders: 0, totalRevenue: 0 };
      const v = viewMap.get(productId) || { viewers: new Set(), recentViews: 0, durations: [] };
      const wUsers = wishlistMap.get(productId) || new Set();
      const cUsers = cartMap.get(productId) || new Set();

      const buyerCount = o.buyers.size;
      const viewerCount = v.viewers.size;
      const wishlistCount = wUsers.size;
      const cartCount = cUsers.size;

      const uniqueUsers = new Set([...o.buyers, ...v.viewers, ...wUsers, ...cUsers]);
      const avgDuration =
        v.durations.length > 0
          ? v.durations.reduce((a, b) => a + b, 0) / v.durations.length
          : 0;

      const score =
        o.recentOrders * 10 +
        buyerCount * 8 +
        v.recentViews * 2 +
        viewerCount * 3 +
        wishlistCount * 5 +
        cartCount * 6 +
        Math.log10(Math.max(1, o.totalRevenue)) * 2 +
        (avgDuration ? Math.min(avgDuration / 10, 5) : 0);

      trendingScores.push({
        productId,
        score,
        totalUniqueUsers: uniqueUsers.size,
        buyerCount,
        viewerCount,
        wishlistCount,
        cartCount,
        recentActivity: o.recentOrders + v.recentViews
      });
    }

    trendingScores.sort((a, b) => b.score - a.score);
    const topTrendingIds = trendingScores.slice(0, limit * 2);
    if (topTrendingIds.length === 0) return [];

    const products = await prisma.product.findMany({
      where: {
        id: { in: topTrendingIds.map(i => i.productId) },
        stock: { some: {} }
      },
      include: { stock: true, secondaryImages: true }
    });

    const productMap = new Map(products.map(p => [p.id, p]));
    const finalTrending = topTrendingIds
      .map(item => {
        const product = productMap.get(item.productId);
        if (!product) return null;
        return {
          ...product,
          trendingScore: item.score,
          trendingUsers: item.totalUniqueUsers,
          trendingBuyers: item.buyerCount,
          trendingViewers: item.viewerCount,
          trendingWishlist: item.wishlistCount,
          trendingCart: item.cartCount,
          recentActivity: item.recentActivity
        };
      })
      .filter(Boolean)
      .slice(0, limit);

    recommendationCache.set(cacheKey, finalTrending);
    return finalTrending;
  } catch (error) {
    console.error('Trending products error:', error);
    return [];
  }
}

// 5. Personalized New Arrivals
async function getPersonalizedNewArrivals(userId, limit = 20) {
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const now = Date.now();

    const products = await prisma.product.findMany({
      where: {
        createdAt: { gte: thirtyDaysAgo },
        stock: { some: {} }
      },
      include: { stock: true, secondaryImages: true },
      orderBy: { createdAt: 'desc' },
      take: limit * 2
    });

    const scored = products.map(p => {
      const recencyRatio = Math.max(
        0,
        1 - (now - new Date(p.createdAt).getTime()) / (now - thirtyDaysAgo.getTime())
      );
      const newScore =
        recencyRatio * 10 + (p.rating || 0) * 2 + Math.log10((p.viewCount || 0) + 1);
      return {
        ...p,
        isVeryNew: new Date(p.createdAt) >= sevenDaysAgo,
        newScore
      };
    });

    scored.sort((a, b) => b.newScore - a.newScore);
    return scored.slice(0, limit);
  } catch (error) {
    console.error('New arrivals error:', error);
    return [];
  }
}

// 6. Complementary Products
async function getComplementaryProducts(productIds, limit = 10) {
  try {
    const validIds = productIds.filter(Boolean).map(String);
    if (validIds.length === 0) return [];

    const threeMonthsAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const orders = await prisma.order.findMany({
      where: {
        createdAt: { gte: threeMonthsAgo },
        orderStatus: { not: 'cancelled' },
        items: { some: { productId: { in: validIds } } }
      },
      include: { items: true }
    });

    const coMap = new Map();
    orders.forEach(order => {
      order.items.forEach(item => {
        if (!validIds.includes(item.productId)) {
          if (!coMap.has(item.productId)) {
            coMap.set(item.productId, {
              coOccurrences: 0,
              orders: new Set(),
              buyers: new Set()
            });
          }
          const entry = coMap.get(item.productId);
          entry.coOccurrences += 1;
          entry.orders.add(order.id);
          entry.buyers.add(order.userId);
        }
      });
    });

    const ranked = Array.from(coMap.entries())
      .map(([pid, d]) => ({
        pid,
        score: d.coOccurrences * 3 + d.orders.size * 2 + d.buyers.size,
        coOccurrences: d.coOccurrences
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit * 2);

    if (ranked.length === 0) return [];

    const products = await prisma.product.findMany({
      where: {
        id: { in: ranked.map(r => r.pid) },
        stock: { some: {} }
      },
      include: { stock: true, secondaryImages: true }
    });

    const prodMap = new Map(products.map(p => [p.id, p]));
    return ranked
      .map(r => {
        const prod = prodMap.get(r.pid);
        if (!prod) return null;
        return {
          ...prod,
          complementScore: r.score,
          boughtTogether: r.coOccurrences
        };
      })
      .filter(Boolean)
      .slice(0, limit);
  } catch (error) {
    console.error('Complementary products error:', error);
    return [];
  }
}

// ==================== MAIN ROUTES ====================

router.get('/', optionalAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { type = 'mixed', limit = config.limits.defaultRecommendations } = req.query;
    const safeLimit = Math.min(
      Number(limit) || config.limits.defaultRecommendations,
      config.limits.maxRecommendations
    );

    let recommendations = [];
    const startTime = Date.now();

    if (!userId) {
      const cacheKey = `guest_${type}_${safeLimit}`;
      recommendations = recommendationCache.get(cacheKey);

      if (!recommendations) {
        if (type === 'trending') {
          recommendations = await getTrendingProducts(safeLimit);
        } else {
          recommendations = await getRandomProducts(safeLimit);
        }
        recommendationCache.set(cacheKey, recommendations);
      }

      recommendations = await applyFlashSaleInfo(recommendations);

      return res.json(
        recommendations.map((product, index) => ({
          ...product,
          recommendationType: type,
          score: recommendations.length - index,
          reason:
            type === 'trending'
              ? `${product.trendingUsers || 'Nhiều'} người đang quan tâm`
              : 'Sản phẩm phổ biến',
          confidence: 0.5
        }))
      );
    }

    switch (type) {
      case 'collaborative':
        recommendations = await getCollaborativeRecommendations(userId, safeLimit);
        break;
      case 'content':
        recommendations = await getContentBasedRecommendations(userId, safeLimit);
        break;
      case 'trending':
        recommendations = await getTrendingProducts(safeLimit);
        break;
      case 'new':
        recommendations = await getPersonalizedNewArrivals(userId, safeLimit);
        break;
      case 'mixed':
      default: {
        const distributions = await getDynamicDistribution(userId, safeLimit);
        const [content, collab, trending, newArrivals, viewCount] = await Promise.all([
          getContentBasedRecommendations(userId, distributions.content),
          getCollaborativeRecommendations(userId, distributions.collaborative),
          getTrendingProducts(distributions.trending),
          getPersonalizedNewArrivals(userId, distributions.new),
          prisma.userViewHistory.count({ where: { userId } })
        ]);

        const seen = new Set();
        const merged = [];
        const isActiveUser = viewCount > config.tracking.viewCountThreshold;
        const priorityOrder = isActiveUser
          ? [content, collab, trending, newArrivals]
          : [trending, content, newArrivals, collab];

        priorityOrder.forEach(list => {
          list.forEach(product => {
            const pid = product?.id || product?._id;
            if (pid && !seen.has(pid) && merged.length < safeLimit) {
              seen.add(pid);
              merged.push(product);
            }
          });
        });

        recommendations = merged;
      }
    }

    if (recommendations.length === 0) {
      recommendations = await getRandomProducts(safeLimit);
    }

    recommendations = await applyFlashSaleInfo(recommendations);

    const enriched = recommendations.map((product, index) => ({
      ...product,
      recommendationType: type,
      score: recommendations.length - index,
      reason: getRecommendationReason(type, product),
      confidence: calculateConfidence(type, index, recommendations.length),
      responseTime: Date.now() - startTime
    }));

    res.json(enriched);
  } catch (error) {
    console.error('Recommendation error:', error);
    const fallback = await getRandomProducts(20);
    const withFlashSale = await applyFlashSaleInfo(fallback);
    res.json(
      withFlashSale.map(p => ({
        ...p,
        recommendationType: 'fallback',
        reason: 'Sản phẩm gợi ý'
      }))
    );
  }
});

// Get product-specific recommendations
router.get('/product/:productId', optionalAuth, async (req, res) => {
  try {
    const { productId } = req.params;
    const userId = req.userId;

    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    if (userId) {
      recommendationCache.trackUserActivity(userId);
    }

    const response = {
      similar: [],
      complementary: [],
      userRecommended: []
    };

    try {
      const candidates = await prisma.product.findMany({
        where: {
          id: { not: productId },
          category: product.category,
          stock: { some: {} },
          price: {
            gte: product.price * 0.6,
            lte: product.price * 1.5
          }
        },
        include: { stock: true, secondaryImages: true },
        take: 30
      });

      const baseTags = safeParseJson(product.tags, []);
      const scored = candidates.map(c => {
        const cTags = safeParseJson(c.tags, []);
        const commonTags = cTags.filter(t => baseTags.includes(t)).length;
        const priceSim =
          5 * (1 - Math.abs(c.price - product.price) / Math.max(1, c.price + product.price));
        const tagSim = 3 * (commonTags / Math.max(cTags.length, 1));
        const similarityScore =
          10 +
          (c.brand === product.brand ? 5 : 0) +
          priceSim +
          tagSim +
          (c.rating || 0) * 0.5 +
          Math.log10((c.viewCount || 0) + 1);
        return { ...c, similarityScore };
      });

      scored.sort((a, b) => b.similarityScore - a.similarityScore);
      response.similar = await applyFlashSaleInfo(scored.slice(0, 10));
    } catch (error) {
      console.error('Error getting similar products:', error);
    }

    try {
      const complementary = await getComplementaryProducts([productId], 10);
      response.complementary = await applyFlashSaleInfo(complementary);
    } catch (error) {
      console.error('Error getting complementary products:', error);
    }

    if (userId) {
      try {
        const userCacheKey = `product_user_${productId}_${userId}`;
        let userRecommended = recommendationCache.get(userCacheKey);

        if (!userRecommended) {
          const buyerOrders = await prisma.order.findMany({
            where: {
              userId: { not: userId },
              orderStatus: { not: 'cancelled' },
              items: { some: { productId } }
            },
            select: { userId: true },
            take: 50
          });

          const similarUserIds = [...new Set(buyerOrders.map(o => o.userId))];
          if (similarUserIds.length > 0) {
            const otherOrders = await prisma.order.findMany({
              where: {
                userId: { in: similarUserIds },
                orderStatus: { not: 'cancelled' }
              },
              include: { items: true }
            });

            const countMap = new Map();
            otherOrders.forEach(o => {
              o.items.forEach(item => {
                if (item.productId !== productId) {
                  countMap.set(item.productId, (countMap.get(item.productId) || 0) + 1);
                }
              });
            });

            const topIds = Array.from(countMap.entries())
              .sort((a, b) => b[1] - a[1])
              .slice(0, 5)
              .map(([pid]) => pid);

            userRecommended =
              topIds.length > 0
                ? await prisma.product.findMany({
                    where: { id: { in: topIds }, stock: { some: {} } },
                    include: { stock: true, secondaryImages: true }
                  })
                : [];
          } else {
            userRecommended = [];
          }

          recommendationCache.set(userCacheKey, userRecommended, true);
        }

        response.userRecommended = await applyFlashSaleInfo(userRecommended.slice(0, 5));
      } catch (error) {
        console.error('Error getting user recommendations:', error);
      }
    }

    res.json(response);
  } catch (error) {
    console.error('Product recommendation error:', error);
    res.json({ similar: [], complementary: [], userRecommended: [] });
  }
});

// Enhanced tracking endpoint
router.post('/track', protect, async (req, res) => {
  try {
    const { action, productId, duration, metadata = {} } = req.body;
    const userId = req.user.id;

    const validActions = [
      'view',
      'search',
      'addToCart',
      'wishlist',
      'purchase',
      'click',
      'recommendation_load',
      'scroll'
    ];
    if (!validActions.includes(action)) {
      return res.status(400).json({ message: 'Invalid action type' });
    }

    if (['view', 'addToCart', 'wishlist', 'click'].includes(action) && !productId) {
      return res.status(400).json({ message: 'Product ID is required for this action' });
    }

    recommendationCache.invalidateUser(userId);
    if (['view', 'addToCart', 'wishlist', 'purchase'].includes(action)) {
      recommendationCache.invalidatePattern('trending');
    }

    switch (action) {
      case 'view':
        if (duration && duration >= config.tracking.minViewDuration) {
          await Promise.all([
            prisma.userViewHistory.create({
              data: {
                userId,
                productId: String(productId),
                viewedAt: new Date(),
                duration: Math.min(Number(duration), 3600),
                source: metadata.source || 'direct'
              }
            }),
            prisma.product.update({
              where: { id: String(productId) },
              data: { viewCount: { increment: 1 } }
            })
          ]);
        }
        break;

      case 'search':
        if (metadata.query) {
          await prisma.userSearchHistory.create({
            data: {
              userId,
              query: metadata.query.toLowerCase().trim(),
              searchedAt: new Date(),
              resultsCount: metadata.resultsCount || 0,
              clickedResults: JSON.stringify(metadata.clickedResults || [])
            }
          });
        }
        break;

      case 'addToCart':
        if (productId) {
          await prisma.userCartAddition.create({
            data: {
              userId,
              productId: String(productId),
              timestamp: new Date(),
              removed: false
            }
          });
        }
        break;

      case 'wishlist':
        if (productId && metadata.wishlistAction) {
          if (metadata.wishlistAction === 'add') {
            await prisma.userWishlist.upsert({
              where: { userId_productId: { userId, productId: String(productId) } },
              update: {},
              create: { userId, productId: String(productId), addedAt: new Date() }
            });
          } else {
            await prisma.userWishlist.deleteMany({
              where: { userId, productId: String(productId) }
            });
          }
        }
        break;

      case 'purchase':
        if (metadata.orderId) {
          await prisma.user.update({
            where: { id: userId },
            data: {
              totalOrders: { increment: 1 },
              totalSpent: { increment: Number(metadata.totalAmount) || 0 },
              lastPurchaseDate: new Date()
            }
          });
          recommendationCache.invalidatePattern('collab');
        }
        break;

      default:
        break;
    }

    res.json({
      success: true,
      message: 'Tracking recorded',
      cacheInvalidated: true
    });
  } catch (error) {
    console.error('Tracking error:', error);
    res.json({ success: false, message: 'Tracking failed but request continued' });
  }
});

// Real-time recommendations update endpoint
router.get('/realtime', protect, async (req, res) => {
  try {
    const userId = req.user.id;
    const { limit = 10 } = req.query;

    recommendationCache.invalidateUser(userId);
    const recommendations = await getContentBasedRecommendations(userId, Number(limit));
    const withFlashSale = await applyFlashSaleInfo(recommendations);

    res.json({
      recommendations: withFlashSale,
      timestamp: new Date(),
      cached: false
    });
  } catch (error) {
    console.error('Real-time recommendations error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get recommendation stats
router.get('/stats', protect, async (req, res) => {
  try {
    const userId = req.user.id;
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [totalViews, totalSearches, wishlistCount, cartCount, recentViews, recentSearches, orders] =
      await Promise.all([
        prisma.userViewHistory.count({ where: { userId } }),
        prisma.userSearchHistory.count({ where: { userId } }),
        prisma.userWishlist.count({ where: { userId } }),
        prisma.userCartAddition.count({ where: { userId } }),
        prisma.userViewHistory.findMany({ where: { userId, viewedAt: { gte: oneDayAgo } } }),
        prisma.userSearchHistory.findMany({ where: { userId, searchedAt: { gte: oneDayAgo } } }),
        prisma.order.findMany({
          where: { userId, orderStatus: { not: 'cancelled' } },
          include: { items: { include: { product: { select: { category: true } } } } }
        })
      ]);

    const categoryCount = new Map();
    orders.forEach(order => {
      order.items.forEach(item => {
        if (item.product?.category) {
          const cat = item.product.category;
          const prev = categoryCount.get(cat) || { count: 0, totalSpent: 0 };
          categoryCount.set(cat, {
            count: prev.count + item.quantity,
            totalSpent: prev.totalSpent + item.price * item.quantity
          });
        }
      });
    });

    const favoriteCategories = Array.from(categoryCount.entries())
      .map(([_id, data]) => ({ _id, ...data }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const score =
      totalViews * 1 +
      totalSearches * 0.5 +
      wishlistCount * 2 +
      cartCount * 1.5 +
      orders.length * 3;
    const dataRichness = score > 50 ? 'high' : score > 20 ? 'medium' : 'low';

    res.json({
      totalViews,
      totalPurchases: orders.length,
      favoriteCategories,
      recentActivity: {
        recentViews,
        recentSearches
      },
      recommendationQuality: {
        personalizedAvailable:
          totalViews > config.tracking.viewCountThreshold || orders.length > 0,
        dataRichness
      }
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Admin: Get analytics
router.get('/admin/analytics', protect, async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin only' });
    }

    const now = new Date();
    const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
    const oneWeekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      activeToday,
      activeWeek,
      popularProducts,
      conversionCandidates,
      weeklyOrders
    ] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { lastLoginDate: { gte: oneDayAgo } } }),
      prisma.user.count({ where: { lastLoginDate: { gte: oneWeekAgo } } }),
      prisma.product.findMany({
        where: { viewCount: { gt: 0 } },
        select: { id: true, name: true, category: true, viewCount: true, totalOrders: true },
        orderBy: { viewCount: 'desc' },
        take: 10
      }),
      prisma.product.findMany({
        where: { viewCount: { gt: 0 }, totalOrders: { gt: 0 } },
        select: { id: true, name: true, category: true, viewCount: true, totalOrders: true }
      }),
      prisma.order.findMany({
        where: { createdAt: { gte: oneWeekAgo }, orderStatus: { not: 'cancelled' } },
        select: { totalAmount: true }
      })
    ]);

    const highConversion = conversionCandidates
      .map(p => ({
        _id: p.id,
        name: p.name,
        category: p.category,
        viewCount: p.viewCount,
        totalOrders: p.totalOrders,
        conversionRate: Number(((p.totalOrders / p.viewCount) * 100).toFixed(2))
      }))
      .sort((a, b) => b.conversionRate - a.conversionRate)
      .slice(0, 10);

    res.json({
      users: { total: totalUsers, activeToday, activeWeek },
      products: {
        popular: popularProducts.map(p => ({ ...p, _id: p.id })),
        highConversion
      },
      orders: {
        weeklyCount: weeklyOrders.length,
        weeklyRevenue: weeklyOrders.reduce((s, o) => s + o.totalAmount, 0)
      },
      cache: recommendationCache.getStats(),
      timestamp: new Date()
    });
  } catch (error) {
    console.error('Admin analytics error:', error);
    res.status(500).json({ message: error.message });
  }
});

// ==================== HELPER FUNCTIONS ====================
function getRecommendationReason(type, product) {
  const reasons = {
    collaborative: 'Người có sở thích tương tự đã mua',
    content: 'Phù hợp với sở thích của bạn',
    trending: `${product?.trendingUsers || 'Nhiều'} người đang quan tâm`,
    new: 'Sản phẩm mới phù hợp với bạn',
    mixed: 'Được đề xuất cho bạn',
    fallback: 'Sản phẩm phổ biến'
  };
  return reasons[type] || 'Sản phẩm đề xuất';
}

function calculateConfidence(type, index, total) {
  const baseConfidence = {
    collaborative: 0.85,
    content: 0.9,
    trending: 0.7,
    new: 0.6,
    mixed: 0.8,
    fallback: 0.5
  };
  const base = baseConfidence[type] || 0.5;
  const positionPenalty = (index / Math.max(1, total)) * 0.2;
  return Math.max(0.3, base - positionPenalty);
}

// ==================== SCHEDULED TASKS ====================
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of recommendationCache.cache) {
    const maxAge = value.isPersonalized
      ? config.cache.personalizedDuration * 2
      : config.cache.duration * 2;
    if (now - value.timestamp > maxAge) {
      recommendationCache.cache.delete(key);
    }
  }
  for (const [userId, lastActivity] of recommendationCache.userActivity) {
    if (now - lastActivity > 30 * 60 * 1000) {
      recommendationCache.userActivity.delete(userId);
    }
  }
}, 5 * 60 * 1000);

setInterval(() => {
  recommendationCache.invalidatePattern('trending');
}, 30 * 1000);

setInterval(async () => {
  try {
    const now = new Date();
    const oneMinuteAgo = new Date(now - 60 * 1000);
    const activeSales = await prisma.flashSale.findMany({
      where: {
        OR: [
          { startDate: { gte: oneMinuteAgo, lte: now } },
          { endDate: { gte: oneMinuteAgo, lte: now } }
        ]
      }
    });

    if (activeSales.length > 0) {
      recommendationCache.invalidatePattern('trending');
      recommendationCache.invalidatePattern('guest');
      recommendationCache.clear();
    }
  } catch (error) {
    console.error('[Flash Sale Check] Error:', error);
  }
}, 60 * 1000);

router.use((error, req, res, next) => {
  console.error('[Recommendation Error]', error.message);
  getRandomProducts(20)
    .then(async products => {
      const withFlashSale = await applyFlashSaleInfo(products);
      res.json(
        withFlashSale.map(p => ({
          ...p,
          recommendationType: 'fallback',
          reason: 'Sản phẩm gợi ý',
          confidence: 0.5,
          error: true
        }))
      );
    })
    .catch(() => {
      res.status(500).json({ message: 'Unable to fetch recommendations', fallback: true, error: true });
    });
});

module.exports = router;