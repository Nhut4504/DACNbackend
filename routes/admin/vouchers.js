// backend/routes/admin/vouchers.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protect } = require('../../middleware/auth');
const { adminAuth } = require('../../middleware/adminAuth');
const { safeParseJson } = require('../../utils/prismaFormatters');

router.use(protect, adminAuth);

function generateVoucherCode(length = 8) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function calculateVoucherDiscount(voucher, orderAmount) {
  if (!orderAmount || orderAmount < (voucher.minOrderAmount || 0)) return 0;
  if (voucher.discountType === 'percentage') {
    const rawDiscount = Math.floor((orderAmount * voucher.discountValue) / 100);
    return voucher.maxDiscountAmount ? Math.min(rawDiscount, voucher.maxDiscountAmount) : rawDiscount;
  }
  return Math.min(voucher.discountValue, orderAmount);
}

function formatVoucher(voucher, now = new Date()) {
  let status = 'active';
  if (!voucher.isActive) status = 'inactive';
  else if (voucher.usedCount >= voucher.quantity) status = 'used_up';
  else if (now < new Date(voucher.startDate)) status = 'not_started';
  else if (now > new Date(voucher.endDate)) status = 'expired';

  return {
    ...voucher,
    _id: voucher.id,
    applicableCategories: safeParseJson(voucher.applicableCategories, []),
    applicableBrands: safeParseJson(voucher.applicableBrands, []),
    excludedProducts: safeParseJson(voucher.excludedProducts, []),
    createdBy: voucher.createdBy
      ? { _id: voucher.createdBy.id, name: voucher.createdBy.name, email: voucher.createdBy.email }
      : voucher.createdById,
    status,
    remainingQuantity: voucher.quantity - voucher.usedCount
  };
}

// Get all vouchers with pagination
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search || '';
    const status = req.query.status || '';
    const now = new Date();

    const where = {};
    if (search) {
      where.OR = [
        { code: { contains: search } },
        { description: { contains: search } }
      ];
    }

    if (status === 'active') {
      where.isActive = true;
      where.startDate = { lte: now };
      where.endDate = { gte: now };
    } else if (status === 'expired') {
      where.endDate = { lt: now };
    }

    let allMatching = await prisma.voucher.findMany({
      where,
      include: {
        createdBy: { select: { id: true, name: true, email: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    if (status === 'active') {
      allMatching = allMatching.filter(v => v.quantity > v.usedCount);
    } else if (status === 'used') {
      allMatching = allMatching.filter(v => v.usedCount >= v.quantity);
    }

    const total = allMatching.length;
    const paged = allMatching.slice((page - 1) * limit, page * limit);
    const vouchersWithStatus = paged.map(v => formatVoucher(v, now));

    res.json({
      vouchers: vouchersWithStatus,
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching vouchers:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get voucher statistics
router.get('/:id/stats', async (req, res) => {
  try {
    const voucher = await prisma.voucher.findUnique({
      where: { id: req.params.id },
      include: {
        usedBy: {
          include: {
            user: { select: { id: true, name: true, email: true } },
            order: { select: { id: true, totalAmount: true, createdAt: true } }
          },
          orderBy: { usedAt: 'asc' }
        }
      }
    });

    if (!voucher) {
      return res.status(404).json({ message: 'Voucher not found' });
    }

    const totalDiscountGiven = voucher.usedBy.reduce((sum, usage) => {
      if (usage.order) {
        return sum + calculateVoucherDiscount(voucher, usage.order.totalAmount);
      }
      return sum;
    }, 0);

    const usageByDate = {};
    voucher.usedBy.forEach(usage => {
      const date = new Date(usage.usedAt).toLocaleDateString('vi-VN');
      usageByDate[date] = (usageByDate[date] || 0) + 1;
    });

    const formattedUsage = voucher.usedBy.map(u => ({
      ...u,
      _id: u.id,
      user: u.user ? { _id: u.user.id, name: u.user.name, email: u.user.email } : null,
      orderId: u.order
        ? { _id: u.order.id, totalAmount: u.order.totalAmount, createdAt: u.order.createdAt }
        : u.orderId
    }));

    res.json({
      totalUsed: voucher.usedCount,
      totalQuantity: voucher.quantity,
      remainingQuantity: voucher.quantity - voucher.usedCount,
      usageRate:
        voucher.quantity > 0
          ? ((voucher.usedCount / voucher.quantity) * 100).toFixed(2) + '%'
          : '0%',
      totalDiscountGiven,
      averageDiscountPerUse:
        voucher.usedCount > 0 ? Math.floor(totalDiscountGiven / voucher.usedCount) : 0,
      usageByDate,
      recentUsage: formattedUsage.slice(-10).reverse()
    });
  } catch (error) {
    console.error('Error fetching voucher stats:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get voucher details
router.get('/:id', async (req, res) => {
  try {
    const voucher = await prisma.voucher.findUnique({
      where: { id: req.params.id },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        usedBy: {
          include: { user: { select: { id: true, name: true, email: true } } }
        }
      }
    });

    if (!voucher) {
      return res.status(404).json({ message: 'Voucher not found' });
    }

    const formatted = formatVoucher(voucher);
    if (formatted.excludedProducts.length > 0) {
      const prods = await prisma.product.findMany({
        where: { id: { in: formatted.excludedProducts.map(String) } },
        select: { id: true, name: true }
      });
      formatted.excludedProducts = prods.map(p => ({ _id: p.id, name: p.name }));
    }

    formatted.usedBy = (voucher.usedBy || []).map(u => ({
      ...u,
      _id: u.id,
      user: u.user ? { _id: u.user.id, name: u.user.name, email: u.user.email } : null
    }));

    res.json(formatted);
  } catch (error) {
    console.error('Error fetching voucher details:', error);
    res.status(500).json({ message: error.message });
  }
});

// Create new voucher
router.post('/', async (req, res) => {
  try {
    const {
      code,
      description,
      discountType,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      quantity,
      startDate,
      endDate,
      applicableCategories,
      applicableBrands,
      excludedProducts,
      maxUsagePerUser,
      generateCode
    } = req.body;

    let voucherCode = code;
    if (generateCode) {
      let isUnique = false;
      while (!isUnique) {
        voucherCode = generateVoucherCode(8);
        const existing = await prisma.voucher.findUnique({ where: { code: voucherCode } });
        if (!existing) isUnique = true;
      }
    }

    if (discountType === 'percentage' && (discountValue <= 0 || discountValue > 100)) {
      return res.status(400).json({
        message: 'Giá trị giảm giá phần trăm phải từ 1-100'
      });
    }

    if (discountType === 'fixed' && discountValue <= 0) {
      return res.status(400).json({
        message: 'Giá trị giảm giá cố định phải lớn hơn 0'
      });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (start >= end) {
      return res.status(400).json({
        message: 'Ngày kết thúc phải sau ngày bắt đầu'
      });
    }

    const voucher = await prisma.voucher.create({
      data: {
        code: voucherCode.toUpperCase(),
        description,
        discountType,
        discountValue: Number(discountValue),
        minOrderAmount: Number(minOrderAmount) || 0,
        maxDiscountAmount:
          discountType === 'percentage' && maxDiscountAmount ? Number(maxDiscountAmount) : null,
        quantity: Number(quantity),
        startDate: start,
        endDate: end,
        applicableCategories: JSON.stringify(applicableCategories || []),
        applicableBrands: JSON.stringify(applicableBrands || []),
        excludedProducts: JSON.stringify(excludedProducts || []),
        maxUsagePerUser: Number(maxUsagePerUser) || 1,
        createdById: req.user.id
      }
    });

    res.status(201).json({
      message: 'Voucher created successfully',
      voucher: formatVoucher(voucher)
    });
  } catch (error) {
    console.error('Error creating voucher:', error);
    if (error.code === 'P2002') {
      return res.status(400).json({ message: 'Mã voucher đã tồn tại' });
    }
    res.status(500).json({ message: error.message });
  }
});

// Update voucher
router.put('/:id', async (req, res) => {
  try {
    const voucher = await prisma.voucher.findUnique({ where: { id: req.params.id } });
    if (!voucher) {
      return res.status(404).json({ message: 'Voucher not found' });
    }

    if (req.body.code && voucher.usedCount > 0 && req.body.code.toUpperCase() !== voucher.code) {
      return res.status(400).json({
        message: 'Không thể thay đổi mã voucher đã được sử dụng'
      });
    }

    if (req.body.startDate || req.body.endDate) {
      const start = new Date(req.body.startDate || voucher.startDate);
      const end = new Date(req.body.endDate || voucher.endDate);
      if (start >= end) {
        return res.status(400).json({
          message: 'Ngày kết thúc phải sau ngày bắt đầu'
        });
      }
    }

    const data = {};
    if (req.body.description !== undefined) data.description = req.body.description;
    if (req.body.discountType !== undefined) data.discountType = req.body.discountType;
    if (req.body.discountValue !== undefined) data.discountValue = Number(req.body.discountValue);
    if (req.body.minOrderAmount !== undefined) data.minOrderAmount = Number(req.body.minOrderAmount);
    if (req.body.maxDiscountAmount !== undefined) {
      data.maxDiscountAmount = req.body.maxDiscountAmount ? Number(req.body.maxDiscountAmount) : null;
    }
    if (req.body.quantity !== undefined) data.quantity = Number(req.body.quantity);
    if (req.body.startDate !== undefined) data.startDate = new Date(req.body.startDate);
    if (req.body.endDate !== undefined) data.endDate = new Date(req.body.endDate);
    if (req.body.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (req.body.applicableCategories !== undefined) {
      data.applicableCategories = JSON.stringify(req.body.applicableCategories);
    }
    if (req.body.applicableBrands !== undefined) {
      data.applicableBrands = JSON.stringify(req.body.applicableBrands);
    }
    if (req.body.excludedProducts !== undefined) {
      data.excludedProducts = JSON.stringify(req.body.excludedProducts);
    }
    if (req.body.maxUsagePerUser !== undefined) {
      data.maxUsagePerUser = Number(req.body.maxUsagePerUser);
    }
    if (req.body.code && voucher.usedCount === 0) {
      data.code = req.body.code.toUpperCase();
    }

    const updated = await prisma.voucher.update({
      where: { id: voucher.id },
      data
    });

    res.json({
      message: 'Voucher updated successfully',
      voucher: formatVoucher(updated)
    });
  } catch (error) {
    console.error('Error updating voucher:', error);
    if (error.code === 'P2002') {
      return res.status(400).json({ message: 'Mã voucher đã tồn tại' });
    }
    res.status(500).json({ message: error.message });
  }
});

// Delete voucher (only if not used)
router.delete('/:id', async (req, res) => {
  try {
    const voucher = await prisma.voucher.findUnique({ where: { id: req.params.id } });
    if (!voucher) {
      return res.status(404).json({ message: 'Voucher not found' });
    }

    if (voucher.usedCount > 0) {
      return res.status(400).json({
        message: 'Không thể xóa voucher đã được sử dụng. Hãy vô hiệu hóa thay vì xóa.'
      });
    }

    await prisma.voucher.delete({ where: { id: voucher.id } });
    res.json({ message: 'Voucher deleted successfully' });
  } catch (error) {
    console.error('Error deleting voucher:', error);
    res.status(500).json({ message: error.message });
  }
});

// Toggle voucher active status
router.patch('/:id/toggle-status', async (req, res) => {
  try {
    const voucher = await prisma.voucher.findUnique({ where: { id: req.params.id } });
    if (!voucher) {
      return res.status(404).json({ message: 'Voucher not found' });
    }

    const updated = await prisma.voucher.update({
      where: { id: voucher.id },
      data: { isActive: !voucher.isActive }
    });

    res.json({
      message: `Voucher ${updated.isActive ? 'activated' : 'deactivated'} successfully`,
      isActive: updated.isActive
    });
  } catch (error) {
    console.error('Error toggling voucher status:', error);
    res.status(500).json({ message: error.message });
  }
});

// Generate multiple voucher codes
router.post('/generate-bulk', async (req, res) => {
  try {
    const { prefix, quantity, voucherData } = req.body;
    const vouchers = [];
    const errors = [];

    for (let i = 0; i < quantity; i++) {
      let code = (prefix || '') + generateVoucherCode(Math.max(4, 8 - (prefix?.length || 0)));

      let attempts = 0;
      while (attempts < 10) {
        const existing = await prisma.voucher.findUnique({ where: { code } });
        if (!existing) break;
        code = (prefix || '') + generateVoucherCode(Math.max(4, 8 - (prefix?.length || 0)));
        attempts++;
      }

      if (attempts === 10) {
        errors.push(`Failed to generate unique code for voucher ${i + 1}`);
        continue;
      }

      try {
        const voucher = await prisma.voucher.create({
          data: {
            code: code.toUpperCase(),
            description: voucherData.description || '',
            discountType: voucherData.discountType,
            discountValue: Number(voucherData.discountValue),
            minOrderAmount: Number(voucherData.minOrderAmount) || 0,
            maxDiscountAmount: voucherData.maxDiscountAmount
              ? Number(voucherData.maxDiscountAmount)
              : null,
            quantity: Number(voucherData.quantity) || 1,
            startDate: new Date(voucherData.startDate),
            endDate: new Date(voucherData.endDate),
            applicableCategories: JSON.stringify(voucherData.applicableCategories || []),
            applicableBrands: JSON.stringify(voucherData.applicableBrands || []),
            excludedProducts: JSON.stringify(voucherData.excludedProducts || []),
            maxUsagePerUser: Number(voucherData.maxUsagePerUser) || 1,
            createdById: req.user.id
          }
        });
        vouchers.push(formatVoucher(voucher));
      } catch (error) {
        errors.push(`Error creating voucher ${code}: ${error.message}`);
      }
    }

    res.json({
      message: `Created ${vouchers.length} vouchers successfully`,
      vouchers,
      errors
    });
  } catch (error) {
    console.error('Error generating bulk vouchers:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;