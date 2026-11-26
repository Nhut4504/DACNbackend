// backend/routes/products.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');
const { getActiveFlashSales, formatProduct, safeParseJson } = require('../utils/prismaFormatters');

function parseSortOption(sort = '-createdAt') {
  const desc = sort.startsWith('-');
  const field = desc ? sort.slice(1) : sort;
  const allowedFields = ['createdAt', 'price', 'rating', 'totalOrders', 'viewCount', 'name'];
  if (!allowedFields.includes(field)) {
    return { createdAt: 'desc' };
  }
  return { [field]: desc ? 'desc' : 'asc' };
}

// ==================== PUBLIC ROUTES ====================

// Get all products with advanced filtering and flash sale info
router.get('/', async (req, res) => {
  try {
    const {
      search,
      category,
      brand,
      minPrice,
      maxPrice,
      price,
      size,
      color,
      rating,
      sort = '-createdAt',
      page = 1,
      limit = 12
    } = req.query;

    const where = {};

    if (search) {
      where.OR = [
        { name: { contains: String(search) } },
        { description: { contains: String(search) } },
        { tags: { contains: String(search) } }
      ];
    }

    if (category) where.category = String(category);
    if (brand) where.brand = String(brand);

    if (price && typeof price === 'object') {
      where.price = {};
      if (price.min !== undefined) where.price.gte = Number(price.min);
      if (price.max !== undefined) where.price.lte = Number(price.max);
    } else if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = Number(minPrice);
      if (maxPrice) where.price.lte = Number(maxPrice);
    }

    if (size) {
      const sizes = Array.isArray(size) ? size : [size];
      where.stock = { some: { size: { in: sizes.map(String) } } };
    }

    if (color) {
      const colors = Array.isArray(color) ? color : [color];
      where.AND = [
        ...(where.AND || []),
        { stock: { some: { color: { in: colors.map(String) } } } }
      ];
    }

    if (rating) {
      const minRating = parseFloat(String(rating).replace('+', ''));
      if (!Number.isNaN(minRating)) {
        where.rating = { gte: minRating };
      }
    }

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.max(1, Number(limit));

    const [total, products, activeSales] = await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        include: { stock: true, secondaryImages: true },
        orderBy: parseSortOption(String(sort)),
        skip: (pageNum - 1) * limitNum,
        take: limitNum
      }),
      getActiveFlashSales()
    ]);

    const finalProducts = products.map(p => formatProduct(p, activeSales));

    res.json({
      products: finalProducts,
      pagination: {
        page: pageNum,
        pages: Math.ceil(total / limitNum),
        total
      }
    });
  } catch (error) {
    console.error('Error fetching products:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get all unique categories
router.get('/categories', async (req, res) => {
  try {
    const rows = await prisma.product.findMany({
      distinct: ['category'],
      select: { category: true }
    });
    res.json(rows.map(r => r.category).filter(Boolean));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all unique brands
router.get('/brands', async (req, res) => {
  try {
    const rows = await prisma.product.findMany({
      distinct: ['brand'],
      select: { brand: true }
    });
    res.json(rows.map(r => r.brand).filter(Boolean));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get price range
router.get('/price-range', async (req, res) => {
  try {
    const agg = await prisma.product.aggregate({
      _min: { price: true },
      _max: { price: true }
    });
    res.json({
      min: agg._min.price ?? 0,
      max: agg._max.price ?? 10000000
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all unique sizes
router.get('/sizes', async (req, res) => {
  try {
    const [stockRows, products] = await Promise.all([
      prisma.productStock.findMany({ distinct: ['size'], select: { size: true } }),
      prisma.product.findMany({ select: { sizes: true } })
    ]);
    const allSizes = new Set(stockRows.map(s => s.size).filter(Boolean));
    products.forEach(p => safeParseJson(p.sizes, []).forEach(s => allSizes.add(s)));
    res.json(Array.from(allSizes).filter(Boolean));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all unique colors
router.get('/colors', async (req, res) => {
  try {
    const [stockRows, products] = await Promise.all([
      prisma.productStock.findMany({ distinct: ['color'], select: { color: true } }),
      prisma.product.findMany({ select: { colors: true } })
    ]);
    const allColors = new Set(stockRows.map(c => c.color).filter(Boolean));
    products.forEach(p => safeParseJson(p.colors, []).forEach(c => allColors.add(c)));
    res.json(Array.from(allColors).filter(Boolean));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Search suggestions
router.get('/search/suggestions', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || String(q).length < 2) return res.json([]);

    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        where: {
          OR: [
            { name: { contains: String(q) } },
            { brand: { contains: String(q) } },
            { category: { contains: String(q) } }
          ]
        },
        include: { stock: true, secondaryImages: true },
        take: 5
      }),
      getActiveFlashSales()
    ]);

    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Search products
router.get('/search/query', async (req, res) => {
  try {
    const { q, limit = 20 } = req.query;
    if (!q) return res.json([]);

    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        where: {
          OR: [
            { name: { contains: String(q) } },
            { description: { contains: String(q) } },
            { tags: { contains: String(q) } },
            { brand: { contains: String(q) } },
            { category: { contains: String(q) } }
          ]
        },
        include: { stock: true, secondaryImages: true },
        take: Number(limit)
      }),
      getActiveFlashSales()
    ]);

    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: 'Error searching products' });
  }
});

// Popular products
router.get('/filter/popular', async (req, res) => {
  try {
    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        include: { stock: true, secondaryImages: true },
        orderBy: [{ totalOrders: 'desc' }, { viewCount: 'desc' }],
        take: 8
      }),
      getActiveFlashSales()
    ]);
    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Trending products
router.get('/filter/trending', async (req, res) => {
  try {
    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        include: { stock: true, secondaryImages: true },
        orderBy: [{ viewCount: 'desc' }, { createdAt: 'desc' }],
        take: 16
      }),
      getActiveFlashSales()
    ]);

    const formatted = products.map(p => formatProduct(p, activeSales));
    formatted.sort((a, b) => {
      if (a.isFlashSale && !b.isFlashSale) return -1;
      if (!a.isFlashSale && b.isFlashSale) return 1;
      const scoreA = (a.viewCount || 0) + new Date(a.createdAt).getTime();
      const scoreB = (b.viewCount || 0) + new Date(b.createdAt).getTime();
      return scoreB - scoreA;
    });

    res.json(formatted.slice(0, 8));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Trending products (compatibility endpoint)
router.get('/trending/now', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        include: { stock: true, secondaryImages: true },
        orderBy: [{ viewCount: 'desc' }, { totalOrders: 'desc' }],
        take: limit * 2
      }),
      getActiveFlashSales()
    ]);

    const formatted = products.map(p => formatProduct(p, activeSales));
    formatted.sort((a, b) => {
      if (a.isFlashSale && !b.isFlashSale) return -1;
      if (!a.isFlashSale && b.isFlashSale) return 1;
      const scoreA = (a.viewCount || 0) + (a.totalOrders || 0) * 10;
      const scoreB = (b.viewCount || 0) + (b.totalOrders || 0) * 10;
      return scoreB - scoreA;
    });

    res.json(formatted.slice(0, limit));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching trending products' });
  }
});

// New arrivals
router.get('/filter/new-arrivals', async (req, res) => {
  try {
    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        include: { stock: true, secondaryImages: true },
        orderBy: { createdAt: 'desc' },
        take: 8
      }),
      getActiveFlashSales()
    ]);
    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Products by category
router.get('/category/:category', async (req, res) => {
  try {
    const { category } = req.params;
    const { limit = 20, page = 1 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        where: { category },
        include: { stock: true, secondaryImages: true },
        skip,
        take: Number(limit)
      }),
      getActiveFlashSales()
    ]);

    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching products' });
  }
});

// Batch products with flash sale
router.post('/batch-with-flash-sale', async (req, res) => {
  try {
    const { productIds } = req.body;
    if (!productIds || !Array.isArray(productIds)) {
      return res.status(400).json({ message: 'Invalid product IDs' });
    }

    const [products, activeSales] = await Promise.all([
      prisma.product.findMany({
        where: { id: { in: productIds.map(String) } },
        include: { stock: true, secondaryImages: true }
      }),
      getActiveFlashSales()
    ]);

    res.json(products.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching products' });
  }
});

// Get single product
router.get('/:id', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { stock: true, secondaryImages: true }
    });

    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    // Track view if logged in
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer')) {
      try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key123456');
        const userId = decoded?.id || decoded?.userId;
        if (userId) {
          await prisma.product.update({
            where: { id: product.id },
            data: { viewCount: { increment: 1 } }
          });

          await prisma.userViewHistory.deleteMany({
            where: { userId: String(userId), productId: product.id }
          });
          await prisma.userViewHistory.create({
            data: {
              userId: String(userId),
              productId: product.id,
              viewedAt: new Date(),
              source: req.query.source ? String(req.query.source) : 'direct'
            }
          });
        }
      } catch (e) {}
    }

    const activeSales = await getActiveFlashSales();
    res.json(formatProduct(product, activeSales));
  } catch (error) {
    console.error('Error fetching product:', error);
    res.status(500).json({ message: error.message });
  }
});

// Related products
router.get('/:id/related', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const [relatedProducts, activeSales] = await Promise.all([
      prisma.product.findMany({
        where: {
          id: { not: product.id },
          OR: [
            { category: product.category },
            ...(product.brand ? [{ brand: product.brand }] : [])
          ]
        },
        include: { stock: true, secondaryImages: true },
        take: 8
      }),
      getActiveFlashSales()
    ]);

    res.json(relatedProducts.map(p => formatProduct(p, activeSales)));
  } catch (error) {
    res.status(500).json({ message: 'Error fetching related products' });
  }
});

// Get effective product price
router.get('/:id/price', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const activeSales = await getActiveFlashSales();
    const formatted = formatProduct(product, activeSales);

    if (formatted.isFlashSale && formatted.flashSale) {
      return res.json({
        price: formatted.flashSale.discountPrice,
        originalPrice: product.price,
        isFlashSale: true,
        discountPercentage: formatted.flashSale.discountPercentage,
        flashSaleId: formatted.flashSale.saleId
      });
    }

    res.json({
      price: product.price,
      originalPrice: product.price,
      isFlashSale: false,
      discountPercentage: 0,
      flashSaleId: null
    });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching price' });
  }
});

// ==================== PROTECTED ROUTES (ADMIN) ====================

router.post('/', protect, async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const {
      name, description, price, images = [], secondaryImages = [],
      category, subcategory, brand, sizes = [], colors = [], stock = [], tags = []
    } = req.body;

    const created = await prisma.product.create({
      data: {
        name,
        description,
        price: Number(price),
        images: JSON.stringify(images),
        category,
        subcategory: subcategory || null,
        brand: brand || null,
        sizes: JSON.stringify(sizes),
        colors: JSON.stringify(colors),
        tags: JSON.stringify(tags),
        stock: {
          create: stock.map(s => ({
            size: s.size,
            color: s.color,
            quantity: Number(s.quantity) || 0
          }))
        },
        secondaryImages: {
          create: secondaryImages.map((img, idx) => ({
            url: img.url,
            type: img.type || 'detail',
            caption: img.caption || null,
            order: img.order ?? idx
          }))
        }
      },
      include: { stock: true, secondaryImages: true }
    });

    res.status(201).json(formatProduct(created));
  } catch (error) {
    console.error('Error creating product:', error);
    res.status(400).json({ message: error.message });
  }
});

router.put('/:id', protect, async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const {
      name, description, price, images, secondaryImages,
      category, subcategory, brand, sizes, colors, stock, tags
    } = req.body;

    const data = {};
    if (name !== undefined) data.name = name;
    if (description !== undefined) data.description = description;
    if (price !== undefined) data.price = Number(price);
    if (images !== undefined) data.images = JSON.stringify(images);
    if (category !== undefined) data.category = category;
    if (subcategory !== undefined) data.subcategory = subcategory;
    if (brand !== undefined) data.brand = brand;
    if (sizes !== undefined) data.sizes = JSON.stringify(sizes);
    if (colors !== undefined) data.colors = JSON.stringify(colors);
    if (tags !== undefined) data.tags = JSON.stringify(tags);

    if (Array.isArray(stock)) {
      await prisma.productStock.deleteMany({ where: { productId: req.params.id } });
      data.stock = {
        create: stock.map(s => ({
          size: s.size,
          color: s.color,
          quantity: Number(s.quantity) || 0
        }))
      };
    }

    if (Array.isArray(secondaryImages)) {
      await prisma.productSecondaryImage.deleteMany({ where: { productId: req.params.id } });
      data.secondaryImages = {
        create: secondaryImages.map((img, idx) => ({
          url: img.url,
          type: img.type || 'detail',
          caption: img.caption || null,
          order: img.order ?? idx
        }))
      };
    }

    const updated = await prisma.product.update({
      where: { id: req.params.id },
      data,
      include: { stock: true, secondaryImages: true }
    });

    res.json(formatProduct(updated));
  } catch (error) {
    console.error('Error updating product:', error);
    res.status(400).json({ message: error.message });
  }
});

router.delete('/:id', protect, async (req, res) => {
  try {
    if (req.user.email !== 'admin@gmail.com' && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const activeSaleItem = await prisma.flashSaleProduct.findFirst({
      where: {
        productId: req.params.id,
        flashSale: { isActive: true }
      }
    });

    if (activeSaleItem) {
      return res.status(400).json({
        message: 'Cannot delete product that is in active flash sale'
      });
    }

    await prisma.product.delete({ where: { id: req.params.id } });
    res.json({ message: 'Product deleted successfully' });
  } catch (error) {
    console.error('Error deleting product:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;