// backend/routes/admin/flashSales.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');
const { formatProduct, safeParseJson } = require('../../utils/prismaFormatters');

router.use(protect, adminAuth);

const calculateTotalStock = (product) => {
  if (!product?.stock || product.stock.length === 0) return 0;
  return product.stock.reduce((total, item) => total + (item.quantity || 0), 0);
};

const getAvailableStockForFlashSale = async (productId, excludeSaleId = null) => {
  const product = await prisma.product.findUnique({
    where: { id: String(productId) },
    include: { stock: true }
  });
  if (!product) return 0;

  const totalStock = calculateTotalStock(product);
  const now = new Date();

  const existingFlashSales = await prisma.flashSale.findMany({
    where: {
      endDate: { gte: now },
      isActive: true,
      ...(excludeSaleId ? { id: { not: String(excludeSaleId) } } : {}),
      products: { some: { productId: String(productId) } }
    },
    include: {
      products: { where: { productId: String(productId) } }
    }
  });

  let allocatedQuantity = 0;
  existingFlashSales.forEach(sale => {
    const productInSale = sale.products[0];
    if (productInSale) {
      allocatedQuantity += productInSale.maxQuantity - productInSale.soldQuantity;
    }
  });

  return Math.max(0, totalStock - allocatedQuantity);
};

const validateFlashSaleProducts = async (products, excludeSaleId = null) => {
  const errors = [];
  const validatedProducts = [];

  for (const productData of products) {
    const product = await prisma.product.findUnique({
      where: { id: String(productData.productId) }
    });

    if (!product) {
      errors.push(`Product ${productData.productId} not found`);
      continue;
    }

    const availableStock = await getAvailableStockForFlashSale(
      productData.productId,
      excludeSaleId
    );

    if (Number(productData.maxQuantity) > availableStock) {
      errors.push(
        `Product "${product.name}" requested quantity (${productData.maxQuantity}) ` +
          `exceeds available stock (${availableStock})`
      );
      continue;
    }

    const discountPercentage = Number(productData.discountPercentage);
    validatedProducts.push({
      productId: String(productData.productId),
      originalPrice: product.price,
      discountPercentage,
      discountPrice: Math.round(product.price * (1 - discountPercentage / 100)),
      maxQuantity: Number(productData.maxQuantity),
      soldQuantity: Number(productData.soldQuantity) || 0,
      isActive: productData.isActive !== false
    });
  }

  return { validatedProducts, errors };
};

function formatBanner(sale) {
  return {
    image: sale.bannerImage || null,
    title: sale.bannerTitle || null,
    subtitle: sale.bannerSubtitle || null,
    gradient: sale.bannerGradient || 'from-red-600 to-orange-600'
  };
}

// GET /admin/flash-sales/products-with-stock
router.get('/products-with-stock', async (req, res) => {
  try {
    const { excludeSaleId } = req.query;
    const products = await prisma.product.findMany({
      include: { stock: true }
    });

    const productsWithStock = await Promise.all(
      products.map(async product => {
        const totalStock = calculateTotalStock(product);
        const availableForFlashSale = await getAvailableStockForFlashSale(
          product.id,
          excludeSaleId
        );

        return {
          _id: product.id,
          name: product.name,
          price: product.price,
          images: safeParseJson(product.images, []),
          category: product.category,
          brand: product.brand,
          totalStock,
          availableForFlashSale,
          stock: product.stock
        };
      })
    );

    const availableProducts = productsWithStock.filter(p => p.availableForFlashSale > 0);

    res.json({
      products: availableProducts,
      total: availableProducts.length
    });
  } catch (error) {
    console.error('Error fetching products with stock:', error);
    res.status(500).json({ message: 'Error fetching products' });
  }
});

// CHECK stock availability for a product
router.get('/check-stock/:productId', async (req, res) => {
  try {
    const { productId } = req.params;
    const { excludeSaleId, requestedQuantity = 0 } = req.query;

    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { stock: true }
    });
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const totalStock = calculateTotalStock(product);
    const availableForFlashSale = await getAvailableStockForFlashSale(productId, excludeSaleId);

    res.json({
      product: {
        _id: product.id,
        name: product.name,
        price: product.price
      },
      totalStock,
      availableForFlashSale,
      canAddToFlashSale: availableForFlashSale >= Number(requestedQuantity),
      stock: product.stock
    });
  } catch (error) {
    console.error('Error checking stock:', error);
    res.status(500).json({ message: 'Error checking stock' });
  }
});

// GET all flash sales
router.get('/', async (req, res) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;
    const skip = (Number(page) - 1) * Number(limit);
    const now = new Date();

    let where = {};
    if (status === 'active') {
      where = { isActive: true, startDate: { lte: now }, endDate: { gte: now } };
    } else if (status === 'upcoming') {
      where = { isActive: true, startDate: { gt: now } };
    } else if (status === 'ended') {
      where = { endDate: { lt: now } };
    }

    const [total, flashSales] = await Promise.all([
      prisma.flashSale.count({ where }),
      prisma.flashSale.findMany({
        where,
        include: {
          products: {
            include: {
              product: { include: { stock: true } }
            }
          },
          createdBy: { select: { id: true, name: true, email: true } }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit)
      })
    ]);

    const salesWithStats = flashSales.map(sale => {
      const statistics = {
        totalProducts: sale.products?.length || 0,
        totalSold: sale.products?.reduce((sum, p) => sum + (p.soldQuantity || 0), 0) || 0,
        totalRevenue:
          sale.products?.reduce(
            (sum, p) => sum + (p.discountPrice || 0) * (p.soldQuantity || 0),
            0
          ) || 0,
        averageDiscount:
          sale.products?.reduce((sum, p) => sum + (p.discountPercentage || 0), 0) /
            (sale.products?.length || 1) || 0,
        productsOutOfStock:
          sale.products?.filter(p => p.soldQuantity >= p.maxQuantity).length || 0
      };

      const formattedProducts = sale.products.map(p => ({
        ...p,
        _id: p.id,
        product: p.product
          ? {
              ...p.product,
              _id: p.product.id,
              images: safeParseJson(p.product.images, [])
            }
          : null,
        currentStock: p.product ? calculateTotalStock(p.product) : 0,
        remainingInSale: p.maxQuantity - p.soldQuantity
      }));

      const endDate = new Date(sale.endDate);
      const timeRemaining = Math.max(0, Math.floor((endDate - now) / 1000));

      return {
        ...sale,
        _id: sale.id,
        banner: formatBanner(sale),
        products: formattedProducts,
        createdBy: sale.createdBy
          ? { _id: sale.createdBy.id, name: sale.createdBy.name, email: sale.createdBy.email }
          : null,
        statistics,
        isCurrentlyActive: sale.isActive && new Date(sale.startDate) <= now && endDate >= now,
        timeRemaining
      };
    });

    res.json({
      flashSales: salesWithStats,
      pagination: {
        page: Number(page),
        pages: Math.ceil(total / Number(limit)),
        total
      }
    });
  } catch (error) {
    console.error('Error fetching flash sales:', error);
    res.status(500).json({ message: 'Error fetching flash sales' });
  }
});

// CREATE new flash sale with stock validation
router.post('/', async (req, res) => {
  try {
    const { name, description, startDate, endDate, products, banner, priority, isActive } =
      req.body;

    if (new Date(endDate) <= new Date(startDate)) {
      return res.status(400).json({ message: 'End date must be after start date' });
    }

    const { validatedProducts, errors } = await validateFlashSaleProducts(products || []);

    if (errors.length > 0) {
      return res.status(400).json({ message: 'Stock validation failed', errors });
    }

    if (validatedProducts.length === 0) {
      return res.status(400).json({ message: 'No valid products for flash sale' });
    }

    const created = await prisma.flashSale.create({
      data: {
        name,
        description: description || null,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        bannerImage: banner?.image || null,
        bannerTitle: banner?.title || null,
        bannerSubtitle: banner?.subtitle || null,
        bannerGradient: banner?.gradient || 'from-red-600 to-orange-600',
        priority: Number(priority) || 0,
        isActive: isActive !== false,
        createdById: req.user.id,
        products: {
          create: validatedProducts
        }
      },
      include: {
        products: {
          include: { product: true }
        }
      }
    });

    res.status(201).json({
      message: 'Flash sale created successfully',
      flashSale: {
        ...created,
        _id: created.id,
        banner: formatBanner(created),
        products: created.products.map(p => ({
          ...p,
          _id: p.id,
          product: p.product ? formatProduct(p.product) : null
        }))
      }
    });
  } catch (error) {
    console.error('Error creating flash sale:', error);
    res.status(500).json({ message: error.message || 'Error creating flash sale' });
  }
});

// UPDATE flash sale with stock validation
router.put('/:id', async (req, res) => {
  try {
    const flashSale = await prisma.flashSale.findUnique({
      where: { id: req.params.id },
      include: { products: true }
    });

    if (!flashSale) {
      return res.status(404).json({ message: 'Flash sale not found' });
    }

    const updateData = {};
    if (req.body.name !== undefined) updateData.name = req.body.name;
    if (req.body.description !== undefined) updateData.description = req.body.description;
    if (req.body.startDate !== undefined) updateData.startDate = new Date(req.body.startDate);
    if (req.body.endDate !== undefined) updateData.endDate = new Date(req.body.endDate);
    if (req.body.isActive !== undefined) updateData.isActive = Boolean(req.body.isActive);
    if (req.body.priority !== undefined) updateData.priority = Number(req.body.priority);
    if (req.body.banner) {
      updateData.bannerImage = req.body.banner.image || null;
      updateData.bannerTitle = req.body.banner.title || null;
      updateData.bannerSubtitle = req.body.banner.subtitle || null;
      updateData.bannerGradient = req.body.banner.gradient || 'from-red-600 to-orange-600';
    }

    if (req.body.products) {
      const soldQuantities = {};
      flashSale.products.forEach(p => {
        soldQuantities[p.productId] = p.soldQuantity;
      });

      const productsToValidate = req.body.products.map(p => ({
        ...p,
        soldQuantity: soldQuantities[p.productId] || 0
      }));

      const { validatedProducts, errors } = await validateFlashSaleProducts(
        productsToValidate,
        req.params.id
      );

      if (errors.length > 0) {
        return res.status(400).json({ message: 'Stock validation failed', errors });
      }

      validatedProducts.forEach(p => {
        if (soldQuantities[p.productId]) {
          p.soldQuantity = soldQuantities[p.productId];
        }
      });

      await prisma.flashSaleProduct.deleteMany({ where: { flashSaleId: flashSale.id } });
      await prisma.flashSaleProduct.createMany({
        data: validatedProducts.map(vp => ({ ...vp, flashSaleId: flashSale.id }))
      });
    }

    const updated = await prisma.flashSale.update({
      where: { id: flashSale.id },
      data: updateData,
      include: {
        products: {
          include: { product: { include: { stock: true } } }
        }
      }
    });

    res.json({
      message: 'Flash sale updated successfully',
      flashSale: {
        ...updated,
        _id: updated.id,
        banner: formatBanner(updated),
        products: updated.products.map(p => ({
          ...p,
          _id: p.id,
          product: p.product ? formatProduct(p.product) : null
        }))
      }
    });
  } catch (error) {
    console.error('Error updating flash sale:', error);
    res.status(500).json({ message: error.message || 'Error updating flash sale' });
  }
});

// DELETE flash sale
router.delete('/:id', async (req, res) => {
  try {
    const flashSale = await prisma.flashSale.findUnique({
      where: { id: req.params.id },
      include: { products: true }
    });

    if (!flashSale) {
      return res.status(404).json({ message: 'Flash sale not found' });
    }

    const now = new Date();
    const isCurrentlyActive =
      flashSale.isActive &&
      new Date(flashSale.startDate) <= now &&
      new Date(flashSale.endDate) >= now;

    if (isCurrentlyActive) {
      const totalSold = flashSale.products.reduce((sum, p) => sum + (p.soldQuantity || 0), 0);
      if (totalSold > 0) {
        return res.status(400).json({
          message: 'Cannot delete active flash sale with sold items'
        });
      }
    }

    await prisma.flashSale.delete({ where: { id: flashSale.id } });
    res.json({ message: 'Flash sale deleted successfully' });
  } catch (error) {
    console.error('Error deleting flash sale:', error);
    res.status(500).json({ message: 'Error deleting flash sale' });
  }
});

// TOGGLE flash sale active
router.patch('/:id/toggle', async (req, res) => {
  try {
    const flashSale = await prisma.flashSale.findUnique({ where: { id: req.params.id } });
    if (!flashSale) {
      return res.status(404).json({ message: 'Flash sale not found' });
    }

    const updated = await prisma.flashSale.update({
      where: { id: flashSale.id },
      data: { isActive: !flashSale.isActive }
    });

    res.json({
      message: `Flash sale ${updated.isActive ? 'activated' : 'deactivated'}`,
      isActive: updated.isActive
    });
  } catch (error) {
    console.error('Error toggling flash sale:', error);
    res.status(500).json({ message: 'Error toggling flash sale' });
  }
});

// GET flash sale statistics
router.get('/:id/statistics', async (req, res) => {
  try {
    const flashSale = await prisma.flashSale.findUnique({
      where: { id: req.params.id },
      include: {
        products: {
          include: { product: { include: { stock: true } } }
        }
      }
    });

    if (!flashSale) {
      return res.status(404).json({ message: 'Flash sale not found' });
    }

    const stats = {
      totalProducts: flashSale.products.length,
      totalSold: flashSale.products.reduce((sum, p) => sum + (p.soldQuantity || 0), 0),
      totalRevenue: flashSale.products.reduce(
        (sum, p) => sum + (p.discountPrice || 0) * (p.soldQuantity || 0),
        0
      ),
      averageDiscount:
        flashSale.products.reduce((sum, p) => sum + (p.discountPercentage || 0), 0) /
        (flashSale.products.length || 1),
      productsOutOfStock: flashSale.products.filter(p => p.soldQuantity >= p.maxQuantity).length
    };

    const productStats = flashSale.products.map(p => ({
      product: p.product ? formatProduct(p.product) : null,
      soldQuantity: p.soldQuantity,
      maxQuantity: p.maxQuantity,
      currentStock: p.product ? calculateTotalStock(p.product) : 0,
      revenue: (p.discountPrice || 0) * (p.soldQuantity || 0),
      sellThroughRate: ((p.soldQuantity || 0) / (p.maxQuantity || 1)) * 100
    }));

    const now = new Date();
    const endDate = new Date(flashSale.endDate);
    const timeRemaining = Math.max(0, Math.floor((endDate - now) / 1000));

    res.json({
      overall: stats,
      products: productStats,
      isCurrentlyActive:
        flashSale.isActive && new Date(flashSale.startDate) <= now && endDate >= now,
      timeRemaining
    });
  } catch (error) {
    console.error('Error fetching statistics:', error);
    res.status(500).json({ message: 'Error fetching statistics' });
  }
});

module.exports = router;