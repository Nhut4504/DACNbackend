// backend/routes/cart.js
const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const { protect } = require('../middleware/auth');
const { getActiveFlashSales, syncAndFormatCart } = require('../utils/prismaFormatters');

router.use(protect);

// Get cart
router.get('/', async (req, res) => {
  try {
    const formattedCart = await syncAndFormatCart(req.user.id);
    res.json(formattedCart);
  } catch (error) {
    console.error('Error fetching cart:', error);
    res.status(500).json({ message: 'Error fetching cart' });
  }
});

// Add to cart with flash sale check
router.post('/add', async (req, res) => {
  try {
    const { productId, quantity = 1, size, color } = req.body;
    const qty = Number(quantity);

    const product = await prisma.product.findUnique({
      where: { id: String(productId) },
      include: { stock: true }
    });
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    const stockItem = product.stock.find(s => s.size === size && s.color === color);
    if (!stockItem || stockItem.quantity < qty) {
      return res.status(400).json({ message: 'Insufficient stock' });
    }

    // Kiểm tra sản phẩm có đang Flash Sale không
    const activeSales = await getActiveFlashSales();
    let flashSaleInfo = null;
    for (const sale of activeSales) {
      const fp = sale.products.find(
        p => p.productId === product.id && p.isActive && p.soldQuantity < p.maxQuantity
      );
      if (fp) {
        flashSaleInfo = {
          saleId: sale.id,
          saleName: sale.name,
          originalPrice: fp.originalPrice,
          discountPrice: fp.discountPrice,
          discountPercentage: fp.discountPercentage,
          endDate: sale.endDate
        };
        break;
      }
    }

    let cart = await prisma.cart.findUnique({
      where: { userId: req.user.id },
      include: { items: true }
    });
    if (!cart) {
      cart = await prisma.cart.create({
        data: { userId: req.user.id },
        include: { items: true }
      });
    }

    const existingItem = cart.items.find(
      i => i.productId === product.id && (i.size || '') === (size || '') && (i.color || '') === (color || '')
    );

    if (existingItem) {
      await prisma.cartItem.update({
        where: { id: existingItem.id },
        data: {
          quantity: existingItem.quantity + qty,
          price: flashSaleInfo ? flashSaleInfo.discountPrice : product.price,
          isFlashSaleItem: !!flashSaleInfo,
          flashSaleId: flashSaleInfo?.saleId || null,
          originalPrice: flashSaleInfo?.originalPrice || null,
          discountPercentage: flashSaleInfo?.discountPercentage || null,
          flashSaleName: flashSaleInfo?.saleName || null,
          flashSaleDiscPrice: flashSaleInfo?.discountPrice || null,
          flashSaleEndDate: flashSaleInfo?.endDate || null,
          flashSaleAddedAt: flashSaleInfo ? new Date() : null
        }
      });
    } else {
      await prisma.cartItem.create({
        data: {
          cartId: cart.id,
          productId: product.id,
          quantity: qty,
          size: size || null,
          color: color || null,
          price: flashSaleInfo ? flashSaleInfo.discountPrice : product.price,
          isFlashSaleItem: !!flashSaleInfo,
          flashSaleId: flashSaleInfo?.saleId || null,
          originalPrice: flashSaleInfo?.originalPrice || null,
          discountPercentage: flashSaleInfo?.discountPercentage || null,
          flashSaleName: flashSaleInfo?.saleName || null,
          flashSaleDiscPrice: flashSaleInfo?.discountPrice || null,
          flashSaleEndDate: flashSaleInfo?.endDate || null,
          flashSaleAddedAt: flashSaleInfo ? new Date() : null
        }
      });
    }

    const formattedCart = await syncAndFormatCart(req.user.id);
    res.json({
      message: 'Product added to cart',
      cart: formattedCart
    });
  } catch (error) {
    console.error('Error adding to cart:', error);
    res.status(500).json({ message: error.message || 'Error adding to cart' });
  }
});

// Update cart item quantity
router.put('/update/:itemId', async (req, res) => {
  try {
    const quantity = Number(req.body.quantity);
    if (quantity < 1) {
      return res.status(400).json({ message: 'Quantity must be at least 1' });
    }

    const item = await prisma.cartItem.findUnique({
      where: { id: req.params.itemId },
      include: {
        cart: true,
        product: { include: { stock: true } },
        flashSale: { include: { products: true } }
      }
    });

    if (!item || item.cart.userId !== req.user.id) {
      return res.status(404).json({ message: 'Item not found in cart' });
    }

    const stockItem = item.product.stock.find(
      s => s.size === item.size && s.color === item.color
    );
    if (!stockItem || stockItem.quantity < quantity) {
      return res.status(400).json({ message: 'Insufficient stock' });
    }

    if (item.isFlashSaleItem && item.flashSale) {
      const fp = item.flashSale.products.find(p => p.productId === item.productId);
      if (fp) {
        const availableFlashQty = fp.maxQuantity - fp.soldQuantity;
        if (quantity > availableFlashQty) {
          return res.status(400).json({
            message: `Flash sale limit: only ${availableFlashQty} items available`
          });
        }
      }
    }

    await prisma.cartItem.update({
      where: { id: item.id },
      data: { quantity }
    });

    const formattedCart = await syncAndFormatCart(req.user.id);
    res.json({
      message: 'Cart updated',
      cart: formattedCart
    });
  } catch (error) {
    console.error('Error updating cart:', error);
    res.status(500).json({ message: 'Error updating cart' });
  }
});

// Remove item from cart
router.delete('/remove/:itemId', async (req, res) => {
  try {
    await prisma.cartItem.deleteMany({
      where: {
        id: req.params.itemId,
        cart: { userId: req.user.id }
      }
    });

    const formattedCart = await syncAndFormatCart(req.user.id);
    res.json({
      message: 'Item removed from cart',
      cart: formattedCart
    });
  } catch (error) {
    console.error('Error removing item:', error);
    res.status(500).json({ message: 'Error removing item' });
  }
});

// Clear cart
router.delete('/clear', async (req, res) => {
  try {
    const cart = await prisma.cart.findUnique({ where: { userId: req.user.id } });
    if (!cart) return res.status(404).json({ message: 'Cart not found' });

    await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    await prisma.cart.update({
      where: { id: cart.id },
      data: { totalPrice: 0, totalDiscount: 0 }
    });

    res.json({ message: 'Cart cleared' });
  } catch (error) {
    console.error('Error clearing cart:', error);
    res.status(500).json({ message: 'Error clearing cart' });
  }
});

// Check availability before checkout
router.get('/check-availability', async (req, res) => {
  try {
    await syncAndFormatCart(req.user.id);

    const cart = await prisma.cart.findUnique({
      where: { userId: req.user.id },
      include: {
        items: {
          include: {
            product: { include: { stock: true } },
            flashSale: { include: { products: true } }
          }
        }
      }
    });

    if (!cart || cart.items.length === 0) {
      return res.json({ available: true, items: [] });
    }

    const unavailableItems = [];
    const updatedItems = [];

    for (const item of cart.items) {
      const stockItem = item.product.stock.find(
        s => s.size === item.size && s.color === item.color
      );

      if (!stockItem || stockItem.quantity === 0) {
        unavailableItems.push({ product: item.product.name, reason: 'Out of stock' });
        await prisma.cartItem.delete({ where: { id: item.id } });
        continue;
      }

      let newQty = item.quantity;
      if (stockItem.quantity < newQty) {
        updatedItems.push({
          product: item.product.name,
          available: stockItem.quantity,
          requested: newQty
        });
        newQty = stockItem.quantity;
      }

      if (item.isFlashSaleItem && item.flashSale) {
        const fp = item.flashSale.products.find(p => p.productId === item.productId);
        if (fp) {
          const availableFlashQty = fp.maxQuantity - fp.soldQuantity;
          if (availableFlashQty <= 0) {
            unavailableItems.push({ product: item.product.name, reason: 'Flash sale sold out' });
            await prisma.cartItem.delete({ where: { id: item.id } });
            continue;
          } else if (newQty > availableFlashQty) {
            updatedItems.push({
              product: item.product.name,
              available: availableFlashQty,
              requested: newQty,
              reason: 'Flash sale limit'
            });
            newQty = availableFlashQty;
          }
        }
      }

      if (newQty !== item.quantity) {
        await prisma.cartItem.update({
          where: { id: item.id },
          data: { quantity: newQty }
        });
      }
    }

    const formattedCart = await syncAndFormatCart(req.user.id);
    res.json({
      available: unavailableItems.length === 0,
      unavailableItems,
      updatedItems,
      cart: formattedCart
    });
  } catch (error) {
    console.error('Error checking availability:', error);
    res.status(500).json({ message: 'Error checking availability' });
  }
});

// Get cart summary for checkout
router.get('/summary', async (req, res) => {
  try {
    const formattedCart = await syncAndFormatCart(req.user.id);
    if (!formattedCart.items || formattedCart.items.length === 0) {
      return res.status(400).json({ message: 'Cart is empty' });
    }

    const summary = {
      items: formattedCart.items.map(item => ({
        product: {
          _id: item.product._id,
          name: item.product.name,
          image: item.product.images?.[0] || ''
        },
        quantity: item.quantity,
        size: item.size,
        color: item.color,
        price: item.price,
        originalPrice: item.originalPrice,
        isFlashSale: item.isFlashSaleItem,
        flashSaleInfo: item.flashSaleInfo,
        subtotal: item.subtotal
      })),
      subtotal: formattedCart.totalPrice,
      flashSaleDiscount: formattedCart.totalDiscount,
      shipping: 0,
      total: formattedCart.totalPrice
    };

    res.json(summary);
  } catch (error) {
    console.error('Error getting cart summary:', error);
    res.status(500).json({ message: 'Error getting cart summary' });
  }
});

module.exports = router;