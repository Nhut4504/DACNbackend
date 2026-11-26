// backend/routes/admin/orders.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protectAdmin } = require('../../middleware/adminAuth');
const { formatProduct, formatUser, safeParseJson } = require('../../utils/prismaFormatters');

router.use(protectAdmin);

function formatOrder(order) {
  if (!order) return null;

  const shippingAddress = {
    street: order.shippingStreet || '',
    city: order.shippingCity || '',
    state: order.shippingState || '',
    zipCode: order.shippingZipCode || '',
    country: order.shippingCountry || 'Vietnam',
    recipientName: order.recipientName || '',
    recipientPhone: order.recipientPhone || '',
    lat: order.shippingLat ?? null,
    lng: order.shippingLng ?? null
  };

  const paymentDetails =
    order.paymentTransactionId || order.paymentPaidAt || order.paymentMethodDetail
      ? {
          transactionId: order.paymentTransactionId || '',
          paidAt: order.paymentPaidAt || null,
          method: order.paymentMethodDetail || order.paymentMethod || '',
          amount: order.paymentAmount ?? order.totalAmount
        }
      : {};

  const bankTransferInfo =
    order.bankId || order.bankQrUrl || order.bankExpiredAt
      ? {
          bankId: order.bankId || '',
          accountNo: order.bankAccountNo || '',
          accountName: order.bankAccountName || '',
          amount: order.bankAmount ?? order.totalAmount,
          content: order.bankContent || '',
          qrUrl: order.bankQrUrl || '',
          expiredAt: order.bankExpiredAt || null,
          reminderSent: Boolean(order.bankReminderSent)
        }
      : null;

  const shipperInfo =
    order.shipperName || order.shipperPhone
      ? {
          name: order.shipperName || '',
          phone: order.shipperPhone || ''
        }
      : null;

  const formattedUser = order.user ? formatUser(order.user) : null;

  return {
    ...order,
    _id: order.id,
    shippingAddress,
    paymentDetails,
    bankTransferInfo,
    shipperInfo,
    user: formattedUser,
    items: (order.items || []).map(item => ({
      ...item,
      _id: item.id,
      product:
        item.product && typeof item.product === 'object'
          ? formatProduct(item.product)
          : item.productId
    }))
  };
}

// Get all orders with advanced filtering and pagination
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const status = req.query.status || '';
    const search = req.query.search || '';
    const dateFrom = req.query.dateFrom;
    const dateTo = req.query.dateTo;
    const paymentStatus = req.query.paymentStatus;
    const sortBy = req.query.sortBy || 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 'asc' : 'desc';

    const where = {};

    if (status) where.orderStatus = status;
    if (paymentStatus) where.paymentStatus = paymentStatus;

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    if (search) {
      where.OR = [
        { id: { contains: search } },
        { recipientName: { contains: search } },
        { recipientPhone: { contains: search } },
        { user: { name: { contains: search } } },
        { user: { email: { contains: search } } },
        { user: { phone: { contains: search } } }
      ];
    }

    const allowedSortFields = ['createdAt', 'updatedAt', 'totalAmount', 'orderStatus', 'paymentStatus'];
    const orderByField = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';

    const [total, rawOrders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        include: {
          user: true,
          items: {
            include: {
              product: { include: { stock: true, secondaryImages: true } }
            }
          }
        },
        orderBy: { [orderByField]: sortOrder },
        skip: (page - 1) * limit,
        take: limit
      })
    ]);

    const ordersWithStats = rawOrders.map(raw => {
      const order = formatOrder(raw);
      return {
        ...order,
        itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
        profit: calculateProfit(order),
        customerLTV: order.user?.analytics?.totalSpent || order.user?.totalSpent || 0
      };
    });

    res.json({
      orders: ordersWithStats,
      total,
      page,
      pages: Math.ceil(total / limit),
      hasMore: page < Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ message: error.message });
  }
});

// Batch update order statuses
router.patch('/batch-update', async (req, res) => {
  try {
    const { orderIds, status, notifyCustomers = false } = req.body;

    if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ message: 'Invalid order IDs' });
    }

    const validStatuses = ['pending', 'processing', 'shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const updateResults = [];
    const errors = [];

    for (const orderId of orderIds) {
      try {
        const order = await prisma.order.findUnique({
          where: { id: String(orderId) },
          include: { items: true }
        });

        if (!order) {
          errors.push({ orderId, error: 'Order not found' });
          continue;
        }

        const previousStatus = order.orderStatus;
        const updateData = { orderStatus: status };

        if (status === 'delivered') {
          updateData.deliveredAt = new Date();
          updateData.paymentStatus = 'paid';
        } else if (status === 'cancelled') {
          updateData.cancelledAt = new Date();
          if (previousStatus !== 'cancelled') {
            await restoreStock(order);
          }
        }

        await prisma.order.update({
          where: { id: order.id },
          data: updateData
        });

        if (previousStatus !== 'delivered' && status === 'delivered') {
          await updateUserAnalytics(order.userId);
        }

        updateResults.push({
          orderId,
          success: true,
          previousStatus,
          newStatus: status
        });

        if (notifyCustomers && req.io) {
          req.io.to(`user-${order.userId}`).emit('orderStatusUpdate', {
            orderId: order.id,
            status,
            message: getStatusMessage(status)
          });
        }
      } catch (error) {
        errors.push({ orderId, error: error.message });
      }
    }

    res.json({
      success: updateResults,
      errors,
      message: `Updated ${updateResults.length} orders, ${errors.length} errors`
    });
  } catch (error) {
    console.error('Error batch updating orders:', error);
    res.status(500).json({ message: error.message });
  }
});

// Update single order status
router.patch('/:id/status', async (req, res) => {
  try {
    const { status, note } = req.body;
    const validStatuses = ['pending', 'processing', 'shipped', 'delivered', 'cancelled'];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const previousStatus = order.orderStatus;

    if (!isValidStatusTransition(previousStatus, status)) {
      return res.status(400).json({
        message: `Cannot change status from ${previousStatus} to ${status}`
      });
    }

    const updateData = {
      orderStatus: status,
      ...(note ? { notes: note } : {})
    };

    if (status === 'delivered') {
      updateData.deliveredAt = new Date();
      updateData.paymentStatus = 'paid';
    } else if (status === 'cancelled') {
      updateData.cancelledAt = new Date();
      updateData.cancelReason = note || 'Cancelled by admin';
      await restoreStock(order);
    }

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: updateData,
      include: {
        user: true,
        items: { include: { product: true } }
      }
    });

    if (previousStatus !== 'delivered' && status === 'delivered') {
      await updateUserAnalytics(order.userId);
    }

    const formatted = formatOrder(updatedOrder);

    if (req.io) {
      req.io.to(`user-${order.userId}`).emit('orderStatusUpdate', {
        orderId: order.id,
        status,
        message: getStatusMessage(status)
      });
    }

    res.json(formatted);
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ message: error.message });
  }
});

// Confirm payment for an order
router.patch('/:id/payment', async (req, res) => {
  try {
    const { transactionId, paidAt, paymentDate, method, paymentMethod, amount, notes } = req.body;

    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const numericAmount =
      amount !== undefined && amount !== null && amount !== ''
        ? Number(amount)
        : order.totalAmount;

    if (!Number.isNaN(numericAmount) && Math.abs(numericAmount - order.totalAmount) > 1000) {
      return res.status(400).json({
        message: `Payment amount (${numericAmount}) does not match order total (${order.totalAmount})`
      });
    }

    const finalTransactionId =
      transactionId || `TXN${Date.now()}${Math.floor(Math.random() * 10000)}`;

    const rawDate = paidAt || paymentDate;
    const parsedPaidAt = rawDate ? new Date(rawDate) : new Date();
    const validPaidAt = Number.isNaN(parsedPaidAt.getTime()) ? new Date() : parsedPaidAt;

    const finalMethod = method || paymentMethod || order.paymentMethod || 'COD';

    const updatedNotes = notes
      ? `${order.notes ? order.notes + '\n' : ''}Payment confirmed: ${notes}`
      : order.notes;

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: 'paid',
        paymentTransactionId: finalTransactionId,
        paymentPaidAt: validPaidAt,
        paymentMethodDetail: finalMethod,
        paymentAmount: Number.isNaN(numericAmount) ? order.totalAmount : numericAmount,
        notes: updatedNotes,
        ...(order.orderStatus === 'pending' ? { orderStatus: 'processing' } : {})
      },
      include: {
        user: true,
        items: { include: { product: true } }
      }
    });

    await prisma.user
      .update({
        where: { id: order.userId },
        data: { preferredPaymentMethod: finalMethod }
      })
      .catch(() => {});

    if (req.io) {
      req.io.to(`user-${order.userId}`).emit('paymentConfirmed', {
        orderId: order.id,
        transactionId: finalTransactionId,
        message: 'Thanh toán của bạn đã được xác nhận'
      });
    }

    res.json({
      success: true,
      message: 'Payment confirmed successfully',
      transactionId: finalTransactionId,
      order: formatOrder(updatedOrder)
    });
  } catch (error) {
    console.error('Error confirming payment:', error);
    res.status(500).json({ message: error.message });
  }
});

// Refund payment for an order
router.patch('/:id/refund', async (req, res) => {
  try {
    const { amount, reason, refundTransactionId } = req.body;

    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (order.paymentStatus !== 'paid') {
      return res.status(400).json({ message: 'Order has not been paid yet' });
    }

    const refundAmount = amount ? Number(amount) : order.totalAmount;
    const refundNote = `Refunded ${refundAmount.toLocaleString('vi-VN')}₫${
      refundTransactionId ? ` (TXN: ${refundTransactionId})` : ''
    }${reason ? ` - Reason: ${reason}` : ''}`;

    const updateData = {
      paymentStatus: 'refunded',
      notes: `${order.notes ? order.notes + '\n' : ''}${refundNote}`
    };

    if (order.orderStatus !== 'cancelled') {
      updateData.orderStatus = 'cancelled';
      updateData.cancelledAt = new Date();
      updateData.cancelReason = `Refunded: ${reason || 'Admin refund'}`;
      await restoreStock(order);
    }

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: updateData,
      include: {
        user: true,
        items: { include: { product: true } }
      }
    });

    // Recalculate user analytics excluding refunded orders
    const validOrders = await prisma.order.findMany({
      where: {
        userId: order.userId,
        orderStatus: 'delivered',
        paymentStatus: { not: 'refunded' }
      }
    });

    const totalSpent = validOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const totalOrders = validOrders.length;

    await prisma.user
      .update({
        where: { id: order.userId },
        data: {
          totalSpent,
          totalOrders,
          averageOrderValue: totalOrders > 0 ? totalSpent / totalOrders : 0
        }
      })
      .catch(() => {});

    if (req.io) {
      req.io.to(`user-${order.userId}`).emit('paymentRefunded', {
        orderId: order.id,
        amount: refundAmount,
        message: 'Đơn hàng của bạn đã được hoàn tiền'
      });
    }

    res.json({
      success: true,
      message: 'Refund processed successfully',
      order: formatOrder(updatedOrder)
    });
  } catch (error) {
    console.error('Error processing refund:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get comprehensive order statistics
router.get('/stats/dashboard', async (req, res) => {
  try {
    const { period = '7d' } = req.query;
    const dateRange = getDateRange(period);

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [todayOrdersList, periodOrders] = await Promise.all([
      prisma.order.findMany({
        where: { createdAt: { gte: today } },
        select: { orderStatus: true, totalAmount: true }
      }),
      prisma.order.findMany({
        where: {
          createdAt: { gte: dateRange.start, lte: dateRange.end }
        },
        include: { items: true }
      })
    ]);

    const todayOrders = todayOrdersList.length;
    const todayRevenue = todayOrdersList
      .filter(o => o.orderStatus !== 'cancelled')
      .reduce((sum, o) => sum + o.totalAmount, 0);

    const statusMap = new Map();
    const paymentMap = new Map();
    const dailyMap = new Map();
    const productMap = new Map();
    let totalPeriodRevenue = 0;
    let totalItemsCount = 0;

    periodOrders.forEach(order => {
      // Status breakdown
      const sEntry = statusMap.get(order.orderStatus) || {
        _id: order.orderStatus,
        count: 0,
        revenue: 0
      };
      sEntry.count += 1;
      sEntry.revenue += order.totalAmount;
      statusMap.set(order.orderStatus, sEntry);

      // Payment breakdown
      const pm = order.paymentMethod || 'unknown';
      const pEntry = paymentMap.get(pm) || { _id: pm, count: 0, revenue: 0 };
      pEntry.count += 1;
      pEntry.revenue += order.totalAmount;
      paymentMap.set(pm, pEntry);

      // Daily trend
      const dayKey = new Date(order.createdAt).toISOString().split('T')[0];
      const dEntry = dailyMap.get(dayKey) || { _id: dayKey, orders: 0, revenue: 0 };
      dEntry.orders += 1;
      dEntry.revenue += order.totalAmount;
      dailyMap.set(dayKey, dEntry);

      // Top products
      order.items.forEach(item => {
        const tp = productMap.get(item.productId) || {
          _id: item.productId,
          quantity: 0,
          revenue: 0
        };
        tp.quantity += item.quantity;
        tp.revenue += item.price * item.quantity;
        productMap.set(item.productId, tp);
      });

      totalPeriodRevenue += order.totalAmount;
      totalItemsCount += order.items.length;
    });

    const topProductsRaw = Array.from(productMap.values())
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 5);

    let topProducts = topProductsRaw;
    if (topProductsRaw.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: topProductsRaw.map(p => p._id) } },
        select: { id: true, name: true, images: true, category: true }
      });
      topProducts = topProductsRaw.map(tp => {
        const prod = products.find(p => p.id === tp._id);
        return {
          ...tp,
          product: prod
            ? {
                _id: prod.id,
                name: prod.name,
                images: safeParseJson(prod.images, []),
                category: prod.category
              }
            : null
        };
      });
    }

    const totalPeriodOrders = periodOrders.length;
    const averageMetrics =
      totalPeriodOrders > 0
        ? {
            avgOrderValue: totalPeriodRevenue / totalPeriodOrders,
            avgItemsPerOrder: totalItemsCount / totalPeriodOrders,
            totalOrders: totalPeriodOrders,
            totalRevenue: totalPeriodRevenue
          }
        : {};

    res.json({
      today: { orders: todayOrders, revenue: todayRevenue },
      period: {
        range: dateRange,
        statusBreakdown: Array.from(statusMap.values()),
        paymentBreakdown: Array.from(paymentMap.values()),
        dailyTrend: Array.from(dailyMap.values()).sort((a, b) => a._id.localeCompare(b._id)),
        topProducts,
        averageMetrics
      }
    });
  } catch (error) {
    console.error('Error fetching order stats:', error);
    res.status(500).json({ message: error.message });
  }
});

// Export orders to CSV
router.get('/export/csv', async (req, res) => {
  try {
    const { startDate, endDate, status, paymentStatus } = req.query;

    const where = {};
    if (status) where.orderStatus = status;
    if (paymentStatus) where.paymentStatus = paymentStatus;
    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate);
    }

    const rawOrders = await prisma.order.findMany({
      where,
      include: {
        user: { select: { name: true, email: true, phone: true } },
        items: { include: { product: { select: { name: true, category: true } } } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const orders = rawOrders.map(formatOrder);
    const csv = convertOrdersToCSV(orders);

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=orders.csv');
    res.send('\uFEFF' + csv);
  } catch (error) {
    console.error('Error exporting orders:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get order details with full information
router.get('/:id', async (req, res) => {
  try {
    const rawOrder = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: {
        user: true,
        items: {
          include: {
            product: { include: { stock: true, secondaryImages: true } }
          }
        }
      }
    });

    if (!rawOrder) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const order = formatOrder(rawOrder);
    order.timeline = getOrderTimeline(order);
    order.canBeCancelled = ['pending', 'processing'].includes(order.orderStatus);
    order.refundAmount = calculateRefundAmount(order);

    res.json(order);
  } catch (error) {
    console.error('Error fetching order details:', error);
    res.status(500).json({ message: error.message });
  }
});

// Cancel order
router.patch('/:id/cancel', async (req, res) => {
  try {
    const { reason } = req.body;
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (!['pending', 'processing'].includes(order.orderStatus)) {
      return res.status(400).json({
        message: 'Order cannot be cancelled in current status'
      });
    }

    await restoreStock(order);

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: reason || 'Cancelled by admin'
      }
    });

    if (req.io) {
      req.io.to(`user-${order.userId}`).emit('orderCancelled', {
        orderId: order.id,
        reason: updatedOrder.cancelReason
      });
    }

    res.json({
      message: 'Order cancelled successfully',
      order: formatOrder(updatedOrder)
    });
  } catch (error) {
    console.error('Error cancelling order:', error);
    res.status(500).json({ message: error.message });
  }
});

// ==================== HELPER FUNCTIONS ====================
async function updateUserAnalytics(userId) {
  try {
    const deliveredOrders = await prisma.order.findMany({
      where: { userId, orderStatus: 'delivered' },
      include: { items: { include: { product: { select: { category: true, brand: true } } } } }
    });

    const totalSpent = deliveredOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const totalOrders = deliveredOrders.length;

    const categoryCount = {};
    const brandCount = {};

    deliveredOrders.forEach(order => {
      order.items.forEach(item => {
        if (item.product?.category) {
          categoryCount[item.product.category] =
            (categoryCount[item.product.category] || 0) + item.quantity;
        }
        if (item.product?.brand) {
          brandCount[item.product.brand] =
            (brandCount[item.product.brand] || 0) + item.quantity;
        }
      });
    });

    const favoriteCategory =
      Object.keys(categoryCount).length > 0
        ? Object.entries(categoryCount).sort((a, b) => b[1] - a[1])[0][0]
        : null;

    const favoriteBrand =
      Object.keys(brandCount).length > 0
        ? Object.entries(brandCount).sort((a, b) => b[1] - a[1])[0][0]
        : null;

    await prisma.user.update({
      where: { id: userId },
      data: {
        totalSpent,
        totalOrders,
        averageOrderValue: totalOrders > 0 ? totalSpent / totalOrders : 0,
        lastPurchaseDate: new Date(),
        favoriteCategory,
        favoriteBrand
      }
    });
  } catch (error) {
    console.error('Error updating user analytics:', error);
  }
}

async function restoreStock(order) {
  for (const item of order.items) {
    await prisma.productStock.updateMany({
      where: {
        productId: item.productId,
        size: item.size,
        color: item.color
      },
      data: { quantity: { increment: item.quantity } }
    });

    await prisma.product
      .update({
        where: { id: item.productId },
        data: { totalOrders: { decrement: 1 } }
      })
      .catch(() => {});
  }
}

function isValidStatusTransition(from, to) {
  const transitions = {
    pending: ['processing', 'cancelled'],
    processing: ['shipped', 'cancelled'],
    shipped: ['delivered', 'cancelled'],
    delivered: [],
    cancelled: []
  };
  return transitions[from]?.includes(to) || false;
}

function getStatusMessage(status) {
  const messages = {
    pending: 'Đơn hàng đang chờ xử lý',
    processing: 'Đơn hàng đang được xử lý',
    shipped: 'Đơn hàng đã được giao cho đơn vị vận chuyển',
    delivered: 'Đơn hàng đã được giao thành công',
    cancelled: 'Đơn hàng đã bị hủy'
  };
  return messages[status] || 'Cập nhật trạng thái đơn hàng';
}

function getOrderTimeline(order) {
  const timeline = [
    { status: 'created', date: order.createdAt, label: 'Đơn hàng được tạo' }
  ];
  if (order.orderStatus !== 'pending') {
    timeline.push({ status: 'processing', date: order.updatedAt, label: 'Đang xử lý' });
  }
  if (order.deliveredAt) {
    timeline.push({ status: 'delivered', date: order.deliveredAt, label: 'Đã giao hàng' });
  }
  if (order.cancelledAt) {
    timeline.push({ status: 'cancelled', date: order.cancelledAt, label: 'Đã hủy' });
  }
  return timeline.sort((a, b) => new Date(a.date) - new Date(b.date));
}

function calculateProfit(order) {
  return order.totalAmount * 0.3;
}

function calculateRefundAmount(order) {
  if (order.paymentStatus !== 'paid') return 0;
  if (['pending', 'processing'].includes(order.orderStatus)) return order.totalAmount;
  if (order.orderStatus === 'shipped') return order.totalAmount - (order.shippingFee || 0);
  return 0;
}

function getDateRange(period) {
  const end = new Date();
  const start = new Date();
  switch (period) {
    case '24h':
      start.setDate(start.getDate() - 1);
      break;
    case '7d':
      start.setDate(start.getDate() - 7);
      break;
    case '30d':
      start.setDate(start.getDate() - 30);
      break;
    case '90d':
      start.setDate(start.getDate() - 90);
      break;
    default:
      start.setDate(start.getDate() - 7);
  }
  return { start, end };
}

function convertOrdersToCSV(orders) {
  const headers = [
    'Mã đơn hàng',
    'Ngày đặt',
    'Tên khách hàng',
    'Email',
    'Số điện thoại',
    'Địa chỉ',
    'Tổng tiền',
    'Giảm giá',
    'Trạng thái',
    'Thanh toán',
    'Phương thức',
    'Sản phẩm'
  ];

  const rows = orders.map(order => {
    const address =
      order.shippingAddress && typeof order.shippingAddress === 'object'
        ? `${order.shippingAddress.street || ''}, ${order.shippingAddress.city || ''}`
        : String(order.shippingAddress || '');

    return [
      order._id,
      new Date(order.createdAt).toLocaleDateString('vi-VN'),
      order.user?.name || order.recipientName || '',
      order.user?.email || '',
      order.user?.phone || order.recipientPhone || '',
      address,
      order.totalAmount,
      order.discountAmount || 0,
      order.orderStatus,
      order.paymentStatus,
      order.paymentMethod,
      order.items.map(i => `${i.product?.name} x${i.quantity}`).join('; ')
    ];
  });

  return [headers.join(','), ...rows.map(row => row.map(cell => `"${cell}"`).join(','))].join('\n');
}

module.exports = router;