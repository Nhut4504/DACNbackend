// backend/routes/users.js
const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');
const { formatUser, formatProduct, safeParseJson } = require('../utils/prismaFormatters');

// Hàm tính toán lại thống kê mua hàng từ các đơn đã giao thành công
async function computeUserAnalytics(userId) {
  const orders = await prisma.order.findMany({
    where: { userId, orderStatus: 'delivered' },
    include: {
      items: {
        include: {
          product: { select: { category: true, brand: true } }
        }
      }
    },
    orderBy: { deliveredAt: 'desc' }
  });

  const totalSpent = orders.reduce((sum, o) => sum + o.totalAmount, 0);
  const totalOrders = orders.length;
  const averageOrderValue = totalOrders > 0 ? totalSpent / totalOrders : 0;
  const lastPurchaseDate = orders.length > 0 ? (orders[0].deliveredAt || orders[0].createdAt) : null;

  const categoryCount = {};
  const brandCount = {};
  for (const order of orders) {
    for (const item of order.items) {
      if (item.product?.category) {
        categoryCount[item.product.category] = (categoryCount[item.product.category] || 0) + item.quantity;
      }
      if (item.product?.brand) {
        brandCount[item.product.brand] = (brandCount[item.product.brand] || 0) + item.quantity;
      }
    }
  }

  const favoriteCategory = Object.keys(categoryCount).length > 0
    ? Object.entries(categoryCount).sort((a, b) => b[1] - a[1])[0][0]
    : null;
  const favoriteBrand = Object.keys(brandCount).length > 0
    ? Object.entries(brandCount).sort((a, b) => b[1] - a[1])[0][0]
    : null;

  return { totalSpent, totalOrders, averageOrderValue, lastPurchaseDate, favoriteCategory, favoriteBrand };
}

// Get current user profile with calculated analytics
router.get('/me', protect, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const wishlistRows = await prisma.userWishlist.findMany({
      where: { userId: req.user.id },
      include: { product: { include: { stock: true } } },
      orderBy: { addedAt: 'desc' }
    });

    const wishlist = wishlistRows
      .filter(w => w.product)
      .map(w => ({
        _id: w.id,
        product: formatProduct(w.product),
        addedAt: w.addedAt
      }));

    const analyticsOverride = await computeUserAnalytics(req.user.id);

    res.json(formatUser(user, {
      analyticsOverride,
      interactions: { wishlist }
    }));
  } catch (error) {
    console.error('Error in /me route:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update user profile (partial updates)
router.put('/me', protect, async (req, res) => {
  try {
    const { name, phone, address, preferences } = req.body;
    const data = {};

    if (name !== undefined) data.name = name;
    if (phone !== undefined) data.phone = phone;
    if (address !== undefined) data.address = address;

    if (preferences) {
      if (preferences.size !== undefined) data.prefSize = preferences.size;
      if (preferences.style !== undefined) data.prefStyle = JSON.stringify(preferences.style);
      if (preferences.favoriteColors !== undefined) data.prefFavoriteColors = JSON.stringify(preferences.favoriteColors);
      if (preferences.priceRange?.min !== undefined) data.prefPriceMin = Number(preferences.priceRange.min);
      if (preferences.priceRange?.max !== undefined) data.prefPriceMax = Number(preferences.priceRange.max);
      if (preferences.preferredBrands !== undefined) data.prefBrands = JSON.stringify(preferences.preferredBrands);
      if (preferences.preferredCategories !== undefined) data.prefCategories = JSON.stringify(preferences.preferredCategories);
      if (preferences.notifications?.email !== undefined) data.notifyEmail = Boolean(preferences.notifications.email);
      if (preferences.notifications?.sms !== undefined) data.notifySms = Boolean(preferences.notifications.sms);
      if (preferences.notifications?.promotions !== undefined) data.notifyPromotions = Boolean(preferences.notifications.promotions);
    }

    if (Object.keys(data).length === 0) {
      return res.status(400).json({ message: 'No valid fields to update' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data
    });

    const analyticsOverride = await computeUserAnalytics(req.user.id);
    res.json(formatUser(updatedUser, { analyticsOverride }));
  } catch (error) {
    console.error('Error updating user:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update user preferences only
router.put('/preferences', protect, async (req, res) => {
  try {
    const { preferences } = req.body;
    if (!preferences) {
      return res.status(400).json({ message: 'Preferences data is required' });
    }

    const data = {};
    if (preferences.size !== undefined) data.prefSize = preferences.size;
    if (preferences.style !== undefined) data.prefStyle = JSON.stringify(preferences.style);
    if (preferences.favoriteColors !== undefined) data.prefFavoriteColors = JSON.stringify(preferences.favoriteColors);
    if (preferences.priceRange?.min !== undefined) data.prefPriceMin = Number(preferences.priceRange.min);
    if (preferences.priceRange?.max !== undefined) data.prefPriceMax = Number(preferences.priceRange.max);
    if (preferences.preferredBrands !== undefined) data.prefBrands = JSON.stringify(preferences.preferredBrands);
    if (preferences.preferredCategories !== undefined) data.prefCategories = JSON.stringify(preferences.preferredCategories);
    if (preferences.notifications?.email !== undefined) data.notifyEmail = Boolean(preferences.notifications.email);
    if (preferences.notifications?.sms !== undefined) data.notifySms = Boolean(preferences.notifications.sms);
    if (preferences.notifications?.promotions !== undefined) data.notifyPromotions = Boolean(preferences.notifications.promotions);

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data
    });

    res.json(formatUser(updated).preferences);
  } catch (error) {
    console.error('Error updating preferences:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user's wishlist
router.get('/wishlist', protect, async (req, res) => {
  try {
    const rows = await prisma.userWishlist.findMany({
      where: { userId: req.user.id },
      include: { product: { include: { stock: true } } },
      orderBy: { addedAt: 'desc' }
    });

    const wishlistWithDates = rows
      .filter(item => item.product)
      .map(item => ({
        _id: item.id,
        product: formatProduct(item.product),
        addedAt: item.addedAt
      }));

    res.json(wishlistWithDates);
  } catch (error) {
    console.error('Error in /wishlist GET route:', error);
    res.status(500).json({ message: error.message });
  }
});

// Manage wishlist (add/remove)
router.post('/wishlist', protect, async (req, res) => {
  try {
    const { productId, action } = req.body;
    const userId = req.user.id;

    if (!productId || !action) {
      return res.status(400).json({ message: 'Product ID and action are required' });
    }
    if (!['add', 'remove'].includes(action)) {
      return res.status(400).json({ message: 'Action must be "add" or "remove"' });
    }

    const product = await prisma.product.findUnique({ where: { id: String(productId) } });
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    if (action === 'add') {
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

    const rows = await prisma.userWishlist.findMany({
      where: { userId },
      include: { product: { include: { stock: true } } },
      orderBy: { addedAt: 'desc' }
    });

    const wishlistWithDates = rows
      .filter(item => item.product)
      .map(item => ({
        _id: item.id,
        product: formatProduct(item.product),
        addedAt: item.addedAt
      }));

    res.json(wishlistWithDates);
  } catch (error) {
    console.error('Error in /wishlist POST route:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user's view history
router.get('/view-history', protect, async (req, res) => {
  try {
    const rows = await prisma.userViewHistory.findMany({
      where: { userId: req.user.id },
      include: { product: { include: { stock: true } } },
      orderBy: { viewedAt: 'desc' },
      take: 100
    });

    const uniqueProducts = new Map();
    rows.forEach(item => {
      if (item.product && !uniqueProducts.has(item.productId)) {
        uniqueProducts.set(item.productId, {
          _id: item.id,
          product: formatProduct(item.product),
          viewedAt: item.viewedAt,
          duration: item.duration || 0,
          source: item.source || 'direct'
        });
      }
    });

    res.json(Array.from(uniqueProducts.values()).slice(0, 50));
  } catch (error) {
    console.error('Error fetching view history:', error);
    res.status(500).json({ message: error.message });
  }
});

// Add to view history
router.post('/view-history', protect, async (req, res) => {
  try {
    const { productId, duration = 0, source = 'direct' } = req.body;
    if (!productId) return res.status(400).json({ message: 'Product ID is required' });

    const product = await prisma.product.findUnique({ where: { id: String(productId) } });
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    await prisma.userViewHistory.deleteMany({
      where: {
        userId: req.user.id,
        productId: String(productId),
        viewedAt: { gte: today }
      }
    });

    await prisma.userViewHistory.create({
      data: {
        userId: req.user.id,
        productId: String(productId),
        viewedAt: new Date(),
        duration: Number(duration) || 0,
        source
      }
    });

    res.json({ message: 'View history updated successfully', productId, duration, source });
  } catch (error) {
    console.error('Error adding to view history:', error);
    res.status(500).json({ message: error.message });
  }
});

// Clear view history
router.delete('/view-history', protect, async (req, res) => {
  try {
    await prisma.userViewHistory.deleteMany({ where: { userId: req.user.id } });
    res.json({ message: 'View history cleared successfully' });
  } catch (error) {
    console.error('Error clearing view history:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user analytics/stats
router.get('/stats', protect, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const [totalViews, wishlistItems, analytics] = await Promise.all([
      prisma.userViewHistory.count({ where: { userId: req.user.id } }),
      prisma.userWishlist.count({ where: { userId: req.user.id } }),
      computeUserAnalytics(req.user.id)
    ]);

    res.json({
      totalViews,
      totalPurchases: analytics.totalOrders,
      totalSpent: analytics.totalSpent,
      averageOrderValue: analytics.averageOrderValue,
      wishlistItems,
      lastLoginDate: user.lastLoginDate,
      registrationDate: user.registrationDate || user.createdAt,
      favoriteCategory: analytics.favoriteCategory || user.favoriteCategory,
      favoriteBrand: analytics.favoriteBrand || user.favoriteBrand
    });
  } catch (error) {
    console.error('Error fetching user stats:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update last login time
router.post('/update-login', protect, async (req, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastLoginDate: new Date() }
    });
    res.json({ message: 'Login time updated' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get user's search history
router.get('/search-history', protect, async (req, res) => {
  try {
    const rows = await prisma.userSearchHistory.findMany({
      where: { userId: req.user.id },
      orderBy: { searchedAt: 'desc' },
      take: 20
    });

    res.json(
      rows.map(r => ({
        _id: r.id,
        query: r.query,
        searchedAt: r.searchedAt,
        resultsCount: r.resultsCount,
        clickedResults: safeParseJson(r.clickedResults, [])
      }))
    );
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Add to search history
router.post('/search-history', protect, async (req, res) => {
  try {
    const { query, resultsCount = 0, clickedResults = [] } = req.body;
    if (!query) return res.status(400).json({ message: 'Query is required' });

    await prisma.userSearchHistory.create({
      data: {
        userId: req.user.id,
        query: query.toLowerCase().trim(),
        searchedAt: new Date(),
        resultsCount: Number(resultsCount) || 0,
        clickedResults: JSON.stringify(clickedResults || [])
      }
    });

    res.json({ success: true, message: 'Search tracked successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Clear search history
router.delete('/search-history', protect, async (req, res) => {
  try {
    await prisma.userSearchHistory.deleteMany({ where: { userId: req.user.id } });
    res.json({ message: 'Search history cleared successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Change password
router.put('/change-password', protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Current password and new password are required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters long' });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isValidPassword = await bcrypt.compare(currentPassword, user.password);
    if (!isValidPassword) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await prisma.user.update({
      where: { id: req.user.id },
      data: { password: hashedPassword }
    });

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Delete (deactivate) user account
router.delete('/account', protect, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ message: 'Password confirmation is required' });

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isValidPassword = await bcrypt.compare(password, user.password);
    if (!isValidPassword) {
      return res.status(400).json({ message: 'Password is incorrect' });
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { isActive: false }
    });

    res.json({ message: 'Account deactivated successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Ping endpoint
router.post('/ping', protect, async (req, res) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastLoginDate: new Date() }
    });
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false });
  }
});

// Track product view
router.post('/track-view', protect, async (req, res) => {
  try {
    const { productId, duration, source } = req.body;
    if (!productId) return res.status(400).json({ message: 'Product ID required' });

    await prisma.userViewHistory.create({
      data: {
        userId: req.user.id,
        productId: String(productId),
        viewedAt: new Date(),
        duration: Number(duration) || 0,
        source: source || 'direct'
      }
    });

    await prisma.product.update({
      where: { id: String(productId) },
      data: { viewCount: { increment: 1 } }
    });

    res.json({ success: true });
  } catch (error) {
    console.error('Track view error:', error);
    res.status(500).json({ message: 'Failed to track view' });
  }
});

// Alias /profile routes
router.get('/profile', protect, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    const wishlistRows = await prisma.userWishlist.findMany({
      where: { userId: req.user.id },
      include: { product: { include: { stock: true } } }
    });
    const wishlist = wishlistRows.filter(w => w.product).map(w => ({
      _id: w.id,
      product: formatProduct(w.product),
      addedAt: w.addedAt
    }));
    res.json(formatUser(user, { interactions: { wishlist } }));
  } catch (error) {
    res.status(500).json({ message: 'Failed to get profile' });
  }
});

router.put('/profile', protect, async (req, res) => {
  try {
    const { name, phone, address, preferences } = req.body;
    const data = {};
    if (name) data.name = name;
    if (phone) data.phone = phone;
    if (address) data.address = address;
    if (preferences) {
      if (preferences.size !== undefined) data.prefSize = preferences.size;
      if (preferences.style !== undefined) data.prefStyle = JSON.stringify(preferences.style);
      if (preferences.favoriteColors !== undefined) data.prefFavoriteColors = JSON.stringify(preferences.favoriteColors);
      if (preferences.priceRange?.min !== undefined) data.prefPriceMin = Number(preferences.priceRange.min);
      if (preferences.priceRange?.max !== undefined) data.prefPriceMax = Number(preferences.priceRange.max);
      if (preferences.preferredBrands !== undefined) data.prefBrands = JSON.stringify(preferences.preferredBrands);
      if (preferences.preferredCategories !== undefined) data.prefCategories = JSON.stringify(preferences.preferredCategories);
    }
    const user = await prisma.user.update({ where: { id: req.user.id }, data });
    res.json(formatUser(user));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;