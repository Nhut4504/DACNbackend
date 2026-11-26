const express = require('express');
const router = express.Router();
const multer = require('multer');

// Import hàm xử lý ảnh trực tiếp từ script
const { 
  getCachedProducts, 
  generateEmbeddingFromBuffer, // <--- Dùng hàm mới này
  cosineSimilarity 
} = require('../scripts/computerProductsEmbeddings');

// Cấu hình Multer: Lưu ảnh vào RAM
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 } 
});

// Route: POST /
router.post('/', upload.single('image'), async (req, res) => {
  try {
    // 1. Kiểm tra input
    if (!req.file) {
      return res.status(400).json({ 
        success: false, 
        message: 'Vui lòng upload một file hình ảnh.' 
      });
    }

    const products = getCachedProducts();
    if (!products || products.length === 0) {
      return res.status(503).json({ 
        success: false, 
        message: 'Hệ thống chưa sẵn sàng. Vui lòng thử lại sau giây lát.' 
      });
    }

    console.log(`🔍 Đang xử lý tìm kiếm ảnh: ${req.file.originalname}`);

    // 2. GỌI HÀM XỬ LÝ ẢNH TỪ SCRIPT (Không tự xử lý ở đây nữa)
    // Hàm này sẽ trả về vector luôn, hoặc throw lỗi nếu ảnh hỏng
    const queryVector = await generateEmbeddingFromBuffer(req.file.buffer);

    // 3. So sánh và tìm kiếm
    const results = products
      .map(product => {
        // Chỉ so sánh nếu sản phẩm có vector chuẩn (bỏ qua những cái lỗi null nếu có)
        if (!product.embedding) return { ...product, score: -1 };
        
        const score = cosineSimilarity(queryVector, product.embedding);

        return {
          id: product.id,
          name: product.name,
          image: product.image,
          price: product.price,
          score: score
        };
      })
      .filter(item => item.score > 0.2) // Lấy độ giống > 20%
      .sort((a, b) => b.score - a.score) 
      .slice(0, 10); 

    res.json({
      success: true,
      message: 'Tìm kiếm thành công',
      data: results
    });

  } catch (error) {
    console.error('❌ Lỗi tại route search-image:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Lỗi server khi xử lý hình ảnh.',
      error: error.message 
    });
  }
});

module.exports = router;