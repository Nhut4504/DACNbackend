// backend/routes/admin/products.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { protectAdmin } = require('../../middleware/adminAuth');
const { formatProduct, safeParseJson } = require('../../utils/prismaFormatters');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Jimp = require('jimp');
const ExcelJS = require('exceljs');
const axios = require('axios');

const uploadExcel = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.xlsx' || ext === '.xls') {
      return cb(null, true);
    }
    cb(new Error('Chỉ chấp nhận định dạng file Excel (.xlsx, .xls)'));
  }
});

router.use(protectAdmin);

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadPath = path.join(__dirname, '../../uploads/products');
    const thumbnailPath = path.join(__dirname, '../../uploads/products/thumbnails');
    const secondaryPath = path.join(__dirname, '../../uploads/products/secondary');

    [uploadPath, thumbnailPath, secondaryPath].forEach(dir => {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    });

    if (file.fieldname === 'secondaryImages') {
      cb(null, secondaryPath);
    } else {
      cb(null, uploadPath);
    }
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    const prefix = file.fieldname === 'secondaryImages' ? 'secondary-' : 'product-';
    cb(null, prefix + uniqueSuffix + ext);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|gif|webp|bmp|tiff/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (mimetype && extname) {
      return cb(null, true);
    }
    cb(new Error('Only image files are allowed'));
  }
});

const uploadImages = upload.fields([
  { name: 'images', maxCount: 10 },
  { name: 'secondaryImages', maxCount: 20 }
]);

// Get all products with advanced filtering
router.get('/', async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      search,
      category,
      subcategory,
      brand,
      minPrice,
      maxPrice,
      minStock,
      inStock,
      sortBy = 'createdAt',
      sortOrder = 'desc'
    } = req.query;

    const where = {};

    if (search) {
      where.OR = [
        { name: { contains: search } },
        { description: { contains: search } },
        { brand: { contains: search } },
        { tags: { contains: search } }
      ];
    }

    if (category) where.category = category;
    if (subcategory) where.subcategory = subcategory;
    if (brand) where.brand = brand;

    if (minPrice || maxPrice) {
      where.price = {};
      if (minPrice) where.price.gte = Number(minPrice);
      if (maxPrice) where.price.lte = Number(maxPrice);
    }

    if (inStock === 'true') {
      where.stock = { some: { quantity: { gt: 0 } } };
    } else if (inStock === 'false') {
      where.stock = { none: { quantity: { gt: 0 } } };
    }

    if (minStock) {
      where.stock = { some: { quantity: { gte: Number(minStock) } } };
    }

    const allowedSort = ['createdAt', 'updatedAt', 'price', 'name', 'rating', 'totalOrders', 'viewCount'];
    const sortField = allowedSort.includes(sortBy) ? sortBy : 'createdAt';
    const orderDirection = sortOrder === 'asc' ? 'asc' : 'desc';

    const [total, rawProducts] = await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        include: { stock: true, secondaryImages: true },
        orderBy: { [sortField]: orderDirection },
        skip: (Number(page) - 1) * Number(limit),
        take: Number(limit)
      })
    ]);

    const productsWithStock = rawProducts.map(raw => {
      const product = formatProduct(raw);
      const totalStock = (product.stock || []).reduce((sum, item) => sum + item.quantity, 0);
      const lowStock = totalStock > 0 && totalStock < 10;
      const outOfStock = totalStock === 0;

      return {
        ...product,
        totalStock,
        stockStatus: outOfStock ? 'out' : lowStock ? 'low' : 'normal',
        hasVariants: (product.stock || []).length > 1
      };
    });

    res.json({
      products: productsWithStock,
      total,
      page: Number(page),
      pages: Math.ceil(total / limit),
      hasMore: Number(page) < Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching products:', error);
    res.status(500).json({ message: error.message });
  }
});

// Create new product with image optimization (Using Jimp)
router.post('/', uploadImages, async (req, res) => {
  try {
    const images = [];
    const secondaryImages = [];

    if (req.files && req.files['images']) {
      for (const file of req.files['images']) {
        const imagePath = `/uploads/products/${file.filename}`;
        try {
          const image = await Jimp.read(file.path);
          const thumbOutputPath = path.join(
            __dirname,
            '../../uploads/products/thumbnails',
            `thumb-${file.filename}`
          );
          await image.cover(300, 300).quality(80).writeAsync(thumbOutputPath);
        } catch (err) {
          console.error('Error creating thumbnail with Jimp:', err);
        }
        images.push(imagePath);
      }
    }

    if (req.files && req.files['secondaryImages']) {
      const secondaryImageData = JSON.parse(req.body.secondaryImageData || '[]');
      for (let i = 0; i < req.files['secondaryImages'].length; i++) {
        const file = req.files['secondaryImages'][i];
        const imagePath = `/uploads/products/secondary/${file.filename}`;
        try {
          const image = await Jimp.read(file.path);
          const optOutputPath = path.join(
            __dirname,
            '../../uploads/products/secondary',
            `opt-${file.filename}`
          );
          if (image.bitmap.width > 1200 || image.bitmap.height > 1200) {
            image.scaleToFit(1200, 1200);
          }
          await image.quality(85).writeAsync(optOutputPath);
        } catch (err) {
          console.error('Error optimizing secondary image with Jimp:', err);
        }

        const imageData = secondaryImageData[i] || {};
        secondaryImages.push({
          url: imagePath,
          type: imageData.type || 'detail',
          caption: imageData.caption || '',
          order: imageData.order || i
        });
      }
    }

    const sizes = JSON.parse(req.body.sizes || '[]');
    const colors = JSON.parse(req.body.colors || '[]');
    let stockList = JSON.parse(req.body.stock || '[]');
    const tags = JSON.parse(req.body.tags || '[]');

    if (stockList.length === 0 && sizes.length > 0 && colors.length > 0) {
      for (const size of sizes) {
        for (const color of colors) {
          stockList.push({ size, color, quantity: 0 });
        }
      }
    }

    const created = await prisma.product.create({
      data: {
        name: req.body.name,
        description: req.body.description || '',
        price: Number(req.body.price),
        category: req.body.category,
        subcategory: req.body.subcategory || null,
        brand: req.body.brand || null,
        images: JSON.stringify(images),
        sizes: JSON.stringify(sizes),
        colors: JSON.stringify(colors),
        tags: JSON.stringify(tags),
        stock: {
          create: stockList.map(s => ({
            size: s.size,
            color: s.color,
            quantity: Number(s.quantity) || 0
          }))
        },
        secondaryImages: {
          create: secondaryImages
        }
      },
      include: { stock: true, secondaryImages: true }
    });

    res.status(201).json({
      message: 'Product created successfully',
      product: formatProduct(created)
    });
  } catch (error) {
    console.error('Error creating product:', error);
    if (req.files) {
      ['images', 'secondaryImages'].forEach(fieldName => {
        if (req.files[fieldName]) {
          req.files[fieldName].forEach(file => {
            if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
          });
        }
      });
    }
    res.status(500).json({ message: error.message });
  }
});

// Update product with stock management
router.put('/:id', uploadImages, async (req, res) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { stock: true, secondaryImages: true }
    });

    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    let updatedImages = safeParseJson(product.images, []);

    if (req.body.existingImages) {
      try {
        const keepImages = JSON.parse(req.body.existingImages);
        const imagesToDelete = updatedImages.filter(img => !keepImages.includes(img));

        imagesToDelete.forEach(imagePath => {
          const fullPath = path.join(__dirname, '../..', imagePath);
          if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);

          const filename = path.basename(imagePath);
          const thumbPath = path.join(
            __dirname,
            '../../uploads/products/thumbnails',
            `thumb-${filename}`
          );
          if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
        });
        updatedImages = keepImages;
      } catch (err) {
        console.error('Error parsing existingImages:', err);
      }
    } else {
      updatedImages.forEach(imagePath => {
        const fullPath = path.join(__dirname, '../..', imagePath);
        if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);

        const filename = path.basename(imagePath);
        const thumbPath = path.join(
          __dirname,
          '../../uploads/products/thumbnails',
          `thumb-${filename}`
        );
        if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
      });
      updatedImages = [];
    }

    if (req.files && req.files['images']) {
      for (const file of req.files['images']) {
        const imagePath = `/uploads/products/${file.filename}`;
        try {
          const image = await Jimp.read(file.path);
          const thumbOutputPath = path.join(
            __dirname,
            '../../uploads/products/thumbnails',
            `thumb-${file.filename}`
          );
          await image.cover(300, 300).quality(80).writeAsync(thumbOutputPath);
        } catch (err) {
          console.error('Error creating thumbnail with Jimp:', err);
        }
        updatedImages.push(imagePath);
      }
    }

    // Handle secondary images
    if (req.body.deletedSecondaryImages) {
      try {
        const deletedIds = JSON.parse(req.body.deletedSecondaryImages);
        for (const imageId of deletedIds) {
          const img = product.secondaryImages.find(i => i.id === imageId);
          if (img) {
            const fullPath = path.join(__dirname, '../..', img.url);
            if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
            await prisma.productSecondaryImage.delete({ where: { id: img.id } }).catch(() => {});
          }
        }
      } catch (err) {}
    }

    if (req.body.updatedSecondaryImages) {
      try {
        const updates = JSON.parse(req.body.updatedSecondaryImages);
        for (const u of updates) {
          await prisma.productSecondaryImage
            .update({
              where: { id: u._id },
              data: {
                ...(u.type ? { type: u.type } : {}),
                ...(u.caption !== undefined ? { caption: u.caption } : {}),
                ...(u.order !== undefined ? { order: u.order } : {})
              }
            })
            .catch(() => {});
        }
      } catch (err) {}
    }

    if (req.files && req.files['secondaryImages']) {
      const newSecondaryImageData = JSON.parse(req.body.newSecondaryImageData || '[]');
      const currentCount = await prisma.productSecondaryImage.count({
        where: { productId: product.id }
      });

      for (let i = 0; i < req.files['secondaryImages'].length; i++) {
        const file = req.files['secondaryImages'][i];
        const imagePath = `/uploads/products/secondary/${file.filename}`;
        const imageData = newSecondaryImageData[i] || {};
        await prisma.productSecondaryImage.create({
          data: {
            productId: product.id,
            url: imagePath,
            type: imageData.type || 'detail',
            caption: imageData.caption || '',
            order: imageData.order || currentCount + i
          }
        });
      }
    }

    if (req.body.stock) {
      const parsedStock = JSON.parse(req.body.stock);
      await prisma.productStock.deleteMany({ where: { productId: product.id } });
      if (parsedStock.length > 0) {
        await prisma.productStock.createMany({
          data: parsedStock.map(s => ({
            productId: product.id,
            size: s.size,
            color: s.color,
            quantity: Number(s.quantity) || 0
          }))
        });
      }
    }

    const updated = await prisma.product.update({
      where: { id: product.id },
      data: {
        name: req.body.name || product.name,
        description: req.body.description !== undefined ? req.body.description : product.description,
        price: req.body.price ? Number(req.body.price) : product.price,
        category: req.body.category || product.category,
        subcategory: req.body.subcategory !== undefined ? req.body.subcategory : product.subcategory,
        brand: req.body.brand !== undefined ? req.body.brand : product.brand,
        images: JSON.stringify(updatedImages),
        ...(req.body.sizes ? { sizes: req.body.sizes } : {}),
        ...(req.body.colors ? { colors: req.body.colors } : {}),
        ...(req.body.tags ? { tags: req.body.tags } : {})
      },
      include: { stock: true, secondaryImages: true }
    });

    res.json({ message: 'Product updated successfully', product: formatProduct(updated) });
  } catch (error) {
    if (req.files) {
      ['images', 'secondaryImages'].forEach(fieldName => {
        if (req.files[fieldName]) {
          req.files[fieldName].forEach(file => {
            if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
          });
        }
      });
    }
    res.status(500).json({ message: error.message });
  }
});

// Bulk update products
router.patch('/bulk-update', async (req, res) => {
  try {
    const { productIds, updates } = req.body;
    if (!productIds || !Array.isArray(productIds)) {
      return res.status(400).json({ message: 'Invalid product IDs' });
    }

    const cleanUpdates = { ...updates };
    if (Array.isArray(cleanUpdates.sizes)) cleanUpdates.sizes = JSON.stringify(cleanUpdates.sizes);
    if (Array.isArray(cleanUpdates.colors)) cleanUpdates.colors = JSON.stringify(cleanUpdates.colors);
    if (Array.isArray(cleanUpdates.tags)) cleanUpdates.tags = JSON.stringify(cleanUpdates.tags);
    if (Array.isArray(cleanUpdates.images)) cleanUpdates.images = JSON.stringify(cleanUpdates.images);

    const results = [];
    const errors = [];
    for (const productId of productIds) {
      try {
        await prisma.product.update({
          where: { id: String(productId) },
          data: cleanUpdates
        });
        results.push({ productId, success: true });
      } catch (error) {
        errors.push({ productId, error: error.message });
      }
    }
    res.json({
      message: `Updated ${results.length} products, ${errors.length} errors`,
      results,
      errors
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Update stock levels
router.patch('/:id/stock', async (req, res) => {
  try {
    const { stockUpdates } = req.body;
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { stock: true }
    });
    if (!product) return res.status(404).json({ message: 'Product not found' });

    for (const update of stockUpdates) {
      const existing = product.stock.find(
        s => s.size === update.size && s.color === update.color
      );
      if (existing) {
        await prisma.productStock.update({
          where: { id: existing.id },
          data: { quantity: Number(update.quantity) }
        });
      } else {
        await prisma.productStock.create({
          data: {
            productId: product.id,
            size: update.size,
            color: update.color,
            quantity: Number(update.quantity)
          }
        });
      }
    }

    const updatedStock = await prisma.productStock.findMany({
      where: { productId: product.id }
    });

    res.json({ message: 'Stock updated successfully', stock: updatedStock });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Delete product with cleanup
router.delete('/:id', async (req, res) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { secondaryImages: true }
    });
    if (!product) return res.status(404).json({ message: 'Product not found' });

    const pendingOrders = await prisma.order.count({
      where: {
        orderStatus: { in: ['pending', 'processing', 'shipped'] },
        items: { some: { productId: req.params.id } }
      }
    });

    if (pendingOrders > 0) {
      return res
        .status(400)
        .json({ message: `Cannot delete product with ${pendingOrders} pending orders` });
    }

    const images = safeParseJson(product.images, []);
    images.forEach(img => {
      const imgPath = path.join(__dirname, '../..', img);
      if (fs.existsSync(imgPath)) {
        setTimeout(() => {
          fs.unlink(imgPath, () => {});
        }, 200);
      }
      const filename = path.basename(img);
      const thumbPath = path.join(
        __dirname,
        '../../uploads/products/thumbnails',
        `thumb-${filename}`
      );
      if (fs.existsSync(thumbPath)) {
        setTimeout(() => {
          fs.unlink(thumbPath, () => {});
        }, 200);
      }
    });

    if (product.secondaryImages && product.secondaryImages.length > 0) {
      product.secondaryImages.forEach(image => {
        const fullPath = path.join(__dirname, '../..', image.url);
        if (fs.existsSync(fullPath)) {
          setTimeout(() => {
            fs.unlink(fullPath, () => {});
          }, 200);
        }
      });
    }

    await prisma.product.delete({ where: { id: product.id } });
    res.json({ message: 'Product deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get product statistics
router.get('/stats/overview', async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      include: { stock: true }
    });

    const totalProducts = products.length;
    const categoryMap = new Map();
    const brandMap = new Map();
    let minPrice = Infinity;
    let maxPrice = 0;
    let sumPrice = 0;
    let outOfStock = 0;
    let lowStock = 0;
    let inStock = 0;

    products.forEach(p => {
      if (p.category) {
        categoryMap.set(p.category, (categoryMap.get(p.category) || 0) + 1);
      }
      if (p.brand) {
        brandMap.set(p.brand, (brandMap.get(p.brand) || 0) + 1);
      }
      if (p.price < minPrice) minPrice = p.price;
      if (p.price > maxPrice) maxPrice = p.price;
      sumPrice += p.price;

      const totalStock = p.stock.reduce((sum, s) => sum + s.quantity, 0);
      if (totalStock === 0) outOfStock++;
      else if (totalStock < 10) lowStock++;
      else inStock++;
    });

    const byCategory = Array.from(categoryMap.entries())
      .map(([_id, count]) => ({ _id, count }))
      .sort((a, b) => b.count - a.count);

    const byBrand = Array.from(brandMap.entries())
      .map(([_id, count]) => ({ _id, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const topSelling = [...products]
      .sort((a, b) => (b.totalOrders || 0) - (a.totalOrders || 0))
      .slice(0, 5)
      .map(p => ({
        _id: p.id,
        name: p.name,
        images: safeParseJson(p.images, []),
        totalOrders: p.totalOrders || 0,
        revenue: p.price * (p.totalOrders || 0)
      }));

    const topViewed = [...products]
      .sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0))
      .slice(0, 5)
      .map(p => ({
        _id: p.id,
        name: p.name,
        images: safeParseJson(p.images, []),
        viewCount: p.viewCount || 0
      }));

    res.json({
      totalProducts,
      byCategory,
      byBrand,
      priceRange:
        totalProducts > 0
          ? { minPrice, maxPrice, avgPrice: sumPrice / totalProducts }
          : {},
      stockStatus: { outOfStock, lowStock, inStock },
      topSelling,
      topViewed
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get low stock alerts
router.get('/alerts/low-stock', async (req, res) => {
  try {
    const threshold = Number(req.query.threshold || 10);
    const allProducts = await prisma.product.findMany({
      include: { stock: true }
    });

    const lowStockProducts = allProducts
      .map(p => {
        const totalStock = p.stock.reduce((sum, s) => sum + s.quantity, 0);
        const variants = p.stock.filter(s => s.quantity < threshold);
        return {
          _id: p.id,
          name: p.name,
          images: safeParseJson(p.images, []),
          category: p.category,
          brand: p.brand,
          totalStock,
          variants
        };
      })
      .filter(p => p.totalStock < threshold || p.variants.length > 0)
      .sort((a, b) => a.totalStock - b.totalStock);

    res.json({
      threshold,
      count: lowStockProducts.length,
      products: lowStockProducts
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// EXPORT EXCEL
router.get('/export/excel', async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      include: { stock: true }
    });
    if (products.length === 0) {
      return res.status(404).json({ message: 'Không có sản phẩm nào để xuất' });
    }

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Danh sách sản phẩm');

    worksheet.columns = [
      { header: 'ID', key: 'id', width: 25 },
      { header: 'Hình ảnh', key: 'image', width: 15 },
      { header: 'Tên sản phẩm', key: 'name', width: 40 },
      { header: 'Mô tả', key: 'description', width: 40 },
      { header: 'Giá (VNĐ)', key: 'price', width: 15 },
      { header: 'Danh mục', key: 'category', width: 20 },
      { header: 'Thương hiệu', key: 'brand', width: 15 },
      { header: 'Tồn kho (Size:Màu:SL)', key: 'stockDetails', width: 40 }
    ];

    worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    worksheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF8B5CF6' } };
    worksheet.getRow(1).alignment = { horizontal: 'center' };

    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      const rowIndex = i + 2;
      const images = safeParseJson(p.images, []);

      const stockDetails = (p.stock || [])
        .map(s => `${s.size}:${s.color}:${s.quantity}`)
        .join(', ');

      worksheet.addRow({
        id: p.id,
        name: p.name,
        description: p.description,
        price: p.price,
        category: p.category || '',
        brand: p.brand || '',
        stockDetails: stockDetails || ''
      });

      worksheet.getRow(rowIndex).height = 80;
      worksheet.getRow(rowIndex).alignment = { vertical: 'middle', wrapText: true };

      if (images.length > 0) {
        const imageStr = images[0];
        let imageId = null;
        try {
          if (imageStr.startsWith('http')) {
            const response = await axios.get(imageStr, {
              responseType: 'arraybuffer',
              timeout: 3000
            });
            imageId = workbook.addImage({
              buffer: response.data,
              extension: imageStr.toLowerCase().endsWith('.png') ? 'png' : 'jpeg'
            });
          } else {
            const imagePath = path.join(__dirname, '../..', imageStr);
            if (fs.existsSync(imagePath)) {
              imageId = workbook.addImage({
                filename: imagePath,
                extension: path.extname(imagePath).toLowerCase() === '.png' ? 'png' : 'jpeg'
              });
            }
          }
          if (imageId !== null) {
            worksheet.addImage(imageId, {
              tl: { col: 1, row: rowIndex - 1 },
              ext: { width: 90, height: 90 }
            });
          }
        } catch (err) {
          console.error(`Bỏ qua ảnh: ${err.message}`);
        }
      }
    }

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename=DanhSachSanPham.xlsx');
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error('Lỗi khi xuất:', error);
    res.status(500).json({ message: error.message });
  }
});

// IMPORT EXCEL
router.post('/import/excel', uploadExcel.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Vui lòng tải lên file Excel' });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);
    const worksheet = workbook.getWorksheet(1);

    let updatedCount = 0;
    let createdCount = 0;
    const errors = [];

    for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber++) {
      const row = worksheet.getRow(rowNumber);
      try {
        const id = row.getCell(1).value;
        const name = row.getCell(3).value;
        const description = row.getCell(4).value;
        const price = row.getCell(5).value;
        const category = row.getCell(6).value;
        const brand = row.getCell(7).value;
        const stockRaw = row.getCell(8).value;

        if (name && price) {
          const parsedStock = [];
          const sizesSet = new Set();
          const colorsSet = new Set();

          if (stockRaw) {
            const items = stockRaw
              .toString()
              .split(',')
              .map(item => item.trim());
            items.forEach(item => {
              const parts = item.split(':').map(p => p.trim());
              if (parts.length === 3) {
                const [size, color, qtyStr] = parts;
                const quantity = parseInt(qtyStr) || 0;
                parsedStock.push({ size, color, quantity });
                sizesSet.add(size);
                colorsSet.add(color);
              }
            });
          }

          const baseData = {
            name: name.toString(),
            description: description ? description.toString() : '',
            price: Number(price) || 0,
            category: category ? category.toString() : 'Uncategorized',
            brand: brand ? brand.toString() : '',
            sizes: JSON.stringify(Array.from(sizesSet)),
            colors: JSON.stringify(Array.from(colorsSet))
          };

          if (id) {
            const existingProduct = await prisma.product.findUnique({
              where: { id: id.toString() }
            });
            if (existingProduct) {
              await prisma.product.update({
                where: { id: existingProduct.id },
                data: baseData
              });
              await prisma.productStock.deleteMany({
                where: { productId: existingProduct.id }
              });
              if (parsedStock.length > 0) {
                await prisma.productStock.createMany({
                  data: parsedStock.map(s => ({ ...s, productId: existingProduct.id }))
                });
              }
              updatedCount++;
              continue;
            }
          }

          await prisma.product.create({
            data: {
              ...baseData,
              images: JSON.stringify([]),
              tags: JSON.stringify([]),
              stock: {
                create: parsedStock
              }
            }
          });
          createdCount++;
        }
      } catch (error) {
        errors.push({ row: rowNumber, error: error.message });
      }
    }

    res.json({
      message: `Đã cập nhật ${updatedCount} và tạo mới ${createdCount} sản phẩm.`,
      updated: updatedCount,
      created: createdCount,
      errors: errors.length,
      errorDetails: errors
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Get all unique categories and subcategories
router.get('/categories', async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      select: { category: true, subcategory: true, brand: true }
    });

    const catMap = new Map();
    const brandSet = new Set();

    products.forEach(p => {
      if (p.category) {
        if (!catMap.has(p.category)) {
          catMap.set(p.category, { subcategories: new Set(), count: 0 });
        }
        const entry = catMap.get(p.category);
        entry.count += 1;
        if (p.subcategory) entry.subcategories.add(p.subcategory);
      }
      if (p.brand) brandSet.add(p.brand);
    });

    const categories = Array.from(catMap.entries())
      .map(([category, data]) => ({
        category,
        subcategories: Array.from(data.subcategories),
        count: data.count
      }))
      .sort((a, b) => a.category.localeCompare(b.category));

    const brands = Array.from(brandSet).sort();

    res.json({ categories, brands });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// IOT WEBHOOK
router.post('/iot/scan', async (req, res) => {
  try {
    const { productId, action, size, color, quantity = 1 } = req.body;

    if (!productId || !size || !color) {
      return res
        .status(400)
        .json({ message: 'Thiếu thông số mã sản phẩm, size hoặc màu sắc từ thiết bị IoT.' });
    }

    const product = await prisma.product.findUnique({
      where: { id: String(productId) },
      include: { stock: true }
    });

    if (!product) {
      return res
        .status(404)
        .json({ message: 'Mã RFID/Barcode không hợp lệ. Không tìm thấy sản phẩm.' });
    }

    const existingStock = product.stock.find(s => s.size === size && s.color === color);

    if (!existingStock) {
      if (action === 'export') {
        return res.status(400).json({ message: 'Sản phẩm này không có trong kho để xuất.' });
      }
      await prisma.productStock.create({
        data: {
          productId: product.id,
          size,
          color,
          quantity: Number(quantity)
        }
      });
    } else {
      if (action === 'import') {
        await prisma.productStock.update({
          where: { id: existingStock.id },
          data: { quantity: { increment: Number(quantity) } }
        });
      } else if (action === 'export') {
        if (existingStock.quantity < Number(quantity)) {
          return res.status(400).json({ message: 'Số lượng tồn kho không đủ để xuất.' });
        }
        await prisma.productStock.update({
          where: { id: existingStock.id },
          data: { quantity: { decrement: Number(quantity) } }
        });
      }
    }

    const newStock = await prisma.productStock.findMany({
      where: { productId: product.id }
    });

    res.json({
      message: `Tín hiệu IoT: Đã ${action === 'import' ? 'nhập' : 'xuất'} kho thành công!`,
      productName: product.name,
      newStock
    });
  } catch (error) {
    console.error('Lỗi thiết bị IoT:', error);
    res.status(500).json({ message: 'Lỗi kết nối thiết bị IoT: ' + error.message });
  }
});

module.exports = router;