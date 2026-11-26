// backend/routes/reviews.js
const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');
const { safeParseJson } = require('../utils/prismaFormatters');
const reviewSummaryService = require('../services/reviewSummaryService');

function formatReview(review) {
  if (!review) return null;
  return {
    ...review,
    _id: review.id,
    images: safeParseJson(review.images, []),
    user: review.user
      ? {
          _id: review.user.id,
          name: review.user.name
        }
      : review.userId,
    product:
      review.product && typeof review.product === 'object'
        ? {
            ...review.product,
            _id: review.product.id,
            images: safeParseJson(review.product.images, [])
          }
        : review.productId,
    order:
      review.order && typeof review.order === 'object'
        ? {
            ...review.order,
            _id: review.order.id
          }
        : review.orderId
  };
}

async function recalculateProductRating(productId) {
  const agg = await prisma.review.aggregate({
  where: { productId: String(productId) },
  _avg: { rating: true },
  _count: { rating: true }
});

await prisma.product.update({
  where: { id: String(productId) },
  data: {
    rating: Number((agg._avg.rating || 0).toFixed(1)),
    numReviews: agg._count.rating || 0
  }
});
}

// Create review
router.post('/create', protect, async (req, res) => {
  try {
    const { productId, orderId, rating, comment } = req.body;

    const order = await prisma.order.findFirst({
      where: {
        id: String(orderId),
        userId: req.user.id,
        orderStatus: 'delivered',
        items: {
          some: { productId: String(productId) }
        }
      }
    });

    if (!order) {
      return res.status(400).json({ message: 'You can only review products you have purchased' });
    }

    const existingReview = await prisma.review.findFirst({
      where: {
        userId: req.user.id,
        productId: String(productId),
        orderId: String(orderId)
      }
    });

    if (existingReview) {
      return res.status(400).json({ message: 'Product already reviewed' });
    }

    const review = await prisma.review.create({
      data: {
        userId: req.user.id,
        productId: String(productId),
        orderId: String(orderId),
        rating: Number(rating),
        comment: comment || null
      }
    });

    await recalculateProductRating(String(productId));

    res.status(201).json(formatReview(review));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get product reviews
router.get('/product/:productId', async (req, res) => {
  try {
    const reviews = await prisma.review.findMany({
      where: { productId: req.params.productId },
      include: {
        user: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(reviews.map(formatReview));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get review summary for a product
router.get('/product/:productId/summary', async (req, res) => {
  try {
    const { productId } = req.params;

    const rawReviews = await prisma.review.findMany({
      where: { productId },
      include: {
        user: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const reviews = rawReviews.map(formatReview);

    if (reviews.length === 0) {
      return res.json({
        summary: 'Chưa có đánh giá nào cho sản phẩm này.',
        highlights: { pros: [], cons: [] },
        sentiment: { type: 'neutral', label: 'Chưa có dữ liệu' },
        keywords: [],
        totalReviews: 0,
        averageRating: 0,
        ratingDistribution: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 }
      });
    }

    const ratingDistribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    reviews.forEach(review => {
      if (ratingDistribution[review.rating] !== undefined) {
        ratingDistribution[review.rating]++;
      }
    });

    const summary = await reviewSummaryService.summarizeReviews(reviews);
    summary.ratingDistribution = ratingDistribution;
    summary.timeTrends = reviewSummaryService.analyzeTimeTrends(reviews);
    summary.aspectAnalysis = reviewSummaryService.analyzeAspects(reviews);

    res.json(summary);
  } catch (error) {
    console.error('Error getting review summary:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get detailed analytics for a product's reviews
router.get('/product/:productId/analytics', async (req, res) => {
  try {
    const { productId } = req.params;

    const rawReviews = await prisma.review.findMany({
      where: { productId },
      include: {
        user: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const reviews = rawReviews.map(formatReview);

    if (reviews.length === 0) {
      return res.json({
        message: 'No reviews found for this product',
        analytics: null
      });
    }

    const analytics = {
      overview: {
        totalReviews: reviews.length,
        averageRating: parseFloat(
          (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)
        ),
        totalWithComments: reviews.filter(r => r.comment).length,
        totalWithImages: reviews.filter(r => r.images && r.images.length > 0).length
      },
      monthlyDistribution: {},
      topReviewers: {},
      averageCommentLength: 0,
      mostUsedWords: [],
      popularReviewTimes: {
        morning: 0,
        afternoon: 0,
        evening: 0,
        night: 0
      }
    };

    let totalCommentLength = 0;
    const wordFrequency = {};

    reviews.forEach(review => {
      const month = new Date(review.createdAt).toISOString().substring(0, 7);
      if (!analytics.monthlyDistribution[month]) {
        analytics.monthlyDistribution[month] = {
          count: 0,
          ratings: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
          averageRating: 0
        };
      }
      analytics.monthlyDistribution[month].count++;
      if (analytics.monthlyDistribution[month].ratings[review.rating] !== undefined) {
        analytics.monthlyDistribution[month].ratings[review.rating]++;
      }

      const userName = review.user?.name || 'Anonymous';
      analytics.topReviewers[userName] = (analytics.topReviewers[userName] || 0) + 1;

      if (review.comment) {
        totalCommentLength += review.comment.length;
        const words = review.comment
          .toLowerCase()
          .replace(/[.,!?;:]/g, '')
          .split(/\s+/)
          .filter(word => word.length > 3);

        words.forEach(word => {
          wordFrequency[word] = (wordFrequency[word] || 0) + 1;
        });
      }

      const hour = new Date(review.createdAt).getHours();
      if (hour >= 6 && hour < 12) analytics.popularReviewTimes.morning++;
      else if (hour >= 12 && hour < 18) analytics.popularReviewTimes.afternoon++;
      else if (hour >= 18 && hour < 24) analytics.popularReviewTimes.evening++;
      else analytics.popularReviewTimes.night++;
    });

    const commentsCount = reviews.filter(r => r.comment).length;
    analytics.averageCommentLength =
      commentsCount > 0 ? Math.round(totalCommentLength / commentsCount) : 0;

    Object.keys(analytics.monthlyDistribution).forEach(month => {
      const monthData = analytics.monthlyDistribution[month];
      const totalRating = Object.entries(monthData.ratings).reduce(
        (sum, [rating, count]) => sum + parseInt(rating) * count,
        0
      );
      monthData.averageRating = parseFloat((totalRating / monthData.count).toFixed(1));
    });

    const stopWords = ['và', 'là', 'của', 'có', 'được', 'cho', 'với', 'này', 'khi', 'để'];
    analytics.mostUsedWords = Object.entries(wordFrequency)
      .filter(([word]) => !stopWords.includes(word))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([word, count]) => ({ word, count }));

    analytics.topReviewers = Object.entries(analytics.topReviewers)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => ({ name, reviewCount: count }));

    res.json(analytics);
  } catch (error) {
    console.error('Error getting review analytics:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get user's reviews
router.get('/user', protect, async (req, res) => {
  try {
    const reviews = await prisma.review.findMany({
      where: { userId: req.user.id },
      include: {
        product: { select: { id: true, name: true, images: true, price: true } },
        order: { select: { id: true, createdAt: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(reviews.map(formatReview));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update review
router.put('/:reviewId', protect, async (req, res) => {
  try {
    const review = await prisma.review.findFirst({
      where: {
        id: req.params.reviewId,
        userId: req.user.id
      }
    });

    if (!review) {
      return res.status(404).json({ message: 'Review not found' });
    }

    const { rating, comment } = req.body;

    const updated = await prisma.review.update({
      where: { id: review.id },
      data: {
        rating: rating !== undefined ? Number(rating) : review.rating,
        comment: comment !== undefined ? comment : review.comment
      }
    });

    await recalculateProductRating(review.productId);

    res.json(formatReview(updated));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Delete review
router.delete('/:reviewId', protect, async (req, res) => {
  try {
    const review = await prisma.review.findFirst({
      where: {
        id: req.params.reviewId,
        userId: req.user.id
      }
    });

    if (!review) {
      return res.status(404).json({ message: 'Review not found' });
    }

    const productId = review.productId;
    await prisma.review.delete({ where: { id: review.id } });

    await recalculateProductRating(productId);

    res.json({ message: 'Review deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;