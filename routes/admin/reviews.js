// backend/routes/admin/reviews.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');
const { safeParseJson } = require('../../utils/prismaFormatters');

router.use(protect, adminAuth);

// Get all reviews with pagination
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const productId = req.query.productId || '';

    const where = productId ? { productId } : {};

    const [total, rawReviews] = await Promise.all([
      prisma.review.count({ where }),
      prisma.review.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true } },
          product: { select: { id: true, name: true, images: true } }
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit
      })
    ]);

    const reviews = rawReviews.map(r => ({
      ...r,
      _id: r.id,
      images: safeParseJson(r.images, []),
      user: r.user ? { _id: r.user.id, name: r.user.name, email: r.user.email } : null,
      product: r.product
        ? {
            _id: r.product.id,
            name: r.product.name,
            images: safeParseJson(r.product.images, [])
          }
        : null
    }));

    res.json({
      reviews,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Delete review
router.delete('/:id', async (req, res) => {
  try {
    const review = await prisma.review.findUnique({ where: { id: req.params.id } });
    if (!review) {
      return res.status(404).json({ message: 'Review not found' });
    }

    const productId = review.productId;
    await prisma.review.delete({ where: { id: review.id } });

    // Update product rating
    const agg = await prisma.review.aggregate({
      where: { productId },
      _avg: { rating: true },
      _count: { id: true }
    });

    await prisma.product.update({
      where: { id: productId },
      data: {
        rating: agg._avg.rating || 0,
        totalReviews: agg._count.id
      }
    });

    res.json({ message: 'Review deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;