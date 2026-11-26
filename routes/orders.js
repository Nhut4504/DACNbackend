// backend/routes/orders.js
const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const { protect, isAuthenticatedUser, authorizeRoles } = require('../middleware/auth');
const { formatProduct, safeParseJson } = require('../utils/prismaFormatters');
const cron = require('node-cron');

// ==================== HELPER FUNCTIONS ====================

function generateBankQRData(orderId, amount) {
  const bankInfo = {
    bankId: process.env.MB_BANK_ID || 'MB',
    accountNo: process.env.MB_BANK_ACCOUNT_NO || '0393737373',
    accountName: process.env.MB_BANK_ACCOUNT_NAME || 'NGUYEN VAN A',
    template: 'compact2'
  };

  const paymentContent = `DH${orderId.toString().slice(-8).toUpperCase()}`;

  return {
    bankId: bankInfo.bankId,
    accountNo: bankInfo.accountNo,
    accountName: bankInfo.accountName,
    amount,
    content: paymentContent,
    template: bankInfo.template,
    qrUrl: `https://img.vietqr.io/image/${bankInfo.bankId}-${bankInfo.accountNo}-${bankInfo.template}.png?amount=${amount}&addInfo=${encodeURIComponent(paymentContent)}&accountName=${encodeURIComponent(bankInfo.accountName)}`
  };
}

function getPaymentDeadlineStatus(order) {
  if (!order.bankExpiredAt) return null;

  const now = new Date();
  const expiredAt = new Date(order.bankExpiredAt);
  const diffMs = expiredAt - now;

  if (diffMs <= 0) {
    return { isExpired: true, hoursRemaining: 0, minutesRemaining: 0, expiredAt };
  }

  const hoursRemaining = Math.floor(diffMs / (1000 * 60 * 60));
  const minutesRemaining = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

  return { isExpired: false, hoursRemaining, minutesRemaining, expiredAt };
}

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

  const paymentDetails =
    order.paymentTransactionId || order.paymentPaidAt
      ? {
          transactionId: order.paymentTransactionId || '',
          method: order.paymentMethodDetail || order.paymentMethod,
          amount: order.paymentAmount ?? order.totalAmount,
          paidAt: order.paymentPaidAt || null
        }
      : null;

  const shipperInfo =
    order.shipperName || order.shipperPhone
      ? {
          name: order.shipperName || '',
          phone: order.shipperPhone || ''
        }
      : null;

  const orderMetadata = {
    hasFlashSaleItems: Boolean(order.hasFlashSaleItems),
    flashSaleIds: safeParseJson(order.flashSaleIds, [])
  };

  const formatted = {
    ...order,
    _id: order.id,
    shippingAddress,
    bankTransferInfo,
    paymentDetails,
    orderMetadata,
    shipperInfo,
    user:
      order.user && typeof order.user === 'object'
        ? { ...order.user, _id: order.user.id }
        : order.userId,
    items: (order.items || []).map(item => ({
      ...item,
      _id: item.id,
      product:
        item.product && typeof item.product === 'object'
          ? formatProduct(item.product)
          : item.productId
    }))
  };

  if (order.paymentMethod === 'BankTransfer' && order.paymentStatus === 'pending') {
    formatted.paymentDeadlineStatus = getPaymentDeadlineStatus(order);
  }

  return formatted;
}

async function validateCartFlashSaleItems(cart) {
  const now = new Date();
  let updated = false;

  for (const item of cart.items) {
    if (item.isFlashSaleItem && item.flashSaleId) {
      const flashSale = await prisma.flashSale.findUnique({
        where: { id: item.flashSaleId },
        include: { products: true }
      });

      const isCurrentlyActive =
        flashSale &&
        flashSale.isActive &&
        new Date(flashSale.startDate) <= now &&
        new Date(flashSale.endDate) >= now;

      const flashProduct = flashSale?.products.find(p => p.productId === item.productId);
      const isSoldOut = flashProduct && flashProduct.soldQuantity >= flashProduct.maxQuantity;

      if (!isCurrentlyActive || !flashProduct || isSoldOut) {
        await prisma.cartItem.update({
          where: { id: item.id },
          data: {
            price: item.product.price,
            originalPrice: null,
            isFlashSaleItem: false,
            flashSaleId: null
          }
        });
        updated = true;
      }
    }
  }

  if (updated) {
    const refreshed = await prisma.cart.findUnique({
      where: { id: cart.id },
      include: { items: { include: { product: { include: { stock: true } } } } }
    });
    const newTotal = refreshed.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    return prisma.cart.update({
      where: { id: cart.id },
      data: { totalPrice: newTotal },
      include: { items: { include: { product: { include: { stock: true } } } } }
    });
  }

  return cart;
}

async function validateAndApplyVoucher(code, userId, orderAmount, orderItems) {
  const voucher = await prisma.voucher.findUnique({
    where: { code: code.trim().toUpperCase() }
  });

  if (!voucher) throw new Error('Mã voucher không tồn tại');
  if (!voucher.isActive) throw new Error('Mã voucher đã bị vô hiệu hóa');

  const now = new Date();
  if (now < new Date(voucher.startDate)) throw new Error('Mã voucher chưa đến thời gian sử dụng');
  if (now > new Date(voucher.endDate)) throw new Error('Mã voucher đã hết hạn');
  if (voucher.usedCount >= voucher.quantity) throw new Error('Mã voucher đã hết lượt sử dụng');

  const userUsageCount = await prisma.voucherUsage.count({
    where: { voucherId: voucher.id, userId }
  });
  if (userUsageCount >= (voucher.maxUsagePerUser || 1)) {
    throw new Error('Bạn đã sử dụng hết lượt cho mã voucher này');
  }

  if (orderAmount < (voucher.minOrderAmount || 0)) {
    throw new Error(
      `Đơn hàng tối thiểu ${(voucher.minOrderAmount || 0).toLocaleString('vi-VN')}₫ để áp dụng voucher này`
    );
  }

  const applicableCategories = safeParseJson(voucher.applicableCategories, []);
  const applicableBrands = safeParseJson(voucher.applicableBrands, []);
  const excludedProducts = safeParseJson(voucher.excludedProducts, []).map(String);

  let eligibleAmount = orderAmount;
  if (
    applicableCategories.length > 0 ||
    applicableBrands.length > 0 ||
    excludedProducts.length > 0
  ) {
    eligibleAmount = 0;
    for (const item of orderItems) {
      const prod = item.product || {};
      const pid = String(prod._id || prod.id || item.productId || item.product);
      if (excludedProducts.includes(pid)) continue;
      if (applicableCategories.length > 0 && !applicableCategories.includes(prod.category)) {
        continue;
      }
      if (applicableBrands.length > 0 && !applicableBrands.includes(prod.brand)) {
        continue;
      }
      eligibleAmount += (item.price || 0) * (item.quantity || 1);
    }

    if (eligibleAmount <= 0) {
      throw new Error('Voucher không áp dụng cho các sản phẩm trong đơn hàng này');
    }
  }

  let discountAmount = 0;
  if (voucher.discountType === 'percentage') {
    discountAmount = Math.floor((eligibleAmount * voucher.discountValue) / 100);
    if (voucher.maxDiscountAmount && discountAmount > voucher.maxDiscountAmount) {
      discountAmount = voucher.maxDiscountAmount;
    }
  } else {
    discountAmount = Math.min(voucher.discountValue, eligibleAmount);
  }

  return {
    voucher,
    discountAmount,
    finalAmount: Math.max(0, orderAmount - discountAmount)
  };
}

async function expireOverdueOrders() {
  const now = new Date();
  const pendingBankOrders = await prisma.order.findMany({
    where: {
      paymentMethod: 'BankTransfer',
      paymentStatus: 'pending',
      orderStatus: { notIn: ['cancelled', 'expired', 'delivered'] },
      bankExpiredAt: { lt: now }
    },
    include: { items: true }
  });

  let expiredCount = 0;

  for (const order of pendingBankOrders) {
    for (const item of order.items) {
      await prisma.productStock.updateMany({
        where: { productId: item.productId, size: item.size, color: item.color },
        data: { quantity: { increment: item.quantity } }
      });

      await prisma.product
        .update({
          where: { id: item.productId },
          data: { totalOrders: { decrement: 1 } }
        })
        .catch(() => {});

      if (item.isFlashSaleItem && item.flashSaleId) {
        const fp = await prisma.flashSaleProduct.findFirst({
          where: { flashSaleId: item.flashSaleId, productId: item.productId }
        });
        if (fp) {
          await prisma.flashSaleProduct.update({
            where: { id: fp.id },
            data: { soldQuantity: Math.max(0, fp.soldQuantity - item.quantity) }
          });
        }
      }
    }

    await prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'expired',
        cancelledAt: now,
        cancelReason: 'Quá hạn thanh toán chuyển khoản'
      }
    });

    expiredCount++;
  }

  return expiredCount;
}

async function sendPaymentReminders() {
  const now = new Date();
  const sixHoursLater = new Date(now.getTime() + 6 * 60 * 60 * 1000);

  const pendingBankOrders = await prisma.order.findMany({
    where: {
      paymentMethod: 'BankTransfer',
      paymentStatus: 'pending',
      orderStatus: { notIn: ['cancelled', 'expired', 'delivered'] },
      bankReminderSent: false,
      bankExpiredAt: { gt: now, lte: sixHoursLater }
    }
  });

  let reminderCount = 0;

  for (const order of pendingBankOrders) {
    await prisma.order.update({
      where: { id: order.id },
      data: { bankReminderSent: true }
    });
    reminderCount++;
  }

  return reminderCount;
}

// ==================== SHIPPER ROUTES ====================

router.get(
  '/shipper/orders',
  isAuthenticatedUser,
  authorizeRoles('shipper', 'admin'),
  async (req, res) => {
    try {
      const orders = await prisma.order.findMany({
        where: {
          orderStatus: { in: ['shipped', 'delivered'] }
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, name: true, images: true, price: true } }
            }
          },
          user: { select: { id: true, name: true, phone: true, email: true } }
        },
        orderBy: { createdAt: 'desc' }
      });

      console.log(`Shipper ${req.user.name} đang xem danh sách. Tìm thấy: ${orders.length} đơn.`);

      const shaped = orders.map(o => {
        const obj = formatOrder(o);
        const shippingInfo = {
          address: obj.shippingAddress?.street || '',
          city: obj.shippingAddress?.city || obj.shippingAddress?.state || '',
          phoneNo: obj.shippingAddress?.recipientPhone || obj.user?.phone || '',
          lat: obj.shippingAddress?.lat ?? null,
          lng: obj.shippingAddress?.lng ?? null
        };

        return {
          ...obj,
          shippingInfo,
          totalPrice: obj.totalAmount || obj.subtotal || 0
        };
      });

      res.status(200).json({
        success: true,
        count: shaped.length,
        orders: shaped
      });
    } catch (error) {
      console.error('Lỗi Shipper API:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

async function handleShipperStatusUpdate(req, res) {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng' });
    }

    const { status: newStatus, shipperInfo } = req.body;
    const validStatuses = ['shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(newStatus)) {
      return res.status(400).json({ success: false, message: 'Trạng thái không hợp lệ' });
    }

    const updateData = { orderStatus: newStatus };
    let parsedShipperInfo =
      order.shipperName || order.shipperPhone
        ? { name: order.shipperName || '', phone: order.shipperPhone || '' }
        : null;

    if (shipperInfo && (shipperInfo.name || shipperInfo.phone)) {
      parsedShipperInfo = {
        name: shipperInfo.name?.trim() || '',
        phone: shipperInfo.phone?.trim() || ''
      };
      updateData.shipperName = parsedShipperInfo.name;
      updateData.shipperPhone = parsedShipperInfo.phone;
    }

    if (newStatus === 'delivered') {
      updateData.deliveredAt = new Date();
      updateData.paymentStatus = 'paid';
      updateData.shipperId = req.user.id || req.user._id;
    }

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: updateData
    });

    try {
      if (req.io) {
        const payload = {
          orderId: updatedOrder.id,
          status: updatedOrder.orderStatus,
          shipperInfo: parsedShipperInfo,
          shipper: req.user ? { id: req.user.id || req.user._id, name: req.user.name } : null,
          ts: Date.now()
        };
        req.io.to(`order-${updatedOrder.id}`).emit('orderStatusUpdated', payload);
        req.io.to(`user-${updatedOrder.userId}`).emit('orderStatusUpdated', payload);
      }
    } catch (err) {
      console.error('Socket emit error on shipper update:', err);
    }

    return res.status(200).json({
      success: true,
      message: 'Cập nhật trạng thái thành công',
      shipperInfo: parsedShipperInfo
    });
  } catch (error) {
    console.error('Error updating shipper order:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

router.put(
  '/shipper/order/:id',
  isAuthenticatedUser,
  authorizeRoles('shipper', 'admin'),
  handleShipperStatusUpdate
);

router.put(
  '/shipper/orders/:id',
  isAuthenticatedUser,
  authorizeRoles('shipper', 'admin'),
  handleShipperStatusUpdate
);

// ==================== CUSTOMER & ADMIN ROUTES ====================

// Create order with voucher and flash sale support
router.post('/create', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const {
      shippingAddress,
      paymentMethod,
      selectedItemIds,
      voucherCode,
      customerName,
      customerPhone
    } = req.body;

    let cart = await prisma.cart.findUnique({
      where: { userId },
      include: { items: { include: { product: { include: { stock: true } } } } }
    });

    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ message: 'Giỏ hàng trống' });
    }

    // Validate flash sale items before checkout
    cart = await validateCartFlashSaleItems(cart);

    // Filter only selected items if provided
    let itemsToOrder = cart.items;
    if (selectedItemIds && selectedItemIds.length > 0) {
      const selectedSet = new Set(selectedItemIds.map(String));
      itemsToOrder = cart.items.filter(item => selectedSet.has(String(item.id)));

      if (itemsToOrder.length === 0) {
        return res.status(400).json({ message: 'Không có sản phẩm nào được chọn' });
      }
    }

    const flashSaleUpdates = [];
    const unavailableItems = [];
    const orderItems = [];

    for (const item of itemsToOrder) {
      const product = await prisma.product.findUnique({
        where: { id: item.productId },
        include: { stock: true }
      });

      const stockItem = product?.stock.find(
        s => s.size === item.size && s.color === item.color
      );

      if (!product || !stockItem || stockItem.quantity < item.quantity) {
        unavailableItems.push({
          productName: product?.name || 'Sản phẩm',
          size: item.size,
          color: item.color,
          requested: item.quantity,
          available: stockItem ? stockItem.quantity : 0
        });
      } else {
        if (item.isFlashSaleItem && item.flashSaleId) {
          const flashSale = await prisma.flashSale.findUnique({
            where: { id: item.flashSaleId },
            include: { products: true }
          });

          const now = new Date();
          const isCurrentlyActive =
            flashSale &&
            flashSale.isActive &&
            new Date(flashSale.startDate) <= now &&
            new Date(flashSale.endDate) >= now;

          if (isCurrentlyActive) {
            const flashProduct = flashSale.products.find(p => p.productId === item.productId);
            if (flashProduct) {
              const availableInSale = flashProduct.maxQuantity - flashProduct.soldQuantity;
              if (item.quantity > availableInSale) {
                unavailableItems.push({
                  productName: product.name,
                  size: item.size,
                  color: item.color,
                  requested: item.quantity,
                  available: availableInSale,
                  reason: 'Flash Sale limit exceeded'
                });
                continue;
              }

              flashSaleUpdates.push({
                flashSaleProductId: flashProduct.id,
                productId: item.productId,
                quantity: item.quantity
              });
            }
          }
        }

        const origPrice = item.originalPrice || product.price;
        orderItems.push({
          productId: item.productId,
          quantity: item.quantity,
          size: item.size,
          color: item.color,
          price: item.price,
          originalPrice: origPrice,
          isFlashSaleItem: item.isFlashSaleItem || false,
          flashSaleId: item.flashSaleId || null,
          flashSaleDiscount: item.isFlashSaleItem ? (origPrice - item.price) * item.quantity : 0
        });
      }
    }

    if (unavailableItems.length > 0) {
      return res.status(400).json({
        message: 'Một số sản phẩm không đủ hàng',
        unavailableItems
      });
    }

    const subtotal = orderItems.reduce(
      (sum, item) => sum + (item.originalPrice || item.price) * item.quantity,
      0
    );
    const flashSaleDiscount = orderItems.reduce(
      (sum, item) => sum + (item.flashSaleDiscount || 0),
      0
    );
    let voucherDiscount = 0;
    let totalAmount = subtotal - flashSaleDiscount;
    let appliedVoucher = null;

    if (voucherCode) {
      try {
        const voucherResult = await validateAndApplyVoucher(
          voucherCode,
          userId,
          totalAmount,
          orderItems.map(item => ({
            ...item,
            product: itemsToOrder.find(i => i.productId === item.productId)?.product
          }))
        );

        voucherDiscount = voucherResult.discountAmount;
        totalAmount = voucherResult.finalAmount;
        appliedVoucher = voucherResult.voucher;
      } catch (error) {
        console.log('Voucher error:', error.message);
        voucherDiscount = 0;
      }
    }

    const addrObj =
      typeof shippingAddress === 'object' && shippingAddress !== null
        ? shippingAddress
        : { street: shippingAddress || '' };

    let bankTransferInfo = null;
    let bankExpiredAt = null;

    if (paymentMethod === 'BankTransfer') {
      const qrData = generateBankQRData('temp', totalAmount);
      bankExpiredAt = new Date();
      bankExpiredAt.setHours(bankExpiredAt.getHours() + 24);

      bankTransferInfo = {
        ...qrData,
        expiredAt: bankExpiredAt,
        reminderSent: false
      };
    }

    const flashSaleIdsArray = [
      ...new Set(orderItems.filter(i => i.flashSaleId).map(i => i.flashSaleId))
    ];

    let createdOrder = await prisma.order.create({
      data: {
        userId,
        subtotal,
        discountAmount: flashSaleDiscount + voucherDiscount,
        flashSaleDiscount,
        voucherDiscount,
        totalAmount,
        shippingStreet: addrObj.street || null,
        shippingCity: addrObj.city || null,
        shippingState: addrObj.state || null,
        shippingZipCode: addrObj.zipCode || null,
        shippingCountry: addrObj.country || 'Vietnam',
        recipientName: customerName || addrObj.recipientName || req.user.name || null,
        recipientPhone: customerPhone || addrObj.recipientPhone || req.user.phone || null,
        shippingLat: addrObj.lat != null && addrObj.lat !== '' ? Number(addrObj.lat) : null,
        shippingLng: addrObj.lng != null && addrObj.lng !== '' ? Number(addrObj.lng) : null,
        paymentMethod: paymentMethod || 'COD',
        voucherCode: appliedVoucher ? appliedVoucher.code : null,
        shippingFee: 0,
        notes: '',
        bankId: bankTransferInfo ? bankTransferInfo.bankId : null,
        bankAccountNo: bankTransferInfo ? bankTransferInfo.accountNo : null,
        bankAccountName: bankTransferInfo ? bankTransferInfo.accountName : null,
        bankAmount: bankTransferInfo ? Number(totalAmount) : null,
        bankContent: bankTransferInfo ? bankTransferInfo.content : null,
        bankQrUrl: bankTransferInfo ? bankTransferInfo.qrUrl : null,
        bankExpiredAt: bankExpiredAt,
        bankReminderSent: false,
        hasFlashSaleItems: flashSaleDiscount > 0,
        flashSaleIds: JSON.stringify(flashSaleIdsArray),
        items: {
          create: orderItems
        }
      },
      include: { items: true }
    });

    // Update QR code with actual order ID
    if (bankTransferInfo) {
      const updatedQRData = generateBankQRData(createdOrder.id, totalAmount);
      bankTransferInfo = { ...bankTransferInfo, ...updatedQRData };
      createdOrder = await prisma.order.update({
        where: { id: createdOrder.id },
        data: {
          bankContent: updatedQRData.content,
          bankQrUrl: updatedQRData.qrUrl
        },
        include: { items: true }
      });
    }

    // Update flash sale sold quantities
    for (const update of flashSaleUpdates) {
      try {
        await prisma.flashSaleProduct.update({
          where: { id: update.flashSaleProductId },
          data: { soldQuantity: { increment: update.quantity } }
        });

        const matchedItem = orderItems.find(i => i.productId === update.productId);
        await prisma.product.update({
          where: { id: update.productId },
          data: {
            totalSoldInFlashSales: { increment: update.quantity },
            flashSaleRevenue: { increment: (matchedItem?.price || 0) * update.quantity },
            lastFlashSaleDate: new Date()
          }
        });
      } catch (error) {
        console.error('Error updating flash sale quantity:', error);
      }
    }

    // Update voucher usage if applied
    if (appliedVoucher) {
      await prisma.voucher.update({
        where: { id: appliedVoucher.id },
        data: { usedCount: { increment: 1 } }
      });
      await prisma.voucherUsage.create({
        data: {
          voucherId: appliedVoucher.id,
          userId,
          orderId: createdOrder.id,
          usedAt: new Date()
        }
      });
    }

    // Update stock and totalOrders
    for (const item of orderItems) {
      await prisma.productStock.updateMany({
        where: {
          productId: item.productId,
          size: item.size,
          color: item.color
        },
        data: { quantity: { decrement: item.quantity } }
      });

      await prisma.product.update({
        where: { id: item.productId },
        data: { totalOrders: { increment: 1 } }
      });
    }

    // Remove ordered items from cart
    const orderedCartItemIds = itemsToOrder.map(i => i.id);
    await prisma.cartItem.deleteMany({
      where: { id: { in: orderedCartItemIds } }
    });

    const remainingItems = await prisma.cartItem.findMany({
      where: { cartId: cart.id }
    });
    const newCartTotal = remainingItems.reduce((total, item) => total + item.price * item.quantity, 0);

    await prisma.cart.update({
      where: { id: cart.id },
      data: { totalPrice: newCartTotal }
    });

    if (req.io) {
      req.io.to('admin-room').emit('newOrderNotification', {
        orderId: createdOrder.id,
        customerName: customerName || req.user.name,
        totalAmount,
        orderStatus: 'pending',
        hasFlashSale: flashSaleDiscount > 0,
        paymentMethod,
        requiresPayment: paymentMethod === 'BankTransfer',
        paymentDeadline: bankExpiredAt,
        createdAt: new Date()
      });
    }

    res.status(201).json({
      order: formatOrder(createdOrder),
      message:
        flashSaleDiscount > 0
          ? `Đặt hàng thành công! Bạn đã tiết kiệm ${flashSaleDiscount.toLocaleString('vi-VN')}₫ từ Flash Sale!`
          : 'Đặt hàng thành công!',
      remainingCartItems: remainingItems.length,
      qrCodeData: bankTransferInfo,
      discountApplied: flashSaleDiscount + voucherDiscount,
      flashSaleDiscount,
      voucherDiscount,
      paymentDeadline: bankExpiredAt
    });
  } catch (error) {
    console.error('Order creation error:', error);
    res.status(500).json({ message: error.message });
  }
});

// Validate voucher
router.post('/validate-voucher', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { code, orderAmount, orderItems } = req.body;

    if (!code) {
      return res.status(400).json({ message: 'Vui lòng nhập mã voucher' });
    }

    const populatedItems = [];
    for (const item of orderItems || []) {
      const pid = String(item.productId || item.product);
      const product = await prisma.product.findUnique({ where: { id: pid } });
      if (product) {
        populatedItems.push({
          ...item,
          product: {
            _id: product.id,
            id: product.id,
            category: product.category,
            brand: product.brand
          }
        });
      }
    }

    const result = await validateAndApplyVoucher(code, userId, orderAmount, populatedItems);

    res.json({
      valid: true,
      code: result.voucher.code,
      description: result.voucher.description,
      discountType: result.voucher.discountType,
      discountValue: result.voucher.discountValue,
      discountAmount: result.discountAmount,
      finalAmount: result.finalAmount
    });
  } catch (error) {
    console.error('Voucher validation error:', error);
    res.status(400).json({
      valid: false,
      message: error.message
    });
  }
});

// Get user orders
router.get('/my-orders', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const orders = await prisma.order.findMany({
      where: { userId },
      include: {
        items: { include: { product: { include: { stock: true } } } }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(orders.map(formatOrder));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Check expired orders endpoint
router.post('/check-expired', protect, async (req, res) => {
  try {
    const expiredCount = await expireOverdueOrders();
    res.json({
      message: `Checked and expired ${expiredCount} overdue orders`,
      expiredCount
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get order statistics for admin
router.get('/admin/stats', protect, async (req, res) => {
  try {
    const allOrders = await prisma.order.findMany();

    const totalOrders = allOrders.length;
    const pendingOrders = allOrders.filter(o => o.orderStatus === 'pending').length;
    const processingOrders = allOrders.filter(o => o.orderStatus === 'processing').length;
    const shippedOrders = allOrders.filter(o => o.orderStatus === 'shipped').length;
    const deliveredOrdersList = allOrders.filter(o => o.orderStatus === 'delivered');
    const deliveredOrders = deliveredOrdersList.length;
    const cancelledOrders = allOrders.filter(o => o.orderStatus === 'cancelled').length;
    const expiredOrders = allOrders.filter(o => o.orderStatus === 'expired').length;

    const pendingPayments = allOrders.filter(
      o =>
        o.paymentMethod === 'BankTransfer' &&
        o.paymentStatus === 'pending' &&
        !['cancelled', 'expired'].includes(o.orderStatus)
    ).length;

    const totalRevenue = deliveredOrdersList.reduce((sum, o) => sum + o.totalAmount, 0);

    const flashSaleOrders = allOrders.filter(o => o.hasFlashSaleItems === true);
    const totalFlashSaleRevenue = flashSaleOrders.reduce(
      (sum, o) => sum + (o.flashSaleDiscount || 0),
      0
    );

    res.json({
      totalOrders,
      ordersByStatus: {
        pending: pendingOrders,
        processing: processingOrders,
        shipped: shippedOrders,
        delivered: deliveredOrders,
        cancelled: cancelledOrders,
        expired: expiredOrders
      },
      pendingPayments,
      totalRevenue,
      averageOrderValue: deliveredOrders > 0 ? totalRevenue / deliveredOrders : 0,
      flashSaleStats: {
        totalOrders: flashSaleOrders.length,
        totalDiscount: totalFlashSaleRevenue
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all orders for admin
router.get('/admin/all', protect, async (req, res) => {
  try {
    const { page = 1, limit = 10, status, userId, hasFlashSale, paymentStatus } = req.query;
    const where = {};

    if (status) where.orderStatus = status;
    if (userId) where.userId = String(userId);
    if (paymentStatus) where.paymentStatus = paymentStatus;
    if (hasFlashSale === 'true') {
      where.hasFlashSaleItems = true;
    }

    const [count, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true, phone: true } },
          items: {
            include: { product: { select: { id: true, name: true, price: true, images: true } } }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: Number(limit),
        skip: (Number(page) - 1) * Number(limit)
      })
    ]);

    res.json({
      orders: orders.map(formatOrder),
      totalPages: Math.ceil(count / Number(limit)),
      currentPage: parseInt(page),
      totalOrders: count
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get QR code for existing order
router.get('/:id/qr-code', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (String(order.userId) !== String(userId)) {
      return res.status(403).json({ message: 'Not authorized to view this order' });
    }

    if (order.paymentMethod !== 'BankTransfer') {
      return res.status(400).json({ message: 'QR code only available for bank transfer payments' });
    }

    const paymentStatus = getPaymentDeadlineStatus(order);
    if (paymentStatus?.isExpired) {
      return res.status(400).json({
        message: 'Đơn hàng đã hết hạn thanh toán',
        expired: true
      });
    }

    let qrCodeData = {
      bankId: order.bankId,
      accountNo: order.bankAccountNo,
      accountName: order.bankAccountName,
      amount: order.bankAmount ?? order.totalAmount,
      content: order.bankContent,
      qrUrl: order.bankQrUrl,
      expiredAt: order.bankExpiredAt
    };

    if (!order.bankQrUrl) {
      const generated = generateBankQRData(order.id, order.totalAmount);
      qrCodeData = { ...qrCodeData, ...generated };

      await prisma.order.update({
        where: { id: order.id },
        data: {
          bankId: generated.bankId,
          bankAccountNo: generated.accountNo,
          bankAccountName: generated.accountName,
          bankAmount: Number(order.totalAmount),
          bankContent: generated.content,
          bankQrUrl: generated.qrUrl
        }
      });
    }

    res.json({
      ...qrCodeData,
      paymentDeadline: order.bankExpiredAt,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      hoursRemaining: paymentStatus?.hoursRemaining,
      minutesRemaining: paymentStatus?.minutesRemaining
    });
  } catch (error) {
    console.error('Error generating QR code:', error);
    res.status(500).json({ message: error.message });
  }
});

// Get single order
router.get('/:id', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: { include: { product: { include: { stock: true } } } } }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (String(order.userId) !== String(userId)) {
      return res.status(403).json({ message: 'Not authorized to view this order' });
    }

    res.json(formatOrder(order));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update order status
router.put('/:id/status', protect, async (req, res) => {
  try {
    const { orderStatus } = req.body;

    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: { include: { product: { select: { category: true, brand: true } } } } }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const previousStatus = order.orderStatus;
    const deliveredAt = orderStatus === 'delivered' ? new Date() : order.deliveredAt;

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus,
        ...(orderStatus === 'delivered' ? { deliveredAt } : {})
      },
      include: { items: { include: { product: true } } }
    });

    if (previousStatus !== 'delivered' && orderStatus === 'delivered') {
      const user = await prisma.user.findUnique({ where: { id: order.userId } });

      if (user) {
        const allDeliveredOrders = await prisma.order.findMany({
          where: { userId: user.id, orderStatus: 'delivered' },
          include: { items: { include: { product: { select: { category: true, brand: true } } } } }
        });

        const totalSpent = allDeliveredOrders.reduce((sum, o) => sum + o.totalAmount, 0);
        const totalOrders = allDeliveredOrders.length;
        const averageOrderValue = totalOrders > 0 ? totalSpent / totalOrders : 0;

        const categoryCount = {};
        const brandCount = {};

        for (const deliveredOrder of allDeliveredOrders) {
          for (const item of deliveredOrder.items) {
            if (item.product?.category) {
              categoryCount[item.product.category] =
                (categoryCount[item.product.category] || 0) + item.quantity;
            }
            if (item.product?.brand) {
              brandCount[item.product.brand] =
                (brandCount[item.product.brand] || 0) + item.quantity;
            }
          }
        }

        const favoriteCategory =
          Object.keys(categoryCount).length > 0
            ? Object.entries(categoryCount).sort((a, b) => b[1] - a[1])[0][0]
            : null;

        const favoriteBrand =
          Object.keys(brandCount).length > 0
            ? Object.entries(brandCount).sort((a, b) => b[1] - a[1])[0][0]
            : null;

        await prisma.user.update({
          where: { id: user.id },
          data: {
            totalSpent,
            totalOrders,
            averageOrderValue,
            lastPurchaseDate: deliveredAt,
            favoriteCategory,
            favoriteBrand
          }
        });

        console.log(
          `✅ Updated analytics for user ${user.id}: totalSpent=${totalSpent}, totalOrders=${totalOrders}`
        );
      }
    }

    res.json(formatOrder(updatedOrder));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Confirm payment for bank transfer
router.put('/:id/confirm-payment', protect, async (req, res) => {
  try {
    const { transactionId } = req.body;
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (order.paymentMethod !== 'BankTransfer') {
      return res.status(400).json({ message: 'This order does not use bank transfer' });
    }

    if (order.paymentStatus === 'paid') {
      return res.status(400).json({ message: 'Payment already confirmed' });
    }

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: 'paid',
        paymentTransactionId: transactionId || `BANK-${Date.now()}`,
        paymentMethodDetail: 'BankTransfer',
        paymentAmount: order.totalAmount,
        paymentPaidAt: new Date(),
        ...(order.orderStatus === 'pending' ? { orderStatus: 'processing' } : {})
      }
    });

    if (req.io) {
      req.io.to('admin-room').emit('paymentConfirmed', {
        orderId: updatedOrder.id,
        paymentStatus: 'paid',
        orderStatus: updatedOrder.orderStatus
      });
    }

    res.json({
      message: 'Payment confirmed successfully',
      order: formatOrder(updatedOrder)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Cancel order
router.put('/:id/cancel', protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (String(order.userId) !== String(userId)) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    if (order.orderStatus !== 'pending' && order.orderStatus !== 'processing') {
      return res.status(400).json({
        message: 'Không thể hủy đơn hàng đã được giao hoặc đang vận chuyển'
      });
    }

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

      if (item.isFlashSaleItem && item.flashSaleId) {
        try {
          const flashProduct = await prisma.flashSaleProduct.findFirst({
            where: {
              flashSaleId: item.flashSaleId,
              productId: item.productId
            }
          });
          if (flashProduct) {
            await prisma.flashSaleProduct.update({
              where: { id: flashProduct.id },
              data: { soldQuantity: Math.max(0, flashProduct.soldQuantity - item.quantity) }
            });
          }
        } catch (error) {
          console.error('Error restoring flash sale quantity:', error);
        }
      }
    }

    const updatedOrder = await prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: req.body.reason || 'Customer requested'
      }
    });

    if (order.deliveredAt) {
      const deliveredOrders = await prisma.order.findMany({
        where: { userId: order.userId, orderStatus: 'delivered' }
      });

      const totalSpent = deliveredOrders.reduce((sum, o) => sum + o.totalAmount, 0);
      const totalOrders = deliveredOrders.length;
      const averageOrderValue = totalOrders > 0 ? totalSpent / totalOrders : 0;

      await prisma.user.update({
        where: { id: order.userId },
        data: {
          totalSpent,
          totalOrders,
          averageOrderValue
        }
      });
    }

    res.json({ message: 'Đơn hàng đã được hủy', order: formatOrder(updatedOrder) });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// ==================== CRON JOBS ====================

cron.schedule('0 * * * *', async () => {
  try {
    const expiredCount = await expireOverdueOrders();
    if (expiredCount > 0) {
      console.log(`[CRON] Expired ${expiredCount} overdue bank transfer orders`);
    }
  } catch (error) {
    console.error('[CRON] Error expiring orders:', error);
  }
});

cron.schedule('*/30 * * * *', async () => {
  try {
    const reminderCount = await sendPaymentReminders();
    if (reminderCount > 0) {
      console.log(`[CRON] Sent ${reminderCount} payment reminders`);
    }
  } catch (error) {
    console.error('[CRON] Error sending reminders:', error);
  }
});

module.exports = router;