// backend/routes/flashSales.js
const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const { formatProduct, safeParseJson } = require('../utils/prismaFormatters');

function formatBanner(sale) {
  return {
    image: sale.bannerImage || null,
    title: sale.bannerTitle || null,
    subtitle: sale.bannerSubtitle || null,
    gradient: sale.bannerGradient || 'from-red-600 to-orange-600'
  };
}

// Get all active flash sales with product price info
router.get('/active', async (req, res) => {
  try {
    const now = new Date();
    const flashSales = await prisma.flashSale.findMany({
      where: {
        isActive: true,
        startDate: { lte: now },
        endDate: { gte: now }
      },
      include: {
        products: {
          where: { isActive: true },
          include: { product: true }
        }
      },
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }]
    });

    const formattedSales = flashSales.map(sale => {
      const timeRemaining = Math.max(0, Math.floor((new Date(sale.endDate) - now) / 1000));
      return {
        _id: sale.id,
        name: sale.name,
        description: sale.description,
        endDate: sale.endDate,
        timeRemaining,
        banner: formatBanner(sale),
        products: sale.products
          .filter(p => p.product)
          .map(p => ({
            _id: p.product.id,
            name: p.product.name,
            images: safeParseJson(p.product.images, []),
            category: p.product.category,
            brand: p.product.brand,
            rating: p.product.rating,
            originalPrice: p.originalPrice,
            discountPrice: p.discountPrice,
            discountPercentage: p.discountPercentage,
            maxQuantity: p.maxQuantity,
            soldQuantity: p.soldQuantity,
            available: p.maxQuantity - p.soldQuantity,
            progressPercentage: p.maxQuantity > 0 ? (p.soldQuantity / p.maxQuantity) * 100 : 0,
            flashSale: {
              saleId: sale.id,
              saleName: sale.name,
              originalPrice: p.originalPrice,
              discountPrice: p.discountPrice,
              discountPercentage: p.discountPercentage,
              endDate: sale.endDate,
              available: p.maxQuantity - p.soldQuantity,
              soldQuantity: p.soldQuantity,
              maxQuantity: p.maxQuantity,
              timeRemaining
            }
          }))
      };
    });

    res.json(formattedSales);
  } catch (error) {
    console.error('Error fetching active flash sales:', error);
    res.status(500).json({ message: 'Error fetching flash sales' });
  }
});

// Get upcoming flash sales
router.get('/upcoming', async (req, res) => {
  try {
    const now = new Date();
    const upcomingSales = await prisma.flashSale.findMany({
      where: {
        isActive: true,
        startDate: { gt: now }
      },
      include: {
        products: {
          include: { product: true }
        }
      },
      orderBy: { startDate: 'asc' }
    });

    const formatted = upcomingSales.map(sale => ({
      ...sale,
      _id: sale.id,
      banner: formatBanner(sale),
      products: sale.products.map(p => ({
        ...p,
        _id: p.id,
        product: p.product
          ? {
              ...p.product,
              _id: p.product.id,
              images: safeParseJson(p.product.images, [])
            }
          : null
      }))
    }));

    res.json(formatted);
  } catch (error) {
    console.error('Error fetching upcoming sales:', error);
    res.status(500).json({ message: 'Error fetching upcoming sales' });
  }
});

// Check if product is in any active flash sale
router.get('/product/:productId', async (req, res) => {
  try {
    const now = new Date();
    const activeSales = await prisma.flashSale.findMany({
      where: {
        isActive: true,
        startDate: { lte: now },
        endDate: { gte: now }
      },
      include: {
        products: {
          where: {
            productId: req.params.productId,
            isActive: true
          }
        }
      },
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }]
    });

    for (const sale of activeSales) {
      const product = sale.products[0];
      if (product) {
        const timeRemaining = Math.max(0, Math.floor((new Date(sale.endDate) - now) / 1000));
        return res.json({
          inFlashSale: true,
          sale: {
            _id: sale.id,
            name: sale.name,
            endDate: sale.endDate,
            originalPrice: product.originalPrice,
            discountPrice: product.discountPrice,
            discountPercentage: product.discountPercentage,
            available: product.maxQuantity - product.soldQuantity,
            soldQuantity: product.soldQuantity,
            maxQuantity: product.maxQuantity,
            timeRemaining
          }
        });
      }
    }

    res.json({ inFlashSale: false });
  } catch (error) {
    console.error('Error checking product flash sale:', error);
    res.status(500).json({ message: 'Error checking flash sale' });
  }
});

// Get products with flash sale info for recommendations
router.get('/products/recommended', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const now = new Date();

    const activeSales = await prisma.flashSale.findMany({
      where: {
        isActive: true,
        startDate: { lte: now },
        endDate: { gte: now }
      },
      include: {
        products: {
          where: { isActive: true },
          include: {
            product: { include: { stock: true, secondaryImages: true } }
          }
        }
      },
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }]
    });

    const flashSaleProducts = [];
    const seen = new Set();

    activeSales.forEach(sale => {
      const timeRemaining = Math.max(0, Math.floor((new Date(sale.endDate) - now) / 1000));
      sale.products.forEach(p => {
        if (p.product && p.soldQuantity < p.maxQuantity && !seen.has(p.productId)) {
          seen.add(p.productId);
          const baseProduct = formatProduct(p.product);
          flashSaleProducts.push({
            ...baseProduct,
            flashSale: {
              saleId: sale.id,
              saleName: sale.name,
              originalPrice: p.originalPrice,
              discountPrice: p.discountPrice,
              discountPercentage: p.discountPercentage,
              endDate: sale.endDate,
              available: p.maxQuantity - p.soldQuantity,
              soldQuantity: p.soldQuantity,
              maxQuantity: p.maxQuantity,
              timeRemaining
            },
            isFlashSale: true,
            effectivePrice: p.discountPrice
          });
        }
      });
    });

    flashSaleProducts.sort(
      (a, b) => b.flashSale.discountPercentage - a.flashSale.discountPercentage
    );

    res.json(flashSaleProducts.slice(0, limit));
  } catch (error) {
    console.error('Error fetching flash sale products:', error);
    res.status(500).json({ message: 'Error fetching products' });
  }
});

// Get flash sale by ID
router.get('/:id', async (req, res) => {
  try {
    const flashSale = await prisma.flashSale.findUnique({
      where: { id: req.params.id },
      include: {
        products: {
          include: {
            product: { include: { stock: true, secondaryImages: true } }
          }
        }
      }
    });

    if (!flashSale) {
      return res.status(404).json({ message: 'Flash sale not found' });
    }

    const now = new Date();
    const formattedSale = {
      ...flashSale,
      _id: flashSale.id,
      banner: formatBanner(flashSale),
      timeRemaining: Math.max(0, Math.floor((new Date(flashSale.endDate) - now) / 1000)),
      products: flashSale.products.map(p => ({
        ...p,
        _id: p.id,
        product: p.product ? formatProduct(p.product) : null,
        flashSale: {
          saleId: flashSale.id,
          saleName: flashSale.name,
          originalPrice: p.originalPrice,
          discountPrice: p.discountPrice,
          discountPercentage: p.discountPercentage,
          endDate: flashSale.endDate,
          available: p.maxQuantity - p.soldQuantity
        }
      }))
    };

    res.json(formattedSale);
  } catch (error) {
    console.error('Error fetching flash sale:', error);
    res.status(500).json({ message: 'Error fetching flash sale' });
  }
});

module.exports = router;