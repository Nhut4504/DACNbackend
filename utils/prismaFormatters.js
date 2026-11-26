// backend/utils/prismaFormatters.js
const prisma = require('../config/prisma');

function safeParseJson(value, fallback = []) {
  if (!value) return fallback;
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch (e) {
    return fallback;
  }
}

// Lấy danh sách Flash Sale đang diễn ra
async function getActiveFlashSales() {
  const now = new Date();
  return prisma.flashSale.findMany({
    where: {
      isActive: true,
      startDate: { lte: now },
      endDate: { gte: now }
    },
    include: {
      products: {
        where: { isActive: true }
      }
    },
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }]
  });
}

// Map Product từ Prisma sang format cũ của MongoDB (kèm _id và thông tin Flash Sale)
function formatProduct(product, activeSales = []) {
  if (!product) return null;

  const images = safeParseJson(product.images, []);
  const sizes = safeParseJson(product.sizes, []);
  const colors = safeParseJson(product.colors, []);
  const tags = safeParseJson(product.tags, []);

  const formatted = {
    ...product,
    _id: product.id,
    images,
    sizes,
    colors,
    tags,
    stock: (product.stock || []).map(s => ({
      ...s,
      _id: s.id
    })),
    secondaryImages: (product.secondaryImages || []).map(img => ({
      ...img,
      _id: img.id
    })),
    flashSaleStats: {
      totalSoldInFlashSales: product.totalSoldInFlashSales || 0,
      lastFlashSaleDate: product.lastFlashSaleDate || null,
      flashSaleRevenue: product.flashSaleRevenue || 0
    }
  };

  // Gắn thông tin Flash Sale nếu sản phẩm đang nằm trong chương trình sale
  let matchedSale = null;
  for (const sale of activeSales) {
    const fp = (sale.products || []).find(
      p => p.productId === product.id && p.isActive && p.soldQuantity < p.maxQuantity
    );
    if (fp) {
      const now = new Date();
      matchedSale = {
        saleId: sale.id,
        saleName: sale.name,
        originalPrice: fp.originalPrice,
        discountPrice: fp.discountPrice,
        discountPercentage: fp.discountPercentage,
        endDate: sale.endDate,
        timeRemaining: Math.max(0, Math.floor((new Date(sale.endDate) - now) / 1000)),
        available: fp.maxQuantity - fp.soldQuantity,
        soldQuantity: fp.soldQuantity,
        maxQuantity: fp.maxQuantity
      };
      break;
    }
  }

  if (matchedSale) {
    formatted.flashSale = matchedSale;
    formatted.isFlashSale = true;
    formatted.effectivePrice = matchedSale.discountPrice;
  } else {
    formatted.effectivePrice = product.price;
    formatted.isFlashSale = false;
  }

  return formatted;
}

// Map User từ Prisma sang format cũ của MongoDB
function formatUser(user, extra = {}) {
  if (!user) return null;
  const { password, ...safeUser } = user;

  const analytics = {
    totalSpent: user.totalSpent ?? 0,
    totalOrders: user.totalOrders ?? 0,
    averageOrderValue: user.averageOrderValue ?? 0,
    lastPurchaseDate: user.lastPurchaseDate || null,
    favoriteCategory: user.favoriteCategory || null,
    favoriteBrand: user.favoriteBrand || null,
    registrationDate: user.registrationDate || user.createdAt,
    lastLoginDate: user.lastLoginDate || null,
    ...(extra.analyticsOverride || {})
  };

  return {
    ...safeUser,
    _id: user.id,
    preferences: {
      size: user.prefSize || '',
      style: safeParseJson(user.prefStyle, []),
      favoriteColors: safeParseJson(user.prefFavoriteColors, []),
      priceRange: {
        min: user.prefPriceMin ?? 0,
        max: user.prefPriceMax ?? 10000000
      },
      preferredBrands: safeParseJson(user.prefBrands, []),
      preferredCategories: safeParseJson(user.prefCategories, []),
      notifications: {
        email: user.notifyEmail ?? true,
        sms: user.notifySms ?? false,
        promotions: user.notifyPromotions ?? true
      }
    },
    recommendationSettings: {
      enablePersonalized: user.enablePersonalized ?? true,
      excludeCategories: safeParseJson(user.excludeCategories, []),
      excludeBrands: safeParseJson(user.excludeBrands, [])
    },
    analytics,
    ...(extra.interactions ? { interactions: extra.interactions } : {})
  };
}

// Kiểm tra giá Flash Sale và trả về giỏ hàng đã format chuẩn
async function syncAndFormatCart(userId) {
  let cart = await prisma.cart.findUnique({
    where: { userId },
    include: {
      items: {
        include: {
          product: {
            include: { stock: true, secondaryImages: true }
          },
          flashSale: {
            include: { products: true }
          }
        }
      }
    }
  });

  if (!cart) {
    cart = await prisma.cart.create({
      data: { userId, totalPrice: 0, totalDiscount: 0 },
      include: { items: [] }
    });
  }

  const now = new Date();
  let totalPrice = 0;
  let totalDiscount = 0;
  const formattedItems = [];

  for (const item of cart.items) {
    if (!item.product) continue;

    let price = item.price;
    let originalPrice = item.originalPrice;
    let isFlashSaleItem = item.isFlashSaleItem;
    let flashSaleId = item.flashSaleId;
    let discountPercentage = item.discountPercentage;
    let flashSaleSnapshot = item.isFlashSaleItem
      ? {
          saleName: item.flashSaleName,
          discountPrice: item.flashSaleDiscPrice,
          endDate: item.flashSaleEndDate,
          addedAt: item.flashSaleAddedAt
        }
      : null;

    let needsUpdate = false;

    if (isFlashSaleItem && flashSaleId) {
      const sale = item.flashSale;
      const flashProd = sale?.products?.find(p => p.productId === item.productId);

      if (
        !sale ||
        !sale.isActive ||
        new Date(sale.startDate) > now ||
        new Date(sale.endDate) < now ||
        !flashProd ||
        !flashProd.isActive ||
        flashProd.soldQuantity >= flashProd.maxQuantity
      ) {
        // Flash sale hết hạn hoặc hết suất -> trả về giá gốc
        isFlashSaleItem = false;
        price = item.product.price;
        originalPrice = null;
        flashSaleId = null;
        discountPercentage = null;
        flashSaleSnapshot = null;
        needsUpdate = true;
      } else if (price !== flashProd.discountPrice) {
        price = flashProd.discountPrice;
        originalPrice = flashProd.originalPrice;
        discountPercentage = flashProd.discountPercentage;
        flashSaleSnapshot = {
          saleName: sale.name,
          discountPrice: flashProd.discountPrice,
          endDate: sale.endDate,
          addedAt: item.flashSaleAddedAt || now
        };
        needsUpdate = true;
      }
    }

    if (needsUpdate) {
      await prisma.cartItem.update({
        where: { id: item.id },
        data: {
          price,
          originalPrice,
          isFlashSaleItem,
          flashSaleId,
          discountPercentage,
          flashSaleName: flashSaleSnapshot?.saleName || null,
          flashSaleDiscPrice: flashSaleSnapshot?.discountPrice || null,
          flashSaleEndDate: flashSaleSnapshot?.endDate || null,
          flashSaleAddedAt: flashSaleSnapshot?.addedAt || null
        }
      });
    }

    const subtotal = price * item.quantity;
    const savings = isFlashSaleItem && originalPrice ? (originalPrice - price) * item.quantity : 0;
    totalPrice += subtotal;
    totalDiscount += savings;

    formattedItems.push({
      _id: item.id,
      product: formatProduct(item.product),
      quantity: item.quantity,
      size: item.size,
      color: item.color,
      price,
      originalPrice,
      isFlashSaleItem,
      discountPercentage,
      flashSaleInfo: flashSaleSnapshot,
      subtotal,
      savings
    });
  }

  if (cart.totalPrice !== totalPrice || cart.totalDiscount !== totalDiscount) {
    await prisma.cart.update({
      where: { id: cart.id },
      data: { totalPrice, totalDiscount }
    });
  }

  return {
    items: formattedItems,
    totalPrice,
    totalDiscount,
    finalPrice: totalPrice,
    itemCount: formattedItems.reduce((sum, i) => sum + i.quantity, 0)
  };
}

module.exports = {
  safeParseJson,
  getActiveFlashSales,
  formatProduct,
  formatUser,
  syncAndFormatCart
};